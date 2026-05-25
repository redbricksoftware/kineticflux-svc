// svc/src/agents/services/agentDispatcher.service.spec.ts
import { Test } from '@nestjs/testing';
import { getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import { FlowRun, RunStatusENUM } from '@kineticflux/shared-dto';
import { AgentDispatcherService } from './agentDispatcher.service';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service';
import type { Response } from 'express';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const makeRes = (): jest.Mocked<Pick<Response, 'write' | 'end'>> => ({
  write: jest.fn(),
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
  let flowRunsRead: jest.Mocked<{ find: jest.Mock; createQueryBuilder: jest.Mock }>;
  let events: jest.Mocked<KFEventEmitterV2>;

  // QueryBuilder chain mock for sweepOfflineRuns
  let qbMock: {
    select: jest.Mock;
    where: jest.Mock;
    andWhere: jest.Mock;
    getMany: jest.Mock;
  };

  beforeEach(async () => {
    qbMock = {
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
      createQueryBuilder: jest.fn().mockReturnValue(qbMock),
    };

    events = { emit: jest.fn() } as unknown as jest.Mocked<KFEventEmitterV2>;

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
      const res = makeRes() as unknown as Response;
      svc.registerConnection('agent-1', 5, res);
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
      const res = makeRes() as unknown as Response;
      svc.registerConnection('agent-1', 5, res);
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
      const res = makeRes() as unknown as Response;
      svc.registerConnection('agent-1', 5, res);

      const result = svc.dispatchToAgent('agent-1', 'run-1');

      expect(result).toBe(true);
      expect(res.write).toHaveBeenCalledTimes(1);
      const written = (res.write as jest.Mock).mock.calls[0][0] as string;
      expect(written).toContain('event: run-assigned');
      expect(written).toContain('"flowRunId":"run-1"');
    });

    it('returns false when agent is not connected', () => {
      const result = svc.dispatchToAgent('agent-disconnected', 'run-1');
      expect(result).toBe(false);
    });

    it('respects slot limit — returns false when all slots are full', () => {
      const res = makeRes() as unknown as Response;
      svc.registerConnection('agent-1', 2, res); // max 2

      // Fill both slots
      svc.dispatchToAgent('agent-1', 'run-1');
      svc.dispatchToAgent('agent-1', 'run-2');

      // Third dispatch should fail
      const result = svc.dispatchToAgent('agent-1', 'run-3');
      expect(result).toBe(false);
      // SSE should only have been written twice
      expect((res.write as jest.Mock).mock.calls).toHaveLength(2);
    });

    it('increments inFlight on each successful dispatch', () => {
      const res = makeRes() as unknown as Response;
      svc.registerConnection('agent-1', 5, res);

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
      const res = makeRes() as unknown as Response;
      svc.registerConnection('agent-1', 1, res); // max 1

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
      const res = makeRes() as unknown as Response;
      svc.registerConnection('agent-1', 5, res);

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
      const res = makeRes() as unknown as Response;
      svc.registerConnection('agent-1', 5, res);

      svc.revokeAgentConnection('agent-1', 'agent revoked');

      const written = (res.write as jest.Mock).mock.calls[0][0] as string;
      expect(written).toContain('event: revoked');
      expect(written).toContain('"reason":"agent revoked"');
      expect(res.end).toHaveBeenCalledTimes(1);
    });

    it('removes agent from connection map', () => {
      const res = makeRes() as unknown as Response;
      svc.registerConnection('agent-1', 5, res);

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
      const res = makeRes() as unknown as Response;
      svc.registerConnection('agent-1', 5, res);

      svc.onAgentRevoked({ agentId: 'agent-1' });

      expect(svc.hasConnection('agent-1')).toBe(false);
      expect(res.end).toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // sweep — offline run marking
  // ---------------------------------------------------------------------------

  describe('sweepOfflineRuns', () => {
    it('marks timed-out offline runs as FAILED and emits run.completed', async () => {
      const offlineRun = makeFlowRun({
        flowRunId: 'run-offline',
        executionTargetAgentId: 'agent-offline',
        enqueuedAt: new Date(Date.now() - 600_000),
      });
      // No connections for agent-offline
      qbMock.getMany.mockResolvedValue([offlineRun]);

      await svc.sweep();

      expect(flowRunsWrite.update).toHaveBeenCalledWith(
        { flowRunId: 'run-offline', organizationId: 'org-1' },
        expect.objectContaining({
          status: RunStatusENUM.FAILED,
          finishedAt: expect.any(Date),
          error: { type: 'agent_offline', message: 'Agent was offline for too long' },
        }),
      );
      expect(events.emit).toHaveBeenCalledWith(
        'run.completed',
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
      const res = makeRes() as unknown as Response;
      svc.registerConnection('agent-1', 5, res);

      const pendingRun = makeFlowRun({ flowRunId: 'run-pending', retryAvailableAt: null });
      flowRunsRead.find.mockResolvedValue([pendingRun]);
      qbMock.getMany.mockResolvedValue([]); // no offline runs

      await svc.sweep();

      const written = (res.write as jest.Mock).mock.calls[0]?.[0] as string | undefined;
      expect(written).toContain('run-pending');
    });
  });
});
