/**
 * ConversationInternalController — RES-SVC-12r unit coverage.
 *
 * Two hazards on the runner→svc conversation plane:
 *  - The bootstrap `orgFromRun` lookup read the 'read' replica, so replica lag
 *    turned a live run into a 404 the runner treats as PERMANENT.
 *  - `POST /internal/conversations/append` had no idempotency, so a retry after
 *    a committed-but-timed-out call DUPLICATED a conversation turn — corrupting
 *    the memory window every later LLM call reads.
 *
 * The DB/Redis-backed behaviour of append() itself lives in the int-spec and
 * e2e; what is unit-tested here is the control flow around it.
 */
import { ConflictException, NotFoundException } from '@nestjs/common';
import type { Repository } from 'typeorm';
import type { Redis } from 'ioredis';
import type { FlowRun } from '@kineticflux/shared-dto/runs/flowRun.entity';
import type { Conversation } from '@kineticflux/shared-dto/conversations/conversation.entity';
import { ConversationInternalController } from './conversation-internal.controller.js';
import type { ConversationService } from '../services/conversation.service.js';

const RUN_ID = '018f1a2b-3c4d-7e5f-9c0d-1e2f3a4b5c6d';
const ORG_ID = 'org-1';
const APPEND_RESULT = { conversationId: 'conv-1', appendedSeqs: [7, 8] };

// findWithReplicaFallback skips the fallback query entirely when both repos
// share a connection (correct for single-DB deployments) — so the two mocks
// must look like two different servers or every fallback test here is vacuous.
const REPLICA_CONNECTION = { name: 'read' };
const PRIMARY_CONNECTION = { name: 'default' };

// Returns the repo AND its findOne mock separately: asserting on
// `repo.findOne` directly trips @typescript-eslint/unbound-method, and the
// jest.Mock handle is what the assertions actually want.
function repoMock(run: Partial<FlowRun> | null, connection: object): { repo: Repository<FlowRun>; findOne: jest.Mock } {
  const findOne = jest.fn().mockResolvedValue(run);
  return { repo: { findOne, manager: { connection } } as unknown as Repository<FlowRun>, findOne };
}

interface Harness {
  controller: ConversationInternalController;
  append: jest.Mock;
  redis: { set: jest.Mock; get: jest.Mock; del: jest.Mock };
  readFindOne: jest.Mock;
  primaryFindOne: jest.Mock;
}

function build(opts: { replicaRun?: Partial<FlowRun> | null; primaryRun?: Partial<FlowRun> | null; redis?: Partial<{ set: jest.Mock; get: jest.Mock; del: jest.Mock }> } = {}): Harness {
  const run = { flowRunId: RUN_ID, organizationId: ORG_ID, flowId: 'flow-1' };
  const runsRead = repoMock(opts.replicaRun === undefined ? run : opts.replicaRun, REPLICA_CONNECTION);
  const runsPrimary = repoMock(opts.primaryRun === undefined ? run : opts.primaryRun, PRIMARY_CONNECTION);
  const append = jest.fn().mockResolvedValue(APPEND_RESULT);
  const redis = {
    set: opts.redis?.set ?? jest.fn().mockResolvedValue('OK'),
    get: opts.redis?.get ?? jest.fn().mockResolvedValue(null),
    del: opts.redis?.del ?? jest.fn().mockResolvedValue(1),
  };
  const controller = new ConversationInternalController({ append } as unknown as ConversationService, runsRead.repo, runsPrimary.repo, {} as unknown as Repository<Conversation>, redis as unknown as Redis);
  return { controller, append, redis, readFindOne: runsRead.findOne, primaryFindOne: runsPrimary.findOne };
}

const body = { flowRunId: RUN_ID, flowId: 'flow-1', sessionId: 's-1', messages: [] } as never;

describe('ConversationInternalController — read-your-writes fallback', () => {
  it('serves the bootstrap lookup from the replica when it has the row', async () => {
    const h = build();

    await h.controller.append(body);

    expect(h.readFindOne).toHaveBeenCalledTimes(1);
    expect(h.primaryFindOne).not.toHaveBeenCalled();
  });

  it('falls back to the primary on a replica miss rather than 404ing a live run', async () => {
    const h = build({ replicaRun: null });

    await expect(h.controller.append(body)).resolves.toEqual(APPEND_RESULT);

    expect(h.primaryFindOne).toHaveBeenCalledTimes(1);
    expect(h.append).toHaveBeenCalledWith(expect.objectContaining({ organizationId: ORG_ID }));
  });

  it('still 404s when the run is absent from BOTH replica and primary', async () => {
    const h = build({ replicaRun: null, primaryRun: null });

    await expect(h.controller.append(body)).rejects.toBeInstanceOf(NotFoundException);
    expect(h.append).not.toHaveBeenCalled();
  });
});

describe('ConversationInternalController — append idempotency', () => {
  it('without an Idempotency-Key, behaves exactly as before and never touches Redis', async () => {
    const h = build();

    await expect(h.controller.append(body)).resolves.toEqual(APPEND_RESULT);

    expect(h.append).toHaveBeenCalledTimes(1);
    expect(h.redis.set).not.toHaveBeenCalled();
  });

  it('claims the key with a SHORT TTL before appending, then records the result with the long one', async () => {
    const h = build();

    await h.controller.append(body, 'key-1');

    // Claim: NX with the short claim TTL. Result: no NX, long TTL.
    const [claim, record] = h.redis.set.mock.calls as [unknown[], unknown[]];
    expect(claim).toEqual([expect.any(String), '__in_flight__', 'PX', 60_000, 'NX']);
    expect(record[1]).toBe(JSON.stringify(APPEND_RESULT));
    expect(record[3]).toBe(24 * 60 * 60 * 1000);
    expect(record).not.toContain('NX');
    // The claim must precede the work, or a crash leaves nothing to dedupe on.
    expect(h.append).toHaveBeenCalledTimes(1);
  });

  it('keys by run AND a hash of the supplied key — never the raw client string', async () => {
    const h = build();

    await h.controller.append(body, 'key-with:weird/chars and spaces');

    const key = (h.redis.set.mock.calls[0] as string[])[0];
    expect(key).toContain(RUN_ID);
    expect(key).not.toContain('weird');
    expect(key).toMatch(/^kf:conv-append:[0-9a-f-]+:[0-9a-f]{64}$/);
  });

  it('replays the ORIGINAL response on a duplicate, without appending again', async () => {
    // This is the whole point: a retry must be indistinguishable from the call
    // whose reply was lost, and must NOT double the conversation turn.
    const h = build({ redis: { set: jest.fn().mockResolvedValue(null), get: jest.fn().mockResolvedValue(JSON.stringify(APPEND_RESULT)) } });

    await expect(h.controller.append(body, 'key-1')).resolves.toEqual(APPEND_RESULT);

    expect(h.append).not.toHaveBeenCalled();
  });

  it('409s (retryable) when the first attempt is still in flight', async () => {
    const h = build({ redis: { set: jest.fn().mockResolvedValue(null), get: jest.fn().mockResolvedValue('__in_flight__') } });

    const caught = await h.controller.append(body, 'key-1').catch((e: unknown) => e);

    expect(caught).toBeInstanceOf(ConflictException);
    expect((caught as { retryAfterSeconds?: number }).retryAfterSeconds).toBe(1);
    expect(h.append).not.toHaveBeenCalled();
  });

  it('fails OPEN and appends when Redis cannot be reached', async () => {
    // A duplicated turn is bad; a LOST turn is worse — the runner has no other
    // path to persist it and the conversation silently forgets what happened.
    const h = build({ redis: { set: jest.fn().mockRejectedValue(new Error('redis down')) } });

    await expect(h.controller.append(body, 'key-1')).resolves.toEqual(APPEND_RESULT);

    expect(h.append).toHaveBeenCalledTimes(1);
  });

  it('releases the claim when the append throws, so the retry is effective', async () => {
    // Otherwise a transient failure suppresses every retry for the claim TTL —
    // the same marker-outlives-the-work trap RES-SVC-12 fixed on the terminal
    // endpoint.
    const h = build();
    h.append.mockRejectedValueOnce(new Error('db blip'));

    await expect(h.controller.append(body, 'key-1')).rejects.toThrow('db blip');

    expect(h.redis.del).toHaveBeenCalledTimes(1);
    expect((h.redis.del.mock.calls[0] as string[])[0]).toBe((h.redis.set.mock.calls[0] as string[])[0]);
  });

  it('still returns the result when recording it for replay fails', async () => {
    // The append already committed; losing the marker only costs a later retry
    // its replay, and must never fail the call that succeeded.
    const set = jest.fn().mockResolvedValueOnce('OK').mockRejectedValueOnce(new Error('redis down'));
    const h = build({ redis: { set } });

    await expect(h.controller.append(body, 'key-1')).resolves.toEqual(APPEND_RESULT);
  });
});
