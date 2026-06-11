// svc/src/agents/services/agentDispatcher.service.spec.ts
import { Test } from '@nestjs/testing';
import { getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import { FlowRun, RunStatusENUM } from '@kineticflux/shared-dto';
import { AgentDispatcherService } from './agentDispatcher.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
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

  // QueryBuilder chain mock for sweepOfflineRuns
  let qbMock: {
    comment: jest.Mock;
    select: jest.Mock;
    where: jest.Mock;
    andWhere: jest.Mock;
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
    it('returns true after a connection is registered', () => {
      const res = makeRes();
      svc.registerConnection('agent-1', 5, res as unknown as Response);
      expect(svc.hasConnection('agent-1')).toBe(true);
    });

    it('returns false before any connection is registered', () => {
      expect(svc.hasConnection('agent-unknown')).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  // unregisterConnection
  // ---------------------------------------------------------------------------

  describe('unregisterConnection', () => {
    it('drops agent from map', () => {
      const res = makeRes();
      svc.registerConnection('agent-1', 5, res as unknown as Response);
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
    it('writes run-assigned SSE event and returns true when connected', () => {
      const res = makeRes();
      svc.registerConnection('agent-1', 5, res as unknown as Response);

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

    it('respects slot limit — returns false when all slots are full', () => {
      const res = makeRes();
      svc.registerConnection('agent-1', 2, res as unknown as Response); // max 2

      // Fill both slots
      svc.dispatchToAgent('agent-1', 'run-1');
      svc.dispatchToAgent('agent-1', 'run-2');

      // Third dispatch should fail
      const result = svc.dispatchToAgent('agent-1', 'run-3');
      expect(result).toBe(false);
      // SSE should only have been written twice
      expect(res.write.mock.calls).toHaveLength(2);
    });

    it('increments inFlight on each successful dispatch', () => {
      const res = makeRes();
      svc.registerConnection('agent-1', 5, res as unknown as Response);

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
    it('decrements inFlight and allows a new dispatch after release', () => {
      const res = makeRes();
      svc.registerConnection('agent-1', 1, res as unknown as Response); // max 1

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

    it('does not go below zero', () => {
      const res = makeRes();
      svc.registerConnection('agent-1', 5, res as unknown as Response);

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
    it('writes revoked SSE event and ends the response', () => {
      const res = makeRes();
      svc.registerConnection('agent-1', 5, res as unknown as Response);

      svc.revokeAgentConnection('agent-1', 'agent revoked');

      const written = res.write.mock.calls[0][0];
      expect(written).toContain('event: revoked');
      expect(written).toContain('"reason":"agent revoked"');
      expect(res.end).toHaveBeenCalledTimes(1);
    });

    it('removes agent from connection map', () => {
      const res = makeRes();
      svc.registerConnection('agent-1', 5, res as unknown as Response);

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
    it('calls revokeAgentConnection for the given agentId', () => {
      const res = makeRes();
      svc.registerConnection('agent-1', 5, res as unknown as Response);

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
      // sweepOfflineRuns and sweepStaleRunningRuns both use createQueryBuilder
      // (in that order — Promise.all calls sweepOfflineRuns before sweepStaleRunningRuns).
      // Give each its own QB so each sweep returns only its own runs.
      const offlineQb = { ...qbMock, getMany: jest.fn<Promise<FlowRun[]>, []>().mockResolvedValue([offlineRun]) };
      const staleQb = { ...qbMock, getMany: jest.fn<Promise<FlowRun[]>, []>().mockResolvedValue([]) };
      flowRunsRead.createQueryBuilder.mockReturnValueOnce(offlineQb).mockReturnValueOnce(staleQb);

      await svc.sweep();

      expect(flowRunsWrite.update).toHaveBeenCalledTimes(1);
      const [criteria, patch] = flowRunsWrite.update.mock.calls[0] as [Record<string, unknown>, Record<string, unknown>];
      expect(criteria).toEqual({ flowRunId: 'run-offline', organizationId: 'org-1' });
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
      svc.registerConnection('agent-1', 5, res as unknown as Response);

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
      // sweepStaleRunningRuns uses createQueryBuilder on the read repo
      qbMock.getMany.mockResolvedValueOnce([]).mockResolvedValueOnce([staleRun]).mockResolvedValueOnce([]);
      // Reset the default qbMock so it only returns staleRun for the stale sweep
      // by wiring getMany to return [] for sweepOfflineRuns and [staleRun] for sweepStaleRunningRuns
      let callCount = 0;
      qbMock.getMany.mockImplementation(() => {
        callCount++;
        // sweepOfflineRuns is the 1st qb call, sweepStaleRunningRuns is the 2nd
        return Promise.resolve(callCount === 2 ? [staleRun] : []);
      });

      await svc.sweep();

      // Should have updated the stale run to FAILED
      const updateCalls = flowRunsWrite.update.mock.calls as Array<[Record<string, unknown>, Record<string, unknown>]>;
      const staleUpdateCall = updateCalls.find(([criteria]) => criteria['flowRunId'] === 'run-stale');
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
    it('does not propagate when res.write throws (socket already closed)', () => {
      const res = makeRes();
      res.write.mockImplementation(() => {
        throw new Error('socket closed');
      });
      svc.registerConnection('agent-1', 5, res as unknown as Response);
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
      svc.registerConnection('agent-1', 1, res as unknown as Response); // max 1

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
      svc.registerConnection('agent-1', 1, res as unknown as Response);
      svc.dispatchToAgent('agent-1', 'run-a');

      flowRunsRead.findOne.mockResolvedValueOnce({ executionTargetAgentId: 'agent-1' });
      await svc.onRunTerminal({ flowRunId: 'run-a', organizationId: 'org-1' });

      expect(flowRunsRead.findOne).toHaveBeenCalledWith(expect.objectContaining({ where: { flowRunId: 'run-a', organizationId: 'org-1' } }));
    });

    it('does nothing for a non-agent run (executionTargetAgentId null)', async () => {
      const res = makeRes();
      svc.registerConnection('agent-1', 1, res as unknown as Response);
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
      svc.registerConnection('agent-1', 1, res as unknown as Response);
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
    it('connection B survives when connection A close handler fires after reconnect', () => {
      const resA = makeRes();
      const resB = makeRes();

      // Connection A registers first.
      svc.registerConnection('agent-x', 3, resA as unknown as Response);
      expect(svc.hasConnection('agent-x')).toBe(true);

      // Connection B reconnects — overwrites A in the map.
      svc.registerConnection('agent-x', 3, resB as unknown as Response);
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

    it('connection A is cleanly ended when B overwrites it (no leaked response)', () => {
      const resA = makeRes();
      const resB = makeRes();

      svc.registerConnection('agent-x', 3, resA as unknown as Response);
      // Registering B must end A's response to avoid a leaked open socket.
      svc.registerConnection('agent-x', 3, resB as unknown as Response);

      expect(resA.end).toHaveBeenCalledTimes(1);
    });

    it('unregisterConnection with the current connection reference removes the entry', () => {
      const res = makeRes();
      svc.registerConnection('agent-y', 2, res as unknown as Response);
      // Normal disconnect path: close handler fires with the correct reference.
      svc.unregisterConnection('agent-y', res as unknown as Response);
      expect(svc.hasConnection('agent-y')).toBe(false);
    });

    it('unregisterConnection without a reference removes the entry (backwards compat / revoke path)', () => {
      const res = makeRes();
      svc.registerConnection('agent-z', 2, res as unknown as Response);
      // revokeAgentConnection calls unregisterConnection without a res reference.
      svc.unregisterConnection('agent-z');
      expect(svc.hasConnection('agent-z')).toBe(false);
    });
  });
});
