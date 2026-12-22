import type { Redis } from 'ioredis';
import { WebhookReplayGuardService } from './webhookReplayGuard.service.js';
import { WEBHOOK_REPLAY_KEY_PREFIX, WEBHOOK_REPLAY_PENDING, WEBHOOK_REPLAY_TTL_SECONDS, webhookReplayKey } from './webhookReplay.constants.js';

function makeRedis(overrides: Partial<{ set: jest.Mock; get: jest.Mock; del: jest.Mock }> = {}) {
  return {
    set: overrides.set ?? jest.fn().mockResolvedValue('OK'),
    get: overrides.get ?? jest.fn().mockResolvedValue(null),
    del: overrides.del ?? jest.fn().mockResolvedValue(1),
  };
}

function makeGuard(redis: ReturnType<typeof makeRedis>): WebhookReplayGuardService {
  return new WebhookReplayGuardService(redis as unknown as Redis);
}

const ARGS = { triggerId: 'trigger-1', bodyHash: 'a'.repeat(64), replayWindowSeconds: 300 };

describe('webhookReplayKey', () => {
  it('is scoped by trigger, so one body hash cannot suppress another trigger', () => {
    expect(webhookReplayKey('t-1', 'hash')).not.toBe(webhookReplayKey('t-2', 'hash'));
  });

  it('is built from the shared prefix constant rather than an inlined literal', () => {
    expect(webhookReplayKey('t-1', 'hash').startsWith(WEBHOOK_REPLAY_KEY_PREFIX)).toBe(true);
  });
});

describe('WebhookReplayGuardService.claim', () => {
  it('reserves an unseen identity with SET NX and a millisecond TTL', async () => {
    const redis = makeRedis();
    const result = await makeGuard(redis).claim(ARGS);

    expect(result.outcome).toBe('FIRST_SEEN');
    const [key, value, pxFlag, ttlMs, nxFlag] = redis.set.mock.calls[0] as [string, string, string, number, string];
    expect(key).toBe(webhookReplayKey(ARGS.triggerId, ARGS.bodyHash));
    expect(value).toBe(WEBHOOK_REPLAY_PENDING);
    expect(pxFlag).toBe('PX');
    expect(nxFlag).toBe('NX');
    // NX is what makes this a claim rather than a check-then-act: two svc
    // replicas racing the same identity cannot both get 'OK' from one Redis.
    expect(ttlMs).toBe(WEBHOOK_REPLAY_TTL_SECONDS * 1000);
  });

  it('never remembers an identity for LESS time than the strategy will still accept the timestamp', async () => {
    // The airtight property for the timestamp-gated vendors: outside the
    // tolerance the strategy rejects, inside it this guard does. A tolerance
    // longer than the floor must therefore stretch the TTL, not be clamped by it.
    const redis = makeRedis();
    const longTolerance = WEBHOOK_REPLAY_TTL_SECONDS + 600;
    await makeGuard(redis).claim({ ...ARGS, replayWindowSeconds: longTolerance });

    const ttlMs = (redis.set.mock.calls[0] as [string, string, string, number, string])[3];
    expect(ttlMs).toBe(longTolerance * 1000);
  });

  it('ignores a non-finite replay window rather than producing a NaN TTL', async () => {
    const redis = makeRedis();
    await makeGuard(redis).claim({ ...ARGS, replayWindowSeconds: Number.NaN });

    const ttlMs = (redis.set.mock.calls[0] as [string, string, string, number, string])[3];
    expect(ttlMs).toBe(WEBHOOK_REPLAY_TTL_SECONDS * 1000);
  });

  it('reports REPLAY with the prior run when the identity is already committed', async () => {
    const enqueuedAt = new Date('2026-08-11T10:00:00.000Z');
    const redis = makeRedis({ set: jest.fn().mockResolvedValue(null), get: jest.fn().mockResolvedValue(`run-9|${enqueuedAt.toISOString()}`) });

    const result = await makeGuard(redis).claim(ARGS);

    expect(result).toEqual({ outcome: 'REPLAY', prior: { flowRunId: 'run-9', enqueuedAt } });
  });

  it('reports REPLAY with no prior while the winner is still inside enqueue()', async () => {
    const redis = makeRedis({ set: jest.fn().mockResolvedValue(null), get: jest.fn().mockResolvedValue(WEBHOOK_REPLAY_PENDING) });

    const result = await makeGuard(redis).claim(ARGS);

    expect(result).toEqual({ outcome: 'REPLAY', prior: null });
  });

  it('reports REPLAY with no prior when the held value is unparseable rather than inventing a run id', async () => {
    // Fail-safe on a corrupted/foreign value: suppress the run (the security
    // property) and fall back to the in-flight answer.
    const redis = makeRedis({ set: jest.fn().mockResolvedValue(null), get: jest.fn().mockResolvedValue('|not-a-run') });

    const result = await makeGuard(redis).claim(ARGS);

    expect(result).toEqual({ outcome: 'REPLAY', prior: null });
  });

  it('reports REPLAY with no prior when the value carries an invalid timestamp', async () => {
    const redis = makeRedis({ set: jest.fn().mockResolvedValue(null), get: jest.fn().mockResolvedValue('run-9|not-a-date') });

    const result = await makeGuard(redis).claim(ARGS);

    expect(result).toEqual({ outcome: 'REPLAY', prior: null });
  });

  it('reports REPLAY (not FIRST_SEEN) when the key vanished between the SET and the GET', async () => {
    // The winner released its identity in that gap. Suppressing one delivery
    // that could have run is the safe direction; the sender's retry proceeds.
    const redis = makeRedis({ set: jest.fn().mockResolvedValue(null), get: jest.fn().mockResolvedValue(null) });

    const result = await makeGuard(redis).claim(ARGS);

    expect(result).toEqual({ outcome: 'REPLAY', prior: null });
  });

  it('DEGRADES (never throws) when Redis is unreachable', async () => {
    // Fail-open is the deliberate choice: the database dedup claim is untouched
    // by a Redis outage, and 500-ing a third party's delivery gets the
    // customer's subscription auto-disabled at the vendor.
    const redis = makeRedis({ set: jest.fn().mockRejectedValue(new Error('ECONNREFUSED')) });

    await expect(makeGuard(redis).claim(ARGS)).resolves.toEqual({ outcome: 'DEGRADED', handle: { key: webhookReplayKey(ARGS.triggerId, ARGS.bodyHash), ttlMs: expect.any(Number) as number } });
  });

  it('DEGRADES when the follow-up GET fails, not just the SET', async () => {
    const redis = makeRedis({ set: jest.fn().mockResolvedValue(null), get: jest.fn().mockRejectedValue(new Error('ECONNRESET')) });

    await expect(makeGuard(redis).claim(ARGS)).resolves.toEqual({ outcome: 'DEGRADED', handle: { key: webhookReplayKey(ARGS.triggerId, ARGS.bodyHash), ttlMs: expect.any(Number) as number } });
  });
});

describe('WebhookReplayGuardService.commit / release', () => {
  const handle = { key: webhookReplayKey(ARGS.triggerId, ARGS.bodyHash), ttlMs: 900_000 };

  it('stamps the run id and enqueue time onto the held identity, XX so an expired key is not resurrected', async () => {
    const redis = makeRedis();
    const enqueuedAt = new Date('2026-08-11T10:00:00.000Z');

    await makeGuard(redis).commit(handle, 'run-7', enqueuedAt);

    expect(redis.set).toHaveBeenCalledWith(handle.key, `run-7|${enqueuedAt.toISOString()}`, 'PX', handle.ttlMs, 'XX');
  });

  it('swallows a commit failure — the run is already enqueued', async () => {
    const redis = makeRedis({ set: jest.fn().mockRejectedValue(new Error('down')) });

    await expect(makeGuard(redis).commit(handle, 'run-7', new Date())).resolves.toBeUndefined();
  });

  it('release deletes the identity so a retry after a failed enqueue is not suppressed', async () => {
    const redis = makeRedis();

    await makeGuard(redis).release(handle);

    expect(redis.del).toHaveBeenCalledWith(handle.key);
  });

  it('swallows a release failure — the identity self-heals when its TTL elapses', async () => {
    const redis = makeRedis({ del: jest.fn().mockRejectedValue(new Error('down')) });

    await expect(makeGuard(redis).release(handle)).resolves.toBeUndefined();
  });

  it('a committed value round-trips back through claim() as the same run', async () => {
    // Encoder/decoder parity: the two halves are in the same module, so a
    // separator or format change that breaks one must fail here.
    const enqueuedAt = new Date('2026-08-11T10:00:00.000Z');
    const writer = makeRedis();
    await makeGuard(writer).commit(handle, 'run-7', enqueuedAt);
    const written = (writer.set.mock.calls[0] as [string, string, string, number, string])[1];

    const reader = makeRedis({ set: jest.fn().mockResolvedValue(null), get: jest.fn().mockResolvedValue(written) });
    await expect(makeGuard(reader).claim(ARGS)).resolves.toEqual({ outcome: 'REPLAY', prior: { flowRunId: 'run-7', enqueuedAt } });
  });
});
