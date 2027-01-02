import { EventEmitter } from 'node:events';
import { NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { FlowRun } from '@kineticflux/shared-dto';
import type { Response } from 'express';
import { RunEventsService, SHARED_RUN_EVENTS_STREAM_KEY, ssePerOrgLimit } from './runEvents.service.js';
import { isLaterStreamId, RunEventsTailService } from './runEventsTail.service.js';
import { RUN_EVENTS_TAIL_REDIS_CLIENT } from '../runEvents.constants.js';
import { SseSlotAccountingService } from '../../shared/sse/sseSlotAccounting.service.js';
import { FakeRedisZSetStore } from '../../../test-support/fakeRedisZSet.js';
import { runEventsSseSlotsKey } from '../../shared/sse/sseSlots.constants.js';

const REDIS_TOKEN = 'STREAM_REDIS_CLIENT';

function makeRepo(overrides: Partial<{ findOne: jest.Mock }> = {}) {
  return { findOne: jest.fn(), ...overrides };
}

function makeRedis() {
  const redis = {
    // One page of the stream, as the script reads it.
    eval: jest.fn(async (_lua: string, _n: number, key: string, cursor: string, count: number): Promise<unknown> => {
      const entries = (await redis.xrange(key, `(${cursor}`, '+', 'COUNT', count)) as unknown[];
      return [entries.length === count ? 1 : 0, entries];
    }),
    // Like Redis with BLOCK: no answer while nothing new comes.
    xread: jest.fn((..._args: unknown[]): Promise<unknown> => new Promise(() => {})),
    // What a viewer with a Last-Event-ID reads first.
    xrange: jest.fn().mockResolvedValue([]),
    // svc-flows-runs-7: fresh connections (no Last-Event-ID) default to the stream
    // TAIL via XREVRANGE COUNT 1. Default the tail to entry '0-9' so tests that
    // don't pass a Last-Event-ID assert the tail cursor rather than '0'.
    xrevrange: jest.fn().mockResolvedValue([['0-9', ['event', '{}']]]),
    publish: jest.fn(),
  };
  return redis;
}

function makeRes(overrides: Record<string, unknown> = {}) {
  const writes: string[] = [];
  const emitter = new EventEmitter();
  const obj: Record<string, unknown> = {
    writes,
    writableEnded: false,
    destroyed: false,
    statusCode: 200,
    write: jest.fn((chunk: string) => {
      writes.push(chunk);
      return true; // no backpressure by default
    }),
    end: jest.fn(),
    destroy: jest.fn(),
    setHeader: jest.fn(),
    flushHeaders: jest.fn(),
    on: (ev: string, cb: (...a: unknown[]) => void) => {
      emitter.on(ev, cb);
      return obj;
    },
    once: (ev: string, cb: (...a: unknown[]) => void) => {
      emitter.once(ev, cb);
      return obj;
    },
    off: (ev: string, cb: (...a: unknown[]) => void) => {
      emitter.off(ev, cb);
      return obj;
    },
    emit: (ev: string, ...args: unknown[]) => emitter.emit(ev, ...args),
    ...overrides,
  };
  // When end() is called, mark writableEnded = true on the object
  (obj.end as jest.Mock).mockImplementation(() => {
    obj.writableEnded = true;
  });
  // When destroy() is called, mark destroyed = true and emit 'close' — mirrors
  // real http.ServerResponse.destroy(), which tears down the underlying socket
  // and fires 'close' on the response. This lets the SAME disconnect-detection
  // listener pipeStream registers for a real client drop also observe a
  // server-initiated teardown (e.g. a wedged-socket drain timeout).
  (obj.destroy as jest.Mock).mockImplementation(() => {
    obj.destroyed = true;
    emitter.emit('close');
  });
  return obj;
}

describe('RunEventsService', () => {
  let svc: RunEventsService;
  let repo: ReturnType<typeof makeRepo>;
  let redis: ReturnType<typeof makeRedis>;

  let slotStore: FakeRedisZSetStore;

  beforeEach(async () => {
    repo = makeRepo();
    redis = makeRedis();

    slotStore = new FakeRedisZSetStore();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RunEventsService,
        RunEventsTailService,
        { provide: RUN_EVENTS_TAIL_REDIS_CLIENT, useValue: redis },
        { provide: getRepositoryToken(FlowRun, 'read'), useValue: repo },
        { provide: REDIS_TOKEN, useValue: redis },
        { provide: SseSlotAccountingService, useValue: new SseSlotAccountingService(slotStore.client()) },
      ],
    }).compile();

    svc = module.get(RunEventsService);
  });

  // ---------------------------------------------------------------------------
  // assertOwnership
  // ---------------------------------------------------------------------------

  describe('assertOwnership', () => {
    it('resolves when org-scoped findOne returns the run', async () => {
      repo.findOne.mockResolvedValue({ flowRunId: 'run-1' });
      await expect(svc.assertOwnership('org-1', 'run-1')).resolves.toBeUndefined();
    });

    it('scopes the query by both flowRunId and organizationId', async () => {
      repo.findOne.mockResolvedValue({ flowRunId: 'run-1' });
      await svc.assertOwnership('org-1', 'run-1');
      expect(repo.findOne).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { flowRunId: 'run-1', organizationId: 'org-1' },
        }),
      );
    });

    it('throws NotFoundException (404, "don\'t confirm existence") when no row matches (wrong org or missing run) — svc-flows-runs-9', async () => {
      repo.findOne.mockResolvedValue(null);
      await expect(svc.assertOwnership('org-1', 'run-1')).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  // ---------------------------------------------------------------------------
  // pipeStream
  // ---------------------------------------------------------------------------

  describe('pipeStream', () => {
    it('reads from the shared kf:run-events stream and writes SSE-framed entries', async () => {
      const orgId = 'org-1';
      const flowRunId = 'run-pipe-1';
      const res = makeRes();

      const runFinishedPayload = JSON.stringify({
        type: 'run-finished',
        runId: flowRunId,
        ts: new Date().toISOString(),
        status: 'SUCCEEDED',
      });

      // XREAD returns: [[streamKey, [[entryId, [field, value, ...]]]]]
      redis.xread.mockResolvedValueOnce([[SHARED_RUN_EVENTS_STREAM_KEY, [['1-1', ['event', runFinishedPayload]]]]]);

      await svc.pipeStream(orgId, flowRunId, undefined, res as unknown as Response, 'user-1');

      // The shared stream key, not a per-run key. A FRESH connection (no
      // Last-Event-ID) starts at the stream TAIL ('0-9' from the xrevrange mock),
      // not '0' — see svc-flows-runs-7. We still read from the tail forward, so a
      // run-finished arriving after connect is delivered.
      expect(redis.xrevrange).toHaveBeenCalledWith(SHARED_RUN_EVENTS_STREAM_KEY, '+', '-', 'COUNT', 1);
      expect(redis.xread).toHaveBeenCalledWith('BLOCK', 5000, 'COUNT', 1, 'STREAMS', SHARED_RUN_EVENTS_STREAM_KEY, '0-9');
      expect(res.write).toHaveBeenCalledWith(`id: 1-1\nevent: run-finished\ndata: ${runFinishedPayload}\n\n`);
      expect(res.end).toHaveBeenCalled();
    });

    it('starts from Last-Event-ID cursor when provided', async () => {
      const orgId = 'org-1';
      const flowRunId = 'run-pipe-2';
      const lastEventId = '5-0';
      const res = makeRes();

      const payload = JSON.stringify({
        type: 'run-finished',
        runId: flowRunId,
        ts: new Date().toISOString(),
        status: 'SUCCEEDED',
      });
      redis.xrange.mockResolvedValueOnce([['6-0', ['event', payload]]]);

      await svc.pipeStream(orgId, flowRunId, lastEventId, res as unknown as Response, 'user-1');

      // Read after lastEventId, on the shared key
      expect(redis.xrange).toHaveBeenCalledWith(SHARED_RUN_EVENTS_STREAM_KEY, `(${lastEventId}`, '+', 'COUNT', 200);
      expect(res.end).toHaveBeenCalled();
    });

    it('falls back to the stream TAIL when Last-Event-ID has an invalid shape (e.g. injection attempt)', async () => {
      const orgId = 'org-1';
      const flowRunId = 'run-bad-cursor';
      const malformedId = 'not-a-stream-id; XDEL kf:run-events 1-0';
      const res = makeRes();

      const payload = JSON.stringify({ type: 'run-finished', runId: flowRunId, ts: '', status: 'SUCCEEDED' });
      redis.xread.mockResolvedValueOnce([[SHARED_RUN_EVENTS_STREAM_KEY, [['1-0', ['event', payload]]]]]);

      await svc.pipeStream(orgId, flowRunId, malformedId, res as unknown as Response, 'user-1');

      // The malformed value never reaches Redis; the stream begins at the tail.
      expect(redis.xread).toHaveBeenCalledWith('BLOCK', 5000, 'COUNT', 1, 'STREAMS', SHARED_RUN_EVENTS_STREAM_KEY, '0-9');
      expect(redis.xrange).not.toHaveBeenCalledWith(SHARED_RUN_EVENTS_STREAM_KEY, expect.anything(), '+', 'COUNT', 200);
    });

    it('falls back to the stream TAIL when Last-Event-ID is an empty string', async () => {
      const orgId = 'org-1';
      const flowRunId = 'run-empty-cursor';
      const res = makeRes();

      const payload = JSON.stringify({ type: 'run-finished', runId: flowRunId, ts: '', status: 'SUCCEEDED' });
      redis.xread.mockResolvedValueOnce([[SHARED_RUN_EVENTS_STREAM_KEY, [['1-0', ['event', payload]]]]]);

      await svc.pipeStream(orgId, flowRunId, '', res as unknown as Response, 'user-1');

      expect(redis.xread).toHaveBeenCalledWith('BLOCK', 5000, 'COUNT', 1, 'STREAMS', SHARED_RUN_EVENTS_STREAM_KEY, '0-9');
    });

    it('starts at "0" only when the stream is EMPTY and no Last-Event-ID is supplied', async () => {
      const orgId = 'org-1';
      const flowRunId = 'run-empty-stream';
      const res = makeRes();
      // Empty stream → xrevrange returns []; cursor falls back to '0' (O(1) on empty).
      redis.xrevrange.mockResolvedValueOnce([]);
      const payload = JSON.stringify({ type: 'run-finished', runId: flowRunId, ts: '', status: 'SUCCEEDED' });
      redis.xread.mockResolvedValueOnce([[SHARED_RUN_EVENTS_STREAM_KEY, [['1-0', ['event', payload]]]]]);

      await svc.pipeStream(orgId, flowRunId, undefined, res as unknown as Response, 'user-1');

      expect(redis.xread).toHaveBeenCalledWith('BLOCK', 5000, 'COUNT', 1, 'STREAMS', SHARED_RUN_EVENTS_STREAM_KEY, '0');
    });

    it('a reconnect resumes from the exact cursor, and writes what is in the replay and in the live events once', async () => {
      const orgId = 'org-1';
      const flowRunId = 'run-reconnect';
      const res = makeRes();
      const payload = JSON.stringify({ type: 'run-finished', runId: flowRunId, ts: '', status: 'SUCCEEDED' });
      const built = JSON.stringify({ type: 'vertex-built', runId: flowRunId, ts: '' });
      redis.xrange.mockResolvedValueOnce([['43-0', ['event', built]]]);
      redis.xread.mockResolvedValueOnce([
        [
          SHARED_RUN_EVENTS_STREAM_KEY,
          [
            ['43-0', ['event', built]],
            ['44-0', ['event', payload]],
          ],
        ],
      ]);

      await svc.pipeStream(orgId, flowRunId, '42-0', res as unknown as Response, 'user-1');

      expect(redis.xrange).toHaveBeenCalledWith(SHARED_RUN_EVENTS_STREAM_KEY, '(42-0', '+', 'COUNT', 200);
      expect((res.writes as string[]).map((w) => w.split('\n')[0])).toEqual(['id: 43-0', 'id: 44-0']);
    });

    it('accepts a valid multi-digit stream id as the cursor (1748392847123-42)', async () => {
      const orgId = 'org-1';
      const flowRunId = 'run-valid-cursor';
      const validId = '1748392847123-42';
      const res = makeRes();

      const payload = JSON.stringify({ type: 'run-finished', runId: flowRunId, ts: '', status: 'SUCCEEDED' });
      redis.xrange.mockResolvedValueOnce([['1748392847124-0', ['event', payload]]]);

      await svc.pipeStream(orgId, flowRunId, validId, res as unknown as Response, 'user-1');

      expect(redis.xrange).toHaveBeenCalledWith(SHARED_RUN_EVENTS_STREAM_KEY, `(${validId}`, '+', 'COUNT', 200);
    });

    it('terminates the loop on run-finished event', async () => {
      const orgId = 'org-1';
      const flowRunId = 'run-pipe-3';
      const res = makeRes();

      const events = [JSON.stringify({ type: 'vertex-started', runId: flowRunId, vertexId: 'v1', ts: '' }), JSON.stringify({ type: 'run-finished', runId: flowRunId, ts: '', status: 'SUCCEEDED' })];
      redis.xread.mockResolvedValueOnce([
        [
          SHARED_RUN_EVENTS_STREAM_KEY,
          [
            ['1-0', ['event', events[0]]],
            ['2-0', ['event', events[1]]],
          ],
        ],
      ]);

      await svc.pipeStream(orgId, flowRunId, undefined, res as unknown as Response, 'user-1');

      // Should have written both events
      expect(res.write).toHaveBeenCalledTimes(2);
      // Should have ended after run-finished
      expect(res.end).toHaveBeenCalled();
    });

    it('filters out events whose runId does not match the requested flowRunId (shared-stream filter)', async () => {
      const orgId = 'org-1';
      const flowRunId = 'run-pipe-4';
      const otherRunId = 'run-other-99';
      const res = makeRes();

      const otherRunEvent = JSON.stringify({ type: 'vertex-started', runId: otherRunId, vertexId: 'v1', ts: '' });
      const myRunFinish = JSON.stringify({ type: 'run-finished', runId: flowRunId, ts: '', status: 'SUCCEEDED' });

      redis.xread.mockResolvedValueOnce([
        [
          SHARED_RUN_EVENTS_STREAM_KEY,
          [
            ['1-0', ['event', otherRunEvent]],
            ['2-0', ['event', myRunFinish]],
          ],
        ],
      ]);

      await svc.pipeStream(orgId, flowRunId, undefined, res as unknown as Response, 'user-1');

      // Only the run-finished for our run should have been written
      expect(res.write).toHaveBeenCalledTimes(1);
      expect(res.write).toHaveBeenCalledWith(expect.stringContaining(`runId":"${flowRunId}"`));
    });

    it('sets SSE headers before streaming (headers moved from controller into service)', async () => {
      const orgId = 'org-1';
      const flowRunId = 'run-pipe-headers';
      const res = makeRes();

      const payload = JSON.stringify({ type: 'run-finished', runId: flowRunId, ts: '', status: 'SUCCEEDED' });
      redis.xread.mockResolvedValueOnce([[SHARED_RUN_EVENTS_STREAM_KEY, [['1-0', ['event', payload]]]]]);

      await svc.pipeStream(orgId, flowRunId, undefined, res as unknown as Response, 'user-1');

      expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'text/event-stream');
      expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-cache, no-transform');
      expect(res.setHeader).toHaveBeenCalledWith('Connection', 'keep-alive');
      // roulette 5-2: X-Accel-Buffering:no disables proxy buffering so events reach
      // the client promptly and quiet streams aren't cut by a buffering reverse proxy.
      expect(res.setHeader).toHaveBeenCalledWith('X-Accel-Buffering', 'no');
      expect(res.flushHeaders).toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // §9.3 layer 3: secret redaction backstop at HTTP boundary
  // ---------------------------------------------------------------------------

  describe('secret redaction backstop (§9.3 layer 3)', () => {
    it('redacts Bearer tokens from SSE payload before writing', async () => {
      const orgId = 'org-1';
      const flowRunId = 'run-redact-1';
      const res = makeRes();

      const payload = JSON.stringify({
        type: 'vertex-built',
        runId: flowRunId,
        vertexId: 'v1',
        ts: '',
        outputs: { response: 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secret' },
      });
      redis.xread.mockResolvedValueOnce([[SHARED_RUN_EVENTS_STREAM_KEY, [['1-0', ['event', payload]]]]]);
      // End stream on next call
      redis.xread.mockResolvedValueOnce([[SHARED_RUN_EVENTS_STREAM_KEY, [['2-0', ['event', JSON.stringify({ type: 'run-finished', runId: flowRunId, ts: '', status: 'SUCCEEDED' })]]]]]);

      await svc.pipeStream(orgId, flowRunId, undefined, res as unknown as Response, 'user-1');

      const written = (res.writes as string[]).find((w) => w.includes('vertex-built'));
      expect(written).toBeDefined();
      expect(written).not.toContain('eyJhbGciOiJIUzI1NiJ9');
      expect(written).toContain('[REDACTED]');
    });

    it('redacts OpenAI sk- keys from SSE payload', async () => {
      const orgId = 'org-1';
      const flowRunId = 'run-redact-2';
      const res = makeRes();

      const payload = JSON.stringify({
        type: 'vertex-built',
        runId: flowRunId,
        vertexId: 'v1',
        ts: '',
        outputs: { key: 'sk-proj-abc123xyz789longkey' },
      });
      redis.xread.mockResolvedValueOnce([[SHARED_RUN_EVENTS_STREAM_KEY, [['1-0', ['event', payload]]]]]);
      redis.xread.mockResolvedValueOnce([[SHARED_RUN_EVENTS_STREAM_KEY, [['2-0', ['event', JSON.stringify({ type: 'run-finished', runId: flowRunId, ts: '', status: 'SUCCEEDED' })]]]]]);

      await svc.pipeStream(orgId, flowRunId, undefined, res as unknown as Response, 'user-1');

      const written = (res.writes as string[]).find((w) => w.includes('vertex-built'));
      expect(written).not.toContain('sk-proj-abc123xyz789longkey');
      expect(written).toContain('[REDACTED]');
    });

    it('redacts AWS access key IDs from SSE payload', async () => {
      const orgId = 'org-1';
      const flowRunId = 'run-redact-3';
      const res = makeRes();

      const payload = JSON.stringify({
        type: 'vertex-built',
        runId: flowRunId,
        vertexId: 'v1',
        ts: '',
        outputs: { creds: 'AKIAIOSFODNN7EXAMPLE' },
      });
      redis.xread.mockResolvedValueOnce([[SHARED_RUN_EVENTS_STREAM_KEY, [['1-0', ['event', payload]]]]]);
      redis.xread.mockResolvedValueOnce([[SHARED_RUN_EVENTS_STREAM_KEY, [['2-0', ['event', JSON.stringify({ type: 'run-finished', runId: flowRunId, ts: '', status: 'SUCCEEDED' })]]]]]);

      await svc.pipeStream(orgId, flowRunId, undefined, res as unknown as Response, 'user-1');

      const written = (res.writes as string[]).find((w) => w.includes('vertex-built'));
      expect(written).not.toContain('AKIAIOSFODNN7EXAMPLE');
      expect(written).toContain('[REDACTED]');
    });

    it('does not mutate payloads without secret patterns', async () => {
      const orgId = 'org-1';
      const flowRunId = 'run-redact-clean';
      const res = makeRes();

      const payload = JSON.stringify({
        type: 'vertex-built',
        runId: flowRunId,
        vertexId: 'v1',
        ts: '',
        outputs: { message: 'Hello world' },
      });
      redis.xread.mockResolvedValueOnce([[SHARED_RUN_EVENTS_STREAM_KEY, [['1-0', ['event', payload]]]]]);
      redis.xread.mockResolvedValueOnce([[SHARED_RUN_EVENTS_STREAM_KEY, [['2-0', ['event', JSON.stringify({ type: 'run-finished', runId: flowRunId, ts: '', status: 'SUCCEEDED' })]]]]]);

      await svc.pipeStream(orgId, flowRunId, undefined, res as unknown as Response, 'user-1');

      const written = (res.writes as string[]).find((w) => w.includes('vertex-built'));
      expect(written).toContain(payload);
    });
  });

  // ---------------------------------------------------------------------------
  // SEC-B-01 (security review, Flux B Task 21) — surface A2: the direct
  // shared-stream SSE fallback (used when SSE_GATEWAY_DEPLOYED is off) is a
  // SECOND leak carrier for the same usage[] identity the pub/sub bridge
  // fixes — it reads from the same shared Redis Stream and writes straight
  // to the HTTP response, independent of the bridge.
  // ---------------------------------------------------------------------------
  describe('SEC-B-01 — masks KF-tier served provider/model in usage[] before writing', () => {
    it('masks provider/model on a KF_TIER usage record, preserving tierKey/tierVersion/providerSource', async () => {
      const orgId = 'org-1';
      const flowRunId = 'run-kf-sse';
      const res = makeRes();

      const payload = JSON.stringify({
        type: 'vertex-built',
        runId: flowRunId,
        vertexId: 'v1',
        ts: '',
        usage: [
          {
            inputTokens: 100,
            outputTokens: 50,
            provider: 'anthropic',
            model: 'claude-sonnet-4-6',
            providerSource: 'KF_TIER',
            tierKey: 'FOCUS',
            tierVersion: '1.0.0',
          },
        ],
      });
      redis.xread.mockResolvedValueOnce([[SHARED_RUN_EVENTS_STREAM_KEY, [['1-0', ['event', payload]]]]]);
      redis.xread.mockResolvedValueOnce([[SHARED_RUN_EVENTS_STREAM_KEY, [['2-0', ['event', JSON.stringify({ type: 'run-finished', runId: flowRunId, ts: '', status: 'SUCCEEDED' })]]]]]);

      await svc.pipeStream(orgId, flowRunId, undefined, res as unknown as Response, 'user-1');

      const written = (res.writes as string[]).find((w) => w.includes('vertex-built'));
      expect(written).toBeDefined();
      expect(written).not.toContain('anthropic');
      expect(written).not.toContain('claude-sonnet-4-6');
      expect(written).toContain('KF_TIER');
      expect(written).toContain('FOCUS');
      expect(written).toContain('1.0.0');
    });

    it('leaves a BYO usage record (no providerSource) completely unchanged', async () => {
      const orgId = 'org-1';
      const flowRunId = 'run-byo-sse';
      const res = makeRes();

      const payload = JSON.stringify({
        type: 'vertex-built',
        runId: flowRunId,
        vertexId: 'v1',
        ts: '',
        usage: [{ inputTokens: 10, outputTokens: 5, provider: 'openai', model: 'gpt-5' }],
      });
      redis.xread.mockResolvedValueOnce([[SHARED_RUN_EVENTS_STREAM_KEY, [['1-0', ['event', payload]]]]]);
      redis.xread.mockResolvedValueOnce([[SHARED_RUN_EVENTS_STREAM_KEY, [['2-0', ['event', JSON.stringify({ type: 'run-finished', runId: flowRunId, ts: '', status: 'SUCCEEDED' })]]]]]);

      await svc.pipeStream(orgId, flowRunId, undefined, res as unknown as Response, 'user-1');

      const written = (res.writes as string[]).find((w) => w.includes('vertex-built'));
      expect(written).toContain(payload);
    });
  });

  // ---------------------------------------------------------------------------
  // per-org concurrent SSE cap
  // ---------------------------------------------------------------------------

  describe('per-org concurrent SSE cap', () => {
    it('rejects the (limit+1)th concurrent connection from a single org with 429', async () => {
      // Grab the env-configured limit (default 50) from the module
      const limit = Number(process.env.SSE_PER_ORG_LIMIT ?? 50);
      const orgId = 'org-cap-test';

      // Directly pre-populate the internal orgConnections map to simulate `limit`
      // open streams — avoids spawning real pending promises which OOM under Jest.
      (svc as unknown as { orgConnections: Map<string, number> }).orgConnections.set(orgId, limit);

      // The next connection (limit + 1) should be rejected with 429
      const cap429Res = makeRes();
      await svc.pipeStream(orgId, 'run-cap-over', undefined, cap429Res as unknown as Response, 'user-1');

      expect(cap429Res.statusCode).toBe(429);
      expect(cap429Res.end).toHaveBeenCalled();
    });

    it('decrements the org counter when a stream ends, allowing new connections', async () => {
      const orgId = 'org-decrement-test';

      // Open one stream that completes immediately (run-finished)
      const payload = JSON.stringify({ type: 'run-finished', runId: 'run-decrement-1', ts: '', status: 'SUCCEEDED' });
      redis.xread.mockResolvedValueOnce([[SHARED_RUN_EVENTS_STREAM_KEY, [['1-0', ['event', payload]]]]]);
      const res1 = makeRes();
      await svc.pipeStream(orgId, 'run-decrement-1', undefined, res1 as unknown as Response, 'user-1');

      // After stream ends, counter should be back to 0
      const connections = (svc as unknown as { orgConnections: Map<string, number> }).orgConnections;
      expect(connections.get(orgId)).toBeUndefined();

      // A new connection should work fine
      const payload2 = JSON.stringify({ type: 'run-finished', runId: 'run-decrement-2', ts: '', status: 'SUCCEEDED' });
      redis.xrange.mockResolvedValueOnce([['2-0', ['event', payload2]]]);
      const res2 = makeRes();
      await svc.pipeStream(orgId, 'run-decrement-2', '1-0', res2 as unknown as Response, 'user-1');

      expect(res2.end).toHaveBeenCalled();
      // Should not have received a 429
      expect(res2.statusCode).not.toBe(429);
    });
  });

  // ---------------------------------------------------------------------------
  // SSE idle timeout
  // ---------------------------------------------------------------------------

  describe('SSE idle timeout', () => {
    it('closes the response after 5 minutes of no events (IDLE_TIMEOUT_MS = 5min)', async () => {
      jest.useFakeTimers();

      const orgId = 'org-timeout-test';
      const flowRunId = 'run-timeout-1';
      const res = makeRes();

      const p = svc.pipeStream(orgId, flowRunId, undefined, res as unknown as Response, 'user-1');
      await jest.advanceTimersByTimeAsync(5 * 60 * 1000 - 100);
      expect(res.end).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(200);
      await p;

      expect(res.end).toHaveBeenCalled();

      jest.useRealTimers();
    });
  });

  // ---------------------------------------------------------------------------
  // pipeStream resilience (roulette 5-1/5-2/5-4)
  // ---------------------------------------------------------------------------

  describe('pipeStream resilience (roulette 5-1/5-2/5-4)', () => {
    // Re-declare local helpers via the module-level makeRepo/makeRedis/makeRes.
    it('breaks the loop and releases the org slot when the client disconnects', async () => {
      const orgId = 'org-close';
      const flowRunId = 'run-close';
      // xread blocks (never-resolving promise) so ONLY a client 'close' can end the
      // loop — proving the close-race breaks immediately instead of waiting out the
      // 30s BLOCK. (Without the Promise.race in E1 Step 4 this test would hang.)
      redis.xread.mockImplementation(() => new Promise(() => {}));
      const res = makeRes();
      const p = svc.pipeStream(orgId, flowRunId, undefined, res as unknown as Response, 'user-1');
      // Flush pending microtasks until pipeStream has registered its 'close'
      // listener. A single tick was enough before B3; the slot admission and the
      // tail-cursor XREVRANGE now sit between entry and that registration, and a
      // 'close' emitted too early is simply not observed — the never-resolving
      // xread above would then hang the test rather than fail it.
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
      (res.emit as (ev: string) => void)('close'); // browser drops the connection
      await p;
      const connections = (svc as unknown as { orgConnections: Map<string, number> }).orgConnections;
      expect(connections.get(orgId)).toBeUndefined();
      // ADR B3: the cluster-wide slot must be released on the same disconnect
      // path, not just the local counter — a leaked ZSET member would survive
      // for the full staleness window and eat the org's cap.
      expect(slotStore.count(runEventsSseSlotsKey(orgId))).toBe(0);
    });

    it('holds a cluster-wide slot for the lifetime of the stream', async () => {
      // Negative control for the release assertion above: if pipeStream never
      // claimed a slot at all, that assertion would pass vacuously.
      const orgId = 'org-holds-slot';
      redis.xread.mockImplementation(() => new Promise(() => {}));
      const res = makeRes();
      const p = svc.pipeStream(orgId, 'run-holds-slot', undefined, res as unknown as Response, 'user-1');
      for (let i = 0; i < 20; i += 1) await Promise.resolve();

      expect(slotStore.count(runEventsSseSlotsKey(orgId))).toBe(1);

      (res.emit as (ev: string) => void)('close');
      await p;
    });

    it('rejects with 429 when another pod already holds the org cap', async () => {
      // The whole point of B3: this connection is the FIRST on this pod, so the
      // local counter would admit it. Only the shared ZSET knows the org is full.
      const orgId = 'org-other-pod';
      const key = runEventsSseSlotsKey(orgId);
      const limit = Number(process.env.SSE_PER_ORG_LIMIT ?? 50);
      for (let i = 0; i < limit; i += 1) slotStore.put(key, `other-pod-conn-${i}`, Date.now());

      const res = makeRes();
      await svc.pipeStream(orgId, 'run-other-pod', undefined, res as unknown as Response, 'user-1');

      expect(res.statusCode).toBe(429);
      expect(res.end).toHaveBeenCalledWith(JSON.stringify({ error: 'too_many_streams', limit }));
      // Rejected before any SSE headers were committed — the 429 must be a real
      // JSON response, not a half-open text/event-stream.
      expect(res.flushHeaders).not.toHaveBeenCalled();
    });

    it('leaves places for the others: one person has a limit of their own', async () => {
      const orgId = 'org-one-person';
      for (let i = 0; i < 20; i += 1) slotStore.put(`${runEventsSseSlotsKey(orgId)}:user-1`, `conn-${i}`, Date.now());
      const res = makeRes();
      await svc.pipeStream(orgId, 'run-1', undefined, res as unknown as Response, 'user-1');
      expect(res.end).toHaveBeenCalledWith(JSON.stringify({ error: 'too_many_streams', limit: 20 }));

      redis.xread.mockResolvedValueOnce([[SHARED_RUN_EVENTS_STREAM_KEY, [['3-0', ['event', JSON.stringify({ type: 'run-finished', runId: 'run-1', ts: '', status: 'SUCCEEDED' })]]]]]);
      const other = makeRes();
      await svc.pipeStream(orgId, 'run-1', undefined, other as unknown as Response, 'user-2');
      expect(other.statusCode).not.toBe(429);
    });

    it('falls back to the per-pod cap when Redis is down instead of blocking connects', async () => {
      slotStore.failing = true;
      const orgId = 'org-redis-down';
      const finished = JSON.stringify({ type: 'run-finished', runId: 'run-redis-down', ts: '', status: 'SUCCEEDED' });
      redis.xread.mockResolvedValueOnce([[SHARED_RUN_EVENTS_STREAM_KEY, [['3-0', ['event', finished]]]]]);

      const res = makeRes();
      await svc.pipeStream(orgId, 'run-redis-down', undefined, res as unknown as Response, 'user-1');

      expect(res.statusCode).not.toBe(429);
      expect(res.flushHeaders).toHaveBeenCalled();
      // And the local counter still released, so a Redis outage cannot wedge the
      // per-pod bound either.
      const connections = (svc as unknown as { orgConnections: Map<string, number> }).orgConnections;
      expect(connections.get(orgId)).toBeUndefined();
    });

    it('retries after a transient XREAD error instead of throwing', async () => {
      jest.useFakeTimers();
      const orgId = 'org-xread-err';
      const flowRunId = 'run-xread-err';
      const finished = JSON.stringify({ type: 'run-finished', runId: flowRunId, ts: '', status: 'SUCCEEDED' });
      redis.xread.mockRejectedValueOnce(new Error('ECONNRESET'));
      redis.xread.mockResolvedValueOnce([[SHARED_RUN_EVENTS_STREAM_KEY, [['2-0', ['event', finished]]]]]);
      const res = makeRes();
      const p = svc.pipeStream(orgId, flowRunId, undefined, res as unknown as Response, 'user-1');
      await jest.advanceTimersByTimeAsync(1000); // the backoff before retry
      await p;
      expect(res.write).toHaveBeenCalledWith(`id: 2-0\nevent: run-finished\ndata: ${finished}\n\n`);
      jest.useRealTimers();
    });

    it('a viewer that fell behind reads what it missed from Redis, without a gap or a repetition', async () => {
      const flowRunId = 'run-slow';
      const entry = (id: string, type = 'vertex-built') => [id, ['event', JSON.stringify({ type, runId: flowRunId, ts: '' })]];
      const all = Array.from({ length: 1_200 }, (_, i) => entry(`1-${i}`));
      redis.xread.mockResolvedValueOnce([[SHARED_RUN_EVENTS_STREAM_KEY, [all[0]]]]);
      redis.xread.mockResolvedValueOnce([[SHARED_RUN_EVENTS_STREAM_KEY, all.slice(1)]]);
      redis.xrange.mockImplementation((_key: string, from: string) => Promise.resolve([...all, entry('2-0', 'run-finished')].filter(([id]) => isLaterStreamId(id as string, from.slice(1))).slice(0, 200)));
      // The first write waits until the rest is there.
      let first = true;
      const res = makeRes();
      (res.write as jest.Mock).mockImplementation((chunk: string) => {
        (res.writes as string[]).push(chunk);
        if (!first) return true;
        first = false;
        setTimeout(() => (res.emit as (ev: string) => void)('drain'), 50);
        return false;
      });

      await svc.pipeStream('org-slow', flowRunId, undefined, res as unknown as Response, 'user-1');

      const ids = (res.writes as string[]).map((w) => /^id: (\S+)/.exec(w)?.[1]);
      expect(ids).toEqual([...all.map(([id]) => id), '2-0']);
    });

    it('lets others go on between large events of a page (svc-1016-07)', async () => {
      const [large, last] = ['log', 'run-finished'].map((type) => JSON.stringify({ type, runId: 'run-large', message: 'x '.repeat(50_000) }));
      const order: string[] = [];
      redis.xrange.mockImplementationOnce(() => {
        setImmediate(() => order.push('others'));
        return Promise.resolve([large, last].map((event, i) => [`1748392847124-${i}`, ['event', event]]));
      });
      const { parse } = JSON;
      const spy = jest.spyOn(JSON, 'parse').mockImplementation((text: string) => {
        if (text === large || text === last) order.push('event');
        return parse(text) as unknown;
      });
      try {
        await svc.pipeStream('org-large', 'run-large', '1748392847123-0', makeRes() as unknown as Response, 'user-1');
      } finally {
        spy.mockRestore();
      }
      // Each event is read more than once.
      expect(order.filter((what, i) => what !== order[i - 1])).toEqual(['event', 'others', 'event']);
    });

    it('writes a heartbeat comment on an idle tick', async () => {
      jest.useFakeTimers();
      const orgId = 'org-hb';
      const flowRunId = 'run-hb';
      const res = makeRes();
      const p = svc.pipeStream(orgId, flowRunId, undefined, res as unknown as Response, 'user-1');
      await jest.advanceTimersByTimeAsync(30 * 1000);
      expect((res.writes as string[]).some((w) => w.includes(': heartbeat'))).toBe(true);
      (res.emit as (ev: string) => void)('close');
      await p;
      jest.useRealTimers();
    });

    it('resets the idle window on a written event (true idle timeout, not absolute cap)', async () => {
      jest.useFakeTimers();
      const orgId = 'org-reset';
      const flowRunId = 'run-reset';
      const ev = (id: string, type: string) => [[SHARED_RUN_EVENTS_STREAM_KEY, [[id, ['event', JSON.stringify({ type, runId: flowRunId, ts: '', status: 'RUNNING' })]]]]];
      // An event every 200 s: with an absolute limit of 300 s the last one never arrives.
      const after200s = (result: unknown) => () => new Promise((resolve) => setTimeout(() => resolve(result), 200_000));
      redis.xread.mockImplementationOnce(after200s(ev('1-0', 'vertex-built')));
      redis.xread.mockImplementationOnce(after200s(ev('2-0', 'vertex-built')));
      redis.xread.mockImplementationOnce(after200s(ev('3-0', 'run-finished')));
      const res = makeRes();
      const p = svc.pipeStream(orgId, flowRunId, undefined, res as unknown as Response, 'user-1');
      await jest.advanceTimersByTimeAsync(600_000);
      await p;
      const writes = res.writes as string[];
      expect(writes.some((w) => w.includes('event: run-finished'))).toBe(true);
      jest.useRealTimers();
    });
  });

  // ---------------------------------------------------------------------------
  // writeSse drain-wait bound (deferred Minor from roulette 5-5, 2026-07-16
  // remediation): the drain-wait added there was UNBOUNDED — a socket wedged
  // under backpressure that never emits 'drain' or 'close' held its per-org
  // cap slot forever, past IDLE_TIMEOUT_MS, because the idle-timeout check at
  // the top of the loop can't re-run while the loop is parked awaiting the
  // write. These tests cover the bounded replacement.
  // ---------------------------------------------------------------------------
  describe('writeSse drain-wait bound', () => {
    it('tears down a wedged connection and releases the org cap slot when backpressure never drains or closes', async () => {
      jest.useFakeTimers();
      const orgId = 'org-wedged';
      const flowRunId = 'run-wedged';

      const vertexPayload = JSON.stringify({ type: 'vertex-built', runId: flowRunId, vertexId: 'v1', ts: '', outputs: {} });
      redis.xread.mockResolvedValueOnce([[SHARED_RUN_EVENTS_STREAM_KEY, [['1-0', ['event', vertexPayload]]]]]);
      // The next event is there too, but the wedged write must stop the loop before it.
      redis.xread.mockResolvedValueOnce([[SHARED_RUN_EVENTS_STREAM_KEY, [['2-0', ['event', JSON.stringify({ type: 'run-finished', runId: flowRunId, ts: '', status: 'SUCCEEDED' })]]]]]);

      // res.write() always reports backpressure and NEVER emits 'drain' or
      // 'close' on its own — only the bounded drain-wait timeout may end this.
      const res = makeRes({ write: jest.fn(() => false) });

      const p = svc.pipeStream(orgId, flowRunId, undefined, res as unknown as Response, 'user-1');
      // Let pipeStream run up through the wedged write and register its
      // drain/close/timeout listeners before advancing the clock.
      await jest.advanceTimersByTimeAsync(0);
      // Advance past the drain-wait bound (30s — see DRAIN_TIMEOUT_MS) without
      // ever emitting 'drain' or 'close'.
      await jest.advanceTimersByTimeAsync(30 * 1000 + 100);
      await p;

      expect(res.destroy).toHaveBeenCalled();
      const connections = (svc as unknown as { orgConnections: Map<string, number> }).orgConnections;
      expect(connections.get(orgId)).toBeUndefined();
      // Only the first (wedged) write happened — the loop must not have looped
      // back around to read/write a second event on the dead socket.
      expect((res.write as jest.Mock).mock.calls.length).toBe(1);

      jest.useRealTimers();
    });

    it('clears the drain-wait timer and continues the stream when drain arrives before the bound', async () => {
      jest.useFakeTimers();
      const orgId = 'org-drains-in-time';
      const flowRunId = 'run-drains-in-time';

      const vertexPayload = JSON.stringify({ type: 'vertex-built', runId: flowRunId, vertexId: 'v1', ts: '', outputs: {} });
      const finishedPayload = JSON.stringify({ type: 'run-finished', runId: flowRunId, ts: '', status: 'SUCCEEDED' });
      redis.xread.mockResolvedValueOnce([[SHARED_RUN_EVENTS_STREAM_KEY, [['1-0', ['event', vertexPayload]]]]]);
      redis.xread.mockResolvedValueOnce([[SHARED_RUN_EVENTS_STREAM_KEY, [['2-0', ['event', finishedPayload]]]]]);

      let writeCall = 0;
      const res = makeRes({
        write: jest.fn(() => {
          writeCall++;
          if (writeCall === 1) {
            // Backpressure on the first write, but 'drain' fires well inside
            // the bound (10ms vs a 30s timeout).
            setTimeout(() => (res.emit as (ev: string, ...a: unknown[]) => void)('drain'), 10);
            return false;
          }
          return true;
        }),
      });

      const p = svc.pipeStream(orgId, flowRunId, undefined, res as unknown as Response, 'user-1');
      await jest.advanceTimersByTimeAsync(10); // fires the queued 'drain'
      // Advance past where the drain-wait bound WOULD have fired had the timer
      // not been cleared on drain — proves no leaked/duplicate teardown.
      await jest.advanceTimersByTimeAsync(30 * 1000 + 100);
      await p;

      expect(res.destroy).not.toHaveBeenCalled();
      expect(((res.write as jest.Mock).mock.calls as unknown[][])[1]?.[0]).toContain('event: run-finished');
      const connections = (svc as unknown as { orgConnections: Map<string, number> }).orgConnections;
      expect(connections.get(orgId)).toBeUndefined();
      // No leaked timers (the drain-wait timeout must have been cleared, not
      // just outrun) once the stream has cleanly finished.
      expect(jest.getTimerCount()).toBe(0);

      jest.useRealTimers();
    });
  });
});

// Blank is 0, which refused every live view; a text is NaN, which no count reaches.
describe('SSE_PER_ORG_LIMIT (svc-952-03)', () => {
  const before = process.env.SSE_PER_ORG_LIMIT;
  afterEach(() => {
    if (before === undefined) delete process.env.SSE_PER_ORG_LIMIT;
    else process.env.SSE_PER_ORG_LIMIT = before;
  });

  it.each(['', '0', '-1', 'fifty'])('refuses to start with %j', (value) => {
    process.env.SSE_PER_ORG_LIMIT = value;
    expect(() => ssePerOrgLimit()).toThrow('SSE_PER_ORG_LIMIT');
  });

  it('is 50 when it is not set', () => {
    delete process.env.SSE_PER_ORG_LIMIT;
    expect(ssePerOrgLimit()).toBe(50);
    process.env.SSE_PER_ORG_LIMIT = '7';
    expect(ssePerOrgLimit()).toBe(7);
  });
});
