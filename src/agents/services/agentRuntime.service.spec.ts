// svc/src/agents/services/agentRuntime.service.spec.ts
import { Test } from '@nestjs/testing';
import { ConflictException, GoneException, NotFoundException } from '@nestjs/common';
import { getRepositoryToken, getDataSourceToken } from '@nestjs/typeorm';
import { FlowRun, Flow, FlowVersion, RunStatusENUM, RunTerminalDto } from '@kineticflux/shared-dto';
import { AgentRuntimeService } from './agentRuntime.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { BudgetGate } from '../../budget/services/budgetGate.service.js';
import type { AgentContext } from './agentAuth.service.js';
import { AgentStatusENUM } from '@kineticflux/shared-dto';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const agentCtx: AgentContext = {
  agentId: 'agent-1',
  organizationId: 'org-1',
  status: AgentStatusENUM.ACTIVE,
  runsMaxConcurrent: 5,
};

const makeFlowRun = (overrides: Partial<FlowRun> = {}): FlowRun =>
  ({
    flowRunId: 'run-1',
    flowId: 'flow-1',
    organizationId: 'org-1',
    executionTargetAgentId: 'agent-1',
    actorUserId: 'user-1',
    status: RunStatusENUM.QUEUED,
    attempt: 1,
    maxRetries: 3,
    timeoutSeconds: 300,
    inputs: { key: 'val' },
    result: null,
    error: null,
    startedAt: null,
    finishedAt: null,
    heartbeatAt: null,
    workerId: null,
    retryAvailableAt: null,
    ...overrides,
  }) as FlowRun;

const makeFlow = (overrides: Partial<Flow> = {}): Flow =>
  ({
    flowId: 'flow-1',
    organizationId: 'org-1',
    name: 'My Flow',
    publishedVersionId: 'version-1',
    draftVersionId: null,
    ...overrides,
  }) as Flow;

const makeFlowVersion = (): FlowVersion =>
  ({
    flowVersionId: 'version-1',
    data: { nodes: [], edges: [] },
  }) as unknown as FlowVersion;

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

describe('AgentRuntimeService', () => {
  let svc: AgentRuntimeService;
  let flowRunsWrite: jest.Mocked<{ findOne: jest.Mock; update: jest.Mock<Promise<{ affected: number }>, [unknown, unknown]> }>;
  let flowRunsRead: jest.Mocked<{ findOne: jest.Mock<Promise<FlowRun | null>, [unknown]> }>;
  let flowsRead: jest.Mocked<{ findOne: jest.Mock<Promise<Flow | null>, [unknown]> }>;
  let dsManager: jest.Mocked<{ findOne: jest.Mock; createQueryBuilder: jest.Mock }>;
  let qbMock: {
    update: jest.Mock;
    set: jest.Mock;
    where: jest.Mock<unknown, [string, Record<string, unknown>]>;
    execute: jest.Mock;
  };
  // Plain jest.Mock so `expect(events.emit)` does not trip unbound-method.
  let events: { emit: jest.Mock };
  let gate: { verdict: jest.Mock };

  beforeEach(async () => {
    qbMock = {
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      where: jest.fn<unknown, [string, Record<string, unknown>]>().mockReturnThis(),
      execute: jest.fn().mockResolvedValue({ affected: 1 }),
    };

    flowRunsWrite = { findOne: jest.fn(), update: jest.fn<Promise<{ affected: number }>, [unknown, unknown]>().mockResolvedValue({ affected: 1 }) };
    flowRunsRead = { findOne: jest.fn<Promise<FlowRun | null>, [unknown]>() };
    flowsRead = { findOne: jest.fn<Promise<Flow | null>, [unknown]>() };
    dsManager = {
      findOne: jest.fn(),
      createQueryBuilder: jest.fn().mockReturnValue(qbMock),
    };
    events = { emit: jest.fn() };
    gate = { verdict: jest.fn() };

    const module = await Test.createTestingModule({
      providers: [
        AgentRuntimeService,
        { provide: getRepositoryToken(FlowRun), useValue: flowRunsWrite },
        { provide: getRepositoryToken(FlowRun, 'read'), useValue: flowRunsRead },
        { provide: getRepositoryToken(Flow, 'read'), useValue: flowsRead },
        {
          provide: getDataSourceToken(),
          useValue: { manager: dsManager },
        },
        { provide: KFEventEmitterV2, useValue: events },
        { provide: BudgetGate, useValue: gate },
      ],
    }).compile();

    svc = module.get(AgentRuntimeService);
  });

  // -------------------------------------------------------------------------
  // getSnapshot
  // -------------------------------------------------------------------------

  describe('getSnapshot', () => {
    it('returns a RunSnapshotDto when run belongs to agent org', async () => {
      flowRunsRead.findOne.mockResolvedValue(makeFlowRun());
      flowsRead.findOne.mockResolvedValue(makeFlow());
      dsManager.findOne.mockResolvedValue(makeFlowVersion());

      const result = await svc.getSnapshot('run-1', agentCtx);

      expect(result.flowRun.flowRunId).toBe('run-1');
      expect(result.flow.flowId).toBe('flow-1');
      expect(result.actorContext.organizationId).toBe('org-1');
      expect(result.resolvedSecrets).toEqual({});
    });

    it('queries read replica with agentId + orgId scope', async () => {
      flowRunsRead.findOne.mockResolvedValue(makeFlowRun());
      flowsRead.findOne.mockResolvedValue(makeFlow());
      dsManager.findOne.mockResolvedValue(makeFlowVersion());

      await svc.getSnapshot('run-1', agentCtx);

      expect(flowRunsRead.findOne).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            flowRunId: 'run-1',
            executionTargetAgentId: 'agent-1',
            organizationId: 'org-1',
          },
        }),
      );
    });

    it('throws NotFoundException when run not found', async () => {
      flowRunsRead.findOne.mockResolvedValue(null);

      await expect(svc.getSnapshot('run-1', agentCtx)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('throws NotFoundException when run belongs to different agent', async () => {
      // Read replica returns null because agentId filter excludes the row
      flowRunsRead.findOne.mockResolvedValue(null);

      const otherCtx: AgentContext = { ...agentCtx, agentId: 'agent-other' };
      await expect(svc.getSnapshot('run-1', otherCtx)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('handles missing version id gracefully (no version row)', async () => {
      flowRunsRead.findOne.mockResolvedValue(makeFlowRun());
      flowsRead.findOne.mockResolvedValue(makeFlow({ publishedVersionId: null, draftVersionId: null }));

      const result = await svc.getSnapshot('run-1', agentCtx);

      expect(result.flow.data).toBeNull();
      // ds.manager.findOne should not have been called for FlowVersion
      expect(dsManager.findOne).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // claimStart
  // -------------------------------------------------------------------------

  describe('claimStart', () => {
    it('succeeds when run is QUEUED and belongs to agent', async () => {
      qbMock.execute.mockResolvedValue({ affected: 1 });

      await expect(svc.claimStart('run-1', agentCtx)).resolves.toBeUndefined();

      expect(qbMock.set).toHaveBeenCalledWith(
        expect.objectContaining({
          status: RunStatusENUM.RUNNING,
          workerId: 'agent:agent-1',
        }),
      );
    });

    it('scopes the UPDATE by agentId and orgId', async () => {
      qbMock.execute.mockResolvedValue({ affected: 1 });

      await svc.claimStart('run-1', agentCtx);

      const whereCall = qbMock.where.mock.calls[0];
      expect(whereCall[1]).toMatchObject({
        flowRunId: 'run-1',
        queued: RunStatusENUM.QUEUED,
        agentId: 'agent-1',
        orgId: 'org-1',
      });
    });

    it('throws 409 ConflictException when affected rows === 0 (already claimed or not QUEUED)', async () => {
      qbMock.execute.mockResolvedValue({ affected: 0 });

      await expect(svc.claimStart('run-1', agentCtx)).rejects.toBeInstanceOf(ConflictException);
    });

    it('persists runnerVersion and runnerInstanceId when supplied', async () => {
      qbMock.execute.mockResolvedValue({ affected: 1 });

      await svc.claimStart('run-1', agentCtx, { runnerVersion: '1.4.2', runnerInstanceId: 'brave-amber-otter' });

      expect(qbMock.set).toHaveBeenCalledWith(
        expect.objectContaining({
          runnerVersion: '1.4.2',
          runnerInstanceId: 'brave-amber-otter',
        }),
      );
    });
  });

  // -------------------------------------------------------------------------
  // heartbeat
  // -------------------------------------------------------------------------

  describe('heartbeat', () => {
    it('succeeds on RUNNING run', async () => {
      flowRunsRead.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.RUNNING }));

      await expect(svc.heartbeat('run-1', agentCtx)).resolves.toBeUndefined();

      const [criteria, patch] = flowRunsWrite.update.mock.calls[0] as [unknown, { heartbeatAt?: unknown }];
      expect(criteria).toEqual({ flowRunId: 'run-1', organizationId: 'org-1' });
      expect(patch.heartbeatAt).toBeInstanceOf(Date);
    });

    it('queries the read replica for the run', async () => {
      flowRunsRead.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.RUNNING }));

      await svc.heartbeat('run-1', agentCtx);

      expect(flowRunsRead.findOne).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            flowRunId: 'run-1',
            executionTargetAgentId: 'agent-1',
            organizationId: 'org-1',
          },
        }),
      );
    });

    it('throws 410 GoneException on non-RUNNING run', async () => {
      flowRunsRead.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.SUCCEEDED }));

      await expect(svc.heartbeat('run-1', agentCtx)).rejects.toBeInstanceOf(GoneException);
    });

    it('throws NotFoundException when run not found', async () => {
      flowRunsRead.findOne.mockResolvedValue(null);

      await expect(svc.heartbeat('run-1', agentCtx)).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  // -------------------------------------------------------------------------
  // applyTerminal
  // -------------------------------------------------------------------------

  describe('applyTerminal', () => {
    const successDto: RunTerminalDto = { status: RunStatusENUM.SUCCEEDED, result: { out: 1 } };
    const failedDto: RunTerminalDto = { status: RunStatusENUM.FAILED, error: { type: 'Error', message: 'boom' } };
    const timedOutDto: RunTerminalDto = { status: RunStatusENUM.TIMED_OUT };

    it('writes terminal SUCCEEDED status and finishedAt', async () => {
      flowRunsRead.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.RUNNING }));

      await svc.applyTerminal('run-1', agentCtx, successDto);

      const [criteria, patch] = flowRunsWrite.update.mock.calls[0] as [unknown, { status?: unknown; finishedAt?: unknown; result?: unknown }];
      expect(criteria).toEqual({ flowRunId: 'run-1', organizationId: 'org-1' });
      expect(patch.status).toBe(RunStatusENUM.SUCCEEDED);
      expect(patch.finishedAt).toBeInstanceOf(Date);
      expect(patch.result).toEqual({ out: 1 });
    });

    it('emits run.completed on terminal write', async () => {
      flowRunsRead.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.RUNNING }));

      await svc.applyTerminal('run-1', agentCtx, successDto);

      expect(events.emit).toHaveBeenCalledWith(
        'run.completed',
        expect.objectContaining({
          flowRunId: 'run-1',
          organizationId: 'org-1',
          status: RunStatusENUM.SUCCEEDED,
        }),
      );
    });

    it('is idempotent — no-op when run already SUCCEEDED', async () => {
      flowRunsRead.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.SUCCEEDED }));

      await svc.applyTerminal('run-1', agentCtx, successDto);

      expect(flowRunsWrite.update).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('is idempotent — no-op when run already FAILED', async () => {
      flowRunsRead.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.FAILED }));

      await svc.applyTerminal('run-1', agentCtx, failedDto);

      expect(flowRunsWrite.update).not.toHaveBeenCalled();
    });

    it('schedules auto-retry when FAILED and attempt < maxRetries', async () => {
      flowRunsRead.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.RUNNING, attempt: 1, maxRetries: 3 }));

      await svc.applyTerminal('run-1', agentCtx, failedDto);

      const [criteria, patch] = flowRunsWrite.update.mock.calls[0] as [unknown, { status?: unknown; attempt?: unknown; retryAvailableAt?: unknown; workerId?: unknown }];
      expect(criteria).toEqual({ flowRunId: 'run-1', organizationId: 'org-1' });
      expect(patch.status).toBe(RunStatusENUM.QUEUED);
      expect(patch.attempt).toBe(2);
      expect(patch.retryAvailableAt).toBeInstanceOf(Date);
      expect(patch.workerId).toBeNull();
      // Must NOT emit a terminal event on a retry, but DOES emit run.retrying
      // so the dispatcher releases the agent's concurrency slot.
      expect(events.emit).not.toHaveBeenCalledWith('run.completed', expect.anything());
      expect(events.emit).not.toHaveBeenCalledWith('run.failed', expect.anything());
      expect(events.emit).toHaveBeenCalledWith('run.retrying', expect.objectContaining({ flowRunId: 'run-1', organizationId: 'org-1' }));
    });

    it('writes terminal FAILED when attempt === maxRetries (no more retries)', async () => {
      flowRunsRead.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.RUNNING, attempt: 3, maxRetries: 3 }));

      await svc.applyTerminal('run-1', agentCtx, failedDto);

      expect(flowRunsWrite.update).toHaveBeenCalledWith({ flowRunId: 'run-1', organizationId: 'org-1' }, expect.objectContaining({ status: RunStatusENUM.FAILED }));
      expect(events.emit).toHaveBeenCalledWith(
        'run.failed',
        expect.objectContaining({
          status: RunStatusENUM.FAILED,
        }),
      );
    });

    it('schedules retry for TIMED_OUT when attempt < maxRetries', async () => {
      flowRunsRead.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.RUNNING, attempt: 1, maxRetries: 2 }));

      await svc.applyTerminal('run-1', agentCtx, timedOutDto);

      expect(flowRunsWrite.update).toHaveBeenCalledWith(
        { flowRunId: 'run-1', organizationId: 'org-1' },
        expect.objectContaining({
          status: RunStatusENUM.QUEUED,
          attempt: 2,
        }),
      );
    });

    it('emits run.timedOut on a terminal TIMED_OUT when retries exhausted (H13)', async () => {
      flowRunsRead.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.RUNNING, attempt: 2, maxRetries: 2 }));

      await svc.applyTerminal('run-1', agentCtx, timedOutDto);

      expect(flowRunsWrite.update).toHaveBeenCalledWith({ flowRunId: 'run-1', organizationId: 'org-1' }, expect.objectContaining({ status: RunStatusENUM.TIMED_OUT }));
      expect(events.emit).toHaveBeenCalledWith('run.timedOut', expect.objectContaining({ status: RunStatusENUM.TIMED_OUT }));
    });

    it('throws NotFoundException when run not found', async () => {
      flowRunsRead.findOne.mockResolvedValue(null);

      await expect(svc.applyTerminal('run-1', agentCtx, successDto)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('includes org_id scope in all reads', async () => {
      flowRunsRead.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.RUNNING }));

      await svc.applyTerminal('run-1', agentCtx, successDto);

      const opts = flowRunsRead.findOne.mock.calls[0][0] as { where?: { organizationId?: unknown } };
      expect(opts.where?.organizationId).toBe('org-1');
    });
  });

  // -------------------------------------------------------------------------
  // budgetCheck
  // -------------------------------------------------------------------------

  describe('budgetCheck', () => {
    it('budgetCheck returns the gate verdict for the run org', async () => {
      flowRunsRead.findOne.mockResolvedValue(makeFlowRun());
      gate.verdict.mockResolvedValueOnce({ configured: true, canProceed: false, warningTriggered: false, blockedBy: 'YEAR', currency: 'USD', estimatedCostCents: '0', remaining: {} });
      const v = await svc.budgetCheck('run-1', agentCtx);
      expect(v.canProceed).toBe(false);
    });

    it('budgetCheck returns synthetic allow when verdict is null', async () => {
      flowRunsRead.findOne.mockResolvedValue(makeFlowRun());
      gate.verdict.mockResolvedValueOnce(null);
      const v = await svc.budgetCheck('run-1', agentCtx);
      expect(v.canProceed).toBe(true);
    });

    it('scopes the budget check to the run org (not a caller-supplied value)', async () => {
      flowRunsRead.findOne.mockResolvedValue(makeFlowRun({ organizationId: 'org-1' }));
      gate.verdict.mockResolvedValueOnce(null);
      await svc.budgetCheck('run-1', agentCtx);
      expect(gate.verdict).toHaveBeenCalledWith('org-1');
    });

    it('throws NotFoundException when run not found or not bound to agent', async () => {
      flowRunsRead.findOne.mockResolvedValue(null);
      await expect(svc.budgetCheck('run-1', agentCtx)).rejects.toBeInstanceOf(NotFoundException);
    });
  });
});
