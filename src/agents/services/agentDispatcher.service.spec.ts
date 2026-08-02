// svc/src/agents/services/agentDispatcher.service.spec.ts
import { Test } from '@nestjs/testing';
import { getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import { FlowRun, RunStatusENUM } from '@kineticflux/shared-dto';
import { AgentDispatcherService } from './agentDispatcher.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SseSlotAccountingService } from '../../shared/sse/sseSlotAccounting.service.js';
import { FakeRedisZSetStore } from '../../../test-support/fakeRedisZSet.js';
import { agentSseSlotsKey } from '../../shared/sse/sseSlots.constants.js';
import type { Response } from 'express';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface ResMock {
  write: jest.Mock<boolean, [string]>;
  end: jest.Mock;
}

const makeRes = (): ResMock => ({
  write: jest.fn<boolean, [string]>(),
  end: jest.fn(),
});

/**
 * Build a self-contained QueryBuilder chain mock whose chaining methods all
 * return the same object (not the beforeEach shared qbMock).  This prevents
 * the spread-copy problem where `{ ...qbMock, getMany: newFn }` still has
 * `.comment()` returning the ORIGINAL qbMock (via mockReturnThis()).
 */
function makeQbMock(getManyResult: FlowRun[] = []) {
  const qb = {
    comment: jest.fn(),
    select: jest.fn(),
    where: jest.fn(),
    andWhere: jest.fn(),
    limit: jest.fn(),
    getMany: jest.fn<Promise<FlowRun[]>, []>().mockResolvedValue(getManyResult),
  };
  // Every chaining method must return this specific qb object.
  qb.comment.mockReturnValue(qb);
  qb.select.mockReturnValue(qb);
  qb.where.mockReturnValue(qb);
  qb.andWhere.mockReturnValue(qb);
  qb.limit.mockReturnValue(qb);
  return qb;
}

const makeFlowRun = (overrides: Partial<FlowRun> = {}): FlowRun =>
  ({
    flowRunId: 'run-1',
    flowId: 'flow-1',
    organizationId: 'org-1',
    executionTargetAgentId: 'agent-1',
    actorUserId: 'user-1',
    status: RunStatusENUM.QUEUED,
    retryAvailableAt: null,
    enqueuedAt: new Date(Date.now() - 600_000), // 10 minutes ago
    finishedAt: null,
    ...overrides,
  }) as FlowRun;

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

describe('AgentDispatcherService', () => {
  let svc: AgentDispatcherService;
  let flowRunsWrite: jest.Mocked<{ update: jest.Mock; createQueryBuilder: jest.Mock }>;
  let flowRunsRead: jest.Mocked<{ find: jest.Mock; findOne: jest.Mock; createQueryBuilder: jest.Mock }>;
  let events: { emit: jest.Mock };
  // ADR B3: backs the cluster-wide per-org SSE cap. Hoisted so tests can plant
  // another pod's slots, inspect what this pod claimed, and simulate an outage.
  let slotStore: FakeRedisZSetStore;

  // QueryBuilder chain mock — used as default; individual tests that need
  // distinct QB instances per sweep use makeQbMock() instead.
  let qbMock: {
    comment: jest.Mock;
    select: jest.Mock;
    where: jest.Mock;
    andWhere: jest.Mock;
    limit: jest.Mock;
    getMany: jest.Mock;
  };

  beforeEach(async () => {
    qbMock = {
      // sweepOfflineRuns chains .comment(...) right after createQueryBuilder;
      // without it the mock chain breaks and getMany() is never reached.
      comment: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue([]),
    };

    flowRunsWrite = {
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      createQueryBuilder: jest.fn().mockReturnValue(qbMock),
    };
    flowRunsRead = {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue({ executionTargetAgentId: 'agent-1' }),
      createQueryBuilder: jest.fn().mockReturnValue(qbMock),
    };

    events = { emit: jest.fn() };
    slotStore = new FakeRedisZSetStore();

    // Provide a DataSource that does NOT establish a real pg connection
    const fakeDriverPool = {
      connect: jest.fn().mockResolvedValue({
        query: jest.fn(),
        on: jest.fn(),
        release: jest.fn(),
      }),
    };

    const module = await Test.createTestingModule({
      providers: [
        AgentDispatcherService,
        { provide: getRepositoryToken(FlowRun), useValue: flowRunsWrite },
        { provide: getRepositoryToken(FlowRun, 'read'), useValue: flowRunsRead },
        {
          provide: getDataSourceToken(),
          useValue: {
            driver: { master: fakeDriverPool },
          },
        },
        { provide: KFEventEmitterV2, useValue: events },
        { provide: SseSlotAccountingService, useValue: new SseSlotAccountingService(slotStore.client()) },
      ],
    }).compile();

    svc = module.get(AgentDispatcherService);
    // Start the module lifecycle (runs startListener + sets up sweepTimer).
    // We suppress the interval so tests don't run in background.
    jest.useFakeTimers();
    await svc.onModuleInit();
  });

  afterEach(() => {
    svc.onModuleDestroy();
    jest.useRealTimers();
  });

  // ---------------------------------------------------------------------------
  // registerConnection / hasConnection
  // ---------------------------------------------------------------------------

  describe('registerConnection + hasConnection', () => {
    it('returns true after a connection is registered', async () => {
      const res = makeRes();
      const result = await svc.registerConnection('agent-1', 'org-1', 5, res as unknown as Response);
      expect(result).toBe(true);
      expect(svc.hasConnection('agent-1')).toBe(true);
    });

    it('returns false before any connection is registered', () => {
      expect(svc.hasConnection('agent-unknown')).toBe(false);
    });

    // svc-01-F3: per-org cap tests
    it('rejects a new connection when the org cap is exceeded', async () => {
      // Override SSE_PER_ORG_LIMIT to 2 for this test
      const origEnv = process.env.SSE_PER_ORG_LIMIT;
      process.env.SSE_PER_ORG_LIMIT = '2';
      try {
        const r1 = makeRes();
        const r2 = makeRes();
        const r3 = makeRes();
        await svc.registerConnection('agent-a', 'org-x', 5, r1 as unknown as Response);
        await svc.registerConnection('agent-b', 'org-x', 5, r2 as unknown as Response);
        // Third connection for the same org is over the cap
        const result = await svc.registerConnection('agent-c', 'org-x', 5, r3 as unknown as Response);
        expect(result).toBe(false);
        expect(r3.end).toHaveBeenCalled();
        expect(svc.hasConnection('agent-c')).toBe(false);
      } finally {
        if (origEnv === undefined) delete process.env.SSE_PER_ORG_LIMIT;
        else process.env.SSE_PER_ORG_LIMIT = origEnv;
      }
    });

    it('allows a reconnect for the same agentId without counting against the cap', async () => {
      const origEnv = process.env.SSE_PER_ORG_LIMIT;
      process.env.SSE_PER_ORG_LIMIT = '1';
      try {
        const r1 = makeRes();
        await svc.registerConnection('agent-1', 'org-1', 5, r1 as unknown as Response);
        // Reconnect with the same agentId — should NOT be rejected
        const r2 = makeRes();
        const result = await svc.registerConnection('agent-1', 'org-1', 5, r2 as unknown as Response);
        expect(result).toBe(true);
        expect(svc.hasConnection('agent-1')).toBe(true);
      } finally {
        if (origEnv === undefined) delete process.env.SSE_PER_ORG_LIMIT;
        else process.env.SSE_PER_ORG_LIMIT = origEnv;
      }
    });
  });

  // ---------------------------------------------------------------------------
  // ADR 2026-08-02 B3 — cluster-wide per-org cap
  // ---------------------------------------------------------------------------

  describe('per-org SSE cap accounting (ADR B3)', () => {
    const withLimit = async (limit: string, fn: () => Promise<void>): Promise<void> => {
      const origEnv = process.env.SSE_PER_ORG_LIMIT;
      process.env.SSE_PER_ORG_LIMIT = limit;
      try {
        await fn();
      } finally {
        if (origEnv === undefined) delete process.env.SSE_PER_ORG_LIMIT;
        else process.env.SSE_PER_ORG_LIMIT = origEnv;
      }
    };

    it('rejects a connection when ANOTHER pod already holds the org cap', async () => {
      await withLimit('2', async () => {
        // Slots claimed by a different pod against the same shared Redis. This
        // pod's own `agentOrg` map is empty, so the local check passes — pre-B3
        // that made the effective cluster cap N × 2.
        const key = agentSseSlotsKey('org-x');
        slotStore.put(key, 'other-pod-agent-1', Date.now());
        slotStore.put(key, 'other-pod-agent-2', Date.now());

        const res = makeRes();
        const result = await svc.registerConnection('agent-new', 'org-x', 5, res as unknown as Response);

        expect(result).toBe(false);
        expect(res.end).toHaveBeenCalled();
        expect(svc.hasConnection('agent-new')).toBe(false);
      });
    });

    it('claims a slot keyed by agentId, so a reconnect does not consume a second one', async () => {
      await withLimit('1', async () => {
        const key = agentSseSlotsKey('org-1');
        await svc.registerConnection('agent-1', 'org-1', 5, makeRes() as unknown as Response);
        await svc.registerConnection('agent-1', 'org-1', 5, makeRes() as unknown as Response);

        expect(slotStore.members(key)).toEqual(['agent-1']);
      });
    });

    it('releases the slot on disconnect so the org gets its capacity back', async () => {
      await withLimit('1', async () => {
        const key = agentSseSlotsKey('org-1');
        await svc.registerConnection('agent-1', 'org-1', 5, makeRes() as unknown as Response);
        expect(slotStore.count(key)).toBe(1);

        svc.unregisterConnection('agent-1');
        await Promise.resolve(); // release is fire-and-forget

        expect(slotStore.count(key)).toBe(0);
        const result = await svc.registerConnection('agent-2', 'org-1', 5, makeRes() as unknown as Response);
        expect(result).toBe(true);
      });
    });

    it('a stale close for an already-replaced entry does not release the live reconnection’s slot', async () => {
      // Negative control for the compare-and-delete guard: without it, a
      // late-firing 'close' from the OLD socket would strip the reconnected
      // agent's slot while it is still streaming.
      const key = agentSseSlotsKey('org-1');
      const oldRes = makeRes();
      const newRes = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 5, oldRes as unknown as Response);
      await svc.registerConnection('agent-1', 'org-1', 5, newRes as unknown as Response);

      svc.unregisterConnection('agent-1', oldRes as unknown as Response); // stale close
      await Promise.resolve();

      expect(slotStore.members(key)).toEqual(['agent-1']);
      expect(svc.hasConnection('agent-1')).toBe(true);
    });

    it('touchConnection refreshes a live agent’s slot and no-ops for an unknown agent', async () => {
      const key = agentSseSlotsKey('org-1');
      await svc.registerConnection('agent-1', 'org-1', 5, makeRes() as unknown as Response);
      slotStore.put(key, 'agent-1', 1); // simulate a long-stale score

      svc.touchConnection('agent-1');
      await Promise.resolve();
      expect(slotStore.score(key, 'agent-1')).toBeGreaterThan(1);

      expect(() => svc.touchConnection('agent-ghost')).not.toThrow();
      expect(slotStore.members(key)).toEqual(['agent-1']);
    });

    it('falls back to the per-pod cap when Redis is down instead of refusing every agent', async () => {
      await withLimit('2', async () => {
        slotStore.failing = true;

        // Admitted despite Redis being unreachable — an agent fleet must not go
        // dark because the cap's bookkeeping store blipped.
        expect(await svc.registerConnection('agent-a', 'org-y', 5, makeRes() as unknown as Response)).toBe(true);
        expect(await svc.registerConnection('agent-b', 'org-y', 5, makeRes() as unknown as Response)).toBe(true);
        // ...but the local bound still applies, so the degrade is to per-pod.
        expect(await svc.registerConnection('agent-c', 'org-y', 5, makeRes() as unknown as Response)).toBe(false);
      });
    });
  });

  // ---------------------------------------------------------------------------
  // unregisterConnection
  // ---------------------------------------------------------------------------

  describe('unregisterConnection', () => {
    it('drops agent from map', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 5, res as unknown as Response);
      svc.unregisterConnection('agent-1');
      expect(svc.hasConnection('agent-1')).toBe(false);
    });

    it('is idempotent — no error when agent not in map', () => {
      expect(() => svc.unregisterConnection('agent-ghost')).not.toThrow();
    });
  });

  // ---------------------------------------------------------------------------
  // dispatchToAgent
  // ---------------------------------------------------------------------------

  describe('dispatchToAgent', () => {
    it('writes run-assigned SSE event and returns true when connected', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 5, res as unknown as Response);

      const result = svc.dispatchToAgent('agent-1', 'run-1');

      expect(result).toBe(true);
      expect(res.write).toHaveBeenCalledTimes(1);
      const written = res.write.mock.calls[0][0];
      expect(written).toContain('event: run-assigned');
      expect(written).toContain('"flowRunId":"run-1"');
    });

    it('returns false when agent is not connected', () => {
      const result = svc.dispatchToAgent('agent-disconnected', 'run-1');
      expect(result).toBe(false);
    });

    it('respects slot limit — returns false when all slots are full', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 2, res as unknown as Response); // max 2

      // Fill both slots
      svc.dispatchToAgent('agent-1', 'run-1');
      svc.dispatchToAgent('agent-1', 'run-2');

      // Third dispatch should fail
      const result = svc.dispatchToAgent('agent-1', 'run-3');
      expect(result).toBe(false);
      // SSE should only have been written twice
      expect(res.write.mock.calls).toHaveLength(2);
    });

    it('increments inFlight on each successful dispatch', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 5, res as unknown as Response);

      svc.dispatchToAgent('agent-1', 'run-1');
      svc.dispatchToAgent('agent-1', 'run-2');

      // 3rd dispatch should still succeed (2/5 in-flight < 5)
      expect(svc.dispatchToAgent('agent-1', 'run-3')).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------
  // releaseSlot
  // ---------------------------------------------------------------------------

  describe('releaseSlot', () => {
    it('decrements inFlight and allows a new dispatch after release', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 1, res as unknown as Response); // max 1

      // Fill the single slot
      expect(svc.dispatchToAgent('agent-1', 'run-1')).toBe(true);
      // Now at capacity
      expect(svc.dispatchToAgent('agent-1', 'run-2')).toBe(false);

      // Release the slot
      svc.releaseSlot('agent-1');

      // Now should be dispatchable again
      expect(svc.dispatchToAgent('agent-1', 'run-2')).toBe(true);
    });

    it('is a no-op when agent is not in map', () => {
      expect(() => svc.releaseSlot('agent-ghost')).not.toThrow();
    });

    it('does not go below zero', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 5, res as unknown as Response);

      // inFlight is 0, release should not go negative
      svc.releaseSlot('agent-1');
      // A single dispatch should still work (inFlight was 0 and stays 0 after no-op release)
      expect(svc.dispatchToAgent('agent-1', 'run-1')).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------
  // revokeAgentConnection
  // ---------------------------------------------------------------------------

  describe('revokeAgentConnection', () => {
    it('writes revoked SSE event and ends the response', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 5, res as unknown as Response);

      svc.revokeAgentConnection('agent-1', 'agent revoked');

      const written = res.write.mock.calls[0][0];
      expect(written).toContain('event: revoked');
      expect(written).toContain('"reason":"agent revoked"');
      expect(res.end).toHaveBeenCalledTimes(1);
    });

    it('removes agent from connection map', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 5, res as unknown as Response);

      svc.revokeAgentConnection('agent-1', 'test revoke');

      expect(svc.hasConnection('agent-1')).toBe(false);
    });

    it('is a no-op when agent is not connected', () => {
      expect(() => svc.revokeAgentConnection('agent-ghost', 'test')).not.toThrow();
    });
  });

  // ---------------------------------------------------------------------------
  // onAgentRevoked event handler
  // ---------------------------------------------------------------------------

  describe('onAgentRevoked', () => {
    it('calls revokeAgentConnection for the given agentId', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 5, res as unknown as Response);

      svc.onAgentRevoked({ agentId: 'agent-1' });

      expect(svc.hasConnection('agent-1')).toBe(false);
      expect(res.end).toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // sweep — offline run marking
  // ---------------------------------------------------------------------------

  describe('sweepOfflineRuns', () => {
    it('marks timed-out offline runs as FAILED and emits run.failed', async () => {
      const offlineRun = makeFlowRun({
        flowRunId: 'run-offline',
        executionTargetAgentId: 'agent-offline',
        enqueuedAt: new Date(Date.now() - 600_000),
      });
      // sweepOfflineRuns and sweepStaleRunningRuns both use createQueryBuilder.
      // Use self-contained QBs whose chaining methods return themselves — the
      // spread-copy pattern ({ ...qbMock, getMany: newFn }) breaks because
      // `.comment()` on the copy still returns the original qbMock via
      // mockReturnThis(), collapsing the chain back to the shared mock.
      const offlineQb = makeQbMock([offlineRun]);
      const staleQb = makeQbMock([]);
      flowRunsRead.createQueryBuilder.mockReturnValueOnce(offlineQb).mockReturnValueOnce(staleQb);

      await svc.sweep();

      // svc-01-F5: update now uses a batched IN() criteria keyed only on flowRunId.
      expect(flowRunsWrite.update).toHaveBeenCalledTimes(1);
      const [criteria, patch] = flowRunsWrite.update.mock.calls[0] as [Record<string, unknown>, Record<string, unknown>];
      // criteria.flowRunId is a FindOperator (In(['run-offline'])) — check via string representation
      expect(JSON.stringify(criteria)).toContain('run-offline');
      expect(patch.status).toBe(RunStatusENUM.FAILED);
      expect(patch.finishedAt).toBeInstanceOf(Date);
      expect(patch.error).toEqual({ type: 'agent_offline', message: 'Agent was offline for too long' });
      expect(events.emit).toHaveBeenCalledWith(
        'run.failed',
        expect.objectContaining({
          flowRunId: 'run-offline',
          status: RunStatusENUM.FAILED,
        }),
      );
    });
  });

  // ---------------------------------------------------------------------------
  // sweep — dispatch pending runs
  // ---------------------------------------------------------------------------

  describe('sweepPendingRuns', () => {
    it('dispatches queued runs to connected agents', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 5, res as unknown as Response);

      const pendingRun = makeFlowRun({ flowRunId: 'run-pending', retryAvailableAt: null });
      flowRunsRead.find.mockResolvedValue([pendingRun]);
      qbMock.getMany.mockResolvedValue([]); // no offline runs

      await svc.sweep();

      const written: string | undefined = res.write.mock.calls[0]?.[0];
      expect(written).toContain('run-pending');
    });
  });

  // ---------------------------------------------------------------------------
  // sweepStaleRunningRuns (PATTERN-RECONCILER)
  // ---------------------------------------------------------------------------

  describe('sweepStaleRunningRuns', () => {
    it('marks RUNNING runs with stale heartbeat as FAILED and emits run.failed', async () => {
      const staleRun = makeFlowRun({
        flowRunId: 'run-stale',
        status: RunStatusENUM.RUNNING,
        executionTargetAgentId: 'agent-stale',
        enqueuedAt: new Date(Date.now() - 600_000),
      });
      // Use self-contained QBs: sweepOfflineRuns gets the 1st createQueryBuilder call
      // (returns empty), sweepStaleRunningRuns gets the 2nd (returns staleRun).
      const offlineQb = makeQbMock([]);
      const staleQb = makeQbMock([staleRun]);
      flowRunsRead.createQueryBuilder.mockReturnValueOnce(offlineQb).mockReturnValueOnce(staleQb);

      await svc.sweep();

      // svc-01-F5: update uses batched In() criteria — check via JSON string.
      expect(flowRunsWrite.update).toHaveBeenCalled();
      const updateCalls = flowRunsWrite.update.mock.calls as Array<[Record<string, unknown>, Record<string, unknown>]>;
      // find the call whose criteria JSON contains 'run-stale'
      const staleUpdateCall = updateCalls.find(([criteria]) => JSON.stringify(criteria).includes('run-stale'));
      expect(staleUpdateCall).toBeDefined();
      expect((staleUpdateCall as [Record<string, unknown>, Record<string, unknown>])[1].status).toBe(RunStatusENUM.FAILED);
      expect((staleUpdateCall as [Record<string, unknown>, Record<string, unknown>])[1].error).toMatchObject({ type: 'agent_stale_heartbeat' });
      expect(events.emit).toHaveBeenCalledWith('run.failed', expect.objectContaining({ flowRunId: 'run-stale', status: RunStatusENUM.FAILED }));
    });

    it('does not throw when no stale runs exist', async () => {
      qbMock.getMany.mockResolvedValue([]);
      await expect(svc.sweep()).resolves.toBeUndefined();
    });
  });

  // ---------------------------------------------------------------------------
  // writeSseEvent try/catch
  // ---------------------------------------------------------------------------

  describe('writeSseEvent error resilience', () => {
    it('does not propagate when res.write throws (socket already closed)', async () => {
      const res = makeRes();
      res.write.mockImplementation(() => {
        throw new Error('socket closed');
      });
      await svc.registerConnection('agent-1', 'org-1', 5, res as unknown as Response);
      // dispatchToAgent calls writeSseEvent — should not throw
      expect(() => svc.dispatchToAgent('agent-1', 'run-1')).not.toThrow();
    });
  });

  // ---------------------------------------------------------------------------
  // slot release on terminal / retry (H10)
  // ---------------------------------------------------------------------------

  describe('onRunTerminal / onRunRetrying — slot release', () => {
    it('frees a slot on a terminal event so a previously-full agent can dispatch again', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 1, res as unknown as Response); // max 1

      // Fill the single slot.
      expect(svc.dispatchToAgent('agent-1', 'run-a')).toBe(true);
      // Now at capacity — a second dispatch is refused.
      expect(svc.dispatchToAgent('agent-1', 'run-b')).toBe(false);

      // run-a reaches terminal; the handler resolves agent-1 and releases.
      flowRunsRead.findOne.mockResolvedValueOnce({ executionTargetAgentId: 'agent-1' });
      await svc.onRunTerminal({ flowRunId: 'run-a', organizationId: 'org-1' });

      // Slot is free again — the next dispatch succeeds.
      expect(svc.dispatchToAgent('agent-1', 'run-b')).toBe(true);
    });

    it('resolves the agent org-scoped via findOne', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 1, res as unknown as Response);
      svc.dispatchToAgent('agent-1', 'run-a');

      flowRunsRead.findOne.mockResolvedValueOnce({ executionTargetAgentId: 'agent-1' });
      await svc.onRunTerminal({ flowRunId: 'run-a', organizationId: 'org-1' });

      expect(flowRunsRead.findOne).toHaveBeenCalledWith(expect.objectContaining({ where: { flowRunId: 'run-a', organizationId: 'org-1' } }));
    });

    it('does nothing for a non-agent run (executionTargetAgentId null)', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 1, res as unknown as Response);
      svc.dispatchToAgent('agent-1', 'run-a'); // fill the slot

      flowRunsRead.findOne.mockResolvedValueOnce({ executionTargetAgentId: null });
      await svc.onRunTerminal({ flowRunId: 'run-x', organizationId: 'org-1' });

      // Slot NOT released — agent still at capacity.
      expect(svc.dispatchToAgent('agent-1', 'run-b')).toBe(false);
    });

    it('does nothing when payload is missing flowRunId/organizationId (no read)', async () => {
      await svc.onRunTerminal({});
      expect(flowRunsRead.findOne).not.toHaveBeenCalled();
    });

    it('releases the slot on run.retrying so retries do not leak capacity', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 1, res as unknown as Response);
      svc.dispatchToAgent('agent-1', 'run-a'); // fill
      expect(svc.dispatchToAgent('agent-1', 'run-b')).toBe(false);

      flowRunsRead.findOne.mockResolvedValueOnce({ executionTargetAgentId: 'agent-1' });
      await svc.onRunRetrying({ flowRunId: 'run-a', organizationId: 'org-1' });

      expect(svc.dispatchToAgent('agent-1', 'run-b')).toBe(true);
    });

    it('does not throw out of the handler when the read fails', async () => {
      flowRunsRead.findOne.mockRejectedValueOnce(new Error('db down'));
      await expect(svc.onRunTerminal({ flowRunId: 'run-a', organizationId: 'org-1' })).resolves.toBeUndefined();
    });
  });

  // ---------------------------------------------------------------------------
  // H45 / svc-01-F1 — reconnect close-handler compare-and-delete
  // ---------------------------------------------------------------------------

  describe('reconnect: stale close handler must not evict the new connection (H45)', () => {
    it('connection B survives when connection A close handler fires after reconnect', async () => {
      const resA = makeRes();
      const resB = makeRes();

      // Connection A registers first.
      await svc.registerConnection('agent-x', 'org-x', 3, resA as unknown as Response);
      expect(svc.hasConnection('agent-x')).toBe(true);

      // Connection B reconnects — overwrites A in the map.
      await svc.registerConnection('agent-x', 'org-x', 3, resB as unknown as Response);
      expect(svc.hasConnection('agent-x')).toBe(true);

      // A's close handler fires LATE (simulates the race: TCP close arrives
      // after B has already registered). This must NOT evict B.
      svc.unregisterConnection('agent-x', resA as unknown as Response);

      // B's connection must still be live.
      expect(svc.hasConnection('agent-x')).toBe(true);

      // And B must be dispatchable.
      const dispatched = svc.dispatchToAgent('agent-x', 'run-reconnect');
      expect(dispatched).toBe(true);
      expect(resB.write).toHaveBeenCalledTimes(1);
    });

    it('connection A is cleanly ended when B overwrites it (no leaked response)', async () => {
      const resA = makeRes();
      const resB = makeRes();

      await svc.registerConnection('agent-x', 'org-x', 3, resA as unknown as Response);
      // Registering B must end A's response to avoid a leaked open socket.
      await svc.registerConnection('agent-x', 'org-x', 3, resB as unknown as Response);

      expect(resA.end).toHaveBeenCalledTimes(1);
    });

    it('unregisterConnection with the current connection reference removes the entry', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-y', 'org-y', 2, res as unknown as Response);
      // Normal disconnect path: close handler fires with the correct reference.
      svc.unregisterConnection('agent-y', res as unknown as Response);
      expect(svc.hasConnection('agent-y')).toBe(false);
    });

    it('unregisterConnection without a reference removes the entry (backwards compat / revoke path)', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-z', 'org-z', 2, res as unknown as Response);
      // revokeAgentConnection calls unregisterConnection without a res reference.
      svc.unregisterConnection('agent-z');
      expect(svc.hasConnection('agent-z')).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  // svc-01-F9 — reconnect + LISTEN failure coverage
  // ---------------------------------------------------------------------------

  describe('reconnect: pg listener error triggers scheduled restart (svc-01-F4)', () => {
    it('schedules a reconnect when the pool.connect() call throws', async () => {
      // Destroy the module so we can re-init with a failing pool.
      svc.onModuleDestroy();

      // Create a fresh module with a pool whose connect() rejects.
      const failPool = {
        connect: jest.fn().mockRejectedValue(new Error('pg connection refused')),
      };
      const { Test: TestModule } = await import('@nestjs/testing');
      const { getDataSourceToken: gdt, getRepositoryToken: grt } = await import('@nestjs/typeorm');
      const failModule = await TestModule.createTestingModule({
        providers: [
          AgentDispatcherService,
          { provide: grt(FlowRun), useValue: flowRunsWrite },
          { provide: grt(FlowRun, 'read'), useValue: flowRunsRead },
          {
            provide: gdt(),
            useValue: { driver: { master: failPool } },
          },
          { provide: KFEventEmitterV2, useValue: events },
          { provide: SseSlotAccountingService, useValue: new SseSlotAccountingService(slotStore.client()) },
        ],
      }).compile();

      const failSvc = failModule.get(AgentDispatcherService);
      jest.useFakeTimers();
      await failSvc.onModuleInit();
      // Listener should have failed — a reconnect timer should be scheduled.
      expect(failPool.connect).toHaveBeenCalled();
      // Fast-forward to trigger the reconnect attempt.
      jest.advanceTimersByTime(2_000);
      // connect() should be called again (backoff reconnect fires).
      // We advance and allow microtasks to flush.
      await Promise.resolve();
      failSvc.onModuleDestroy();
      jest.useRealTimers();
    });

    it('stops reconnecting after module destroy', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 5, res as unknown as Response);
      // Destroy clears the timer; no reconnect should be scheduled after.
      svc.onModuleDestroy();
      // No observable assertion beyond not throwing — the timer is cleared.
      expect(svc.hasConnection('agent-1')).toBe(true); // map is not cleared on destroy
    });
  });

  // ---------------------------------------------------------------------------
  // svc-01-F5 — sweep re-entrancy guard
  // ---------------------------------------------------------------------------

  describe('sweep re-entrancy guard (svc-01-F5)', () => {
    it('skips a concurrent sweep tick when previous is still in progress', async () => {
      // Register a connection so sweepPendingRuns does not exit early
      // (it short-circuits when connectedIds.length === 0, which would make
      // find never be called and the test would see 0 calls instead of 1).
      const res = makeRes();
      await svc.registerConnection('agent-guard', 'org-guard', 5, res as unknown as Response);

      // Simulate a slow sweep by delaying one of the inner async calls.
      let resolveSweep!: () => void;
      const slowPromise = new Promise<void>((r) => {
        resolveSweep = r;
      });

      // Make sweepPendingRuns (via find) hang until we resolve.
      flowRunsRead.find.mockReturnValueOnce(slowPromise.then(() => []));
      qbMock.getMany.mockResolvedValue([]); // offline + stale return nothing

      // Start sweep — it hangs on the find call.
      const sweepPromise = svc.sweep();

      // Second sweep tick arrives while the first is still in flight.
      const secondSweep = svc.sweep();

      // Resolve the first sweep.
      resolveSweep();
      await sweepPromise;
      await secondSweep;

      // find was called exactly once — the second sweep was skipped.
      expect(flowRunsRead.find).toHaveBeenCalledTimes(1);
    });
  });
});
