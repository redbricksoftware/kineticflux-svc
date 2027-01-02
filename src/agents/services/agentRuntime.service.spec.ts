// svc/src/agents/services/agentRuntime.service.spec.ts
import { Test } from '@nestjs/testing';
import { ConflictException, ForbiddenException, GoneException, Logger, NotFoundException, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import { getRepositoryToken, getDataSourceToken } from '@nestjs/typeorm';
import { prepareRun } from '../../runs/services/preparedRun.js';
import { FlowRun, Flow, FlowRunKindENUM, FlowVersion, RunStatusENUM, RunTerminalDto } from '@kineticflux/shared-dto';
import { BillingModeENUM } from '@redbricksoftware/token-svc-sdk/types';
import { CreditCapWindowENUM } from '@redbricksoftware/token-svc-sdk/types';
import { TokenBudgetBlockerENUM } from '@redbricksoftware/token-svc-sdk/types';
import type { CreditVerdictDTO } from '@redbricksoftware/token-svc-sdk/types';
import { FLOW_NOT_DELETED } from '../../runs/services/runsOfDeletedFlows.js';
import { AgentRuntimeService, AGENT_STREAM_REDIS_CLIENT, AGENT_ASSIGNED_RUNS_LIMIT } from './agentRuntime.service.js';
import { SHARED_REDIS_CLIENT } from '../../shared/shared.constants.js';
import { requestRunCancel, runCancelRequestKey } from '../../shared/runCancelRequest.js';
import { getImpersonationContext, withImpersonationContext } from '../../platform/helpers/impersonationContext.als.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { PayloadOffloadService } from '../../payloadOffload/services/payloadOffload.service.js';
import { BudgetGate } from '../../budget/services/budgetGate.service.js';
import { RunArtifactService } from '../../artifacts/services/run-artifact.service.js';
import { ConnectorInstanceInternalService } from '../../connectors/internal/connectorInstanceInternal.service.js';
import { PlatformSettingsService } from '../../platform-settings/services/platform-settings.service.js';
import type { AgentContext } from './agentAuth.service.js';
import { AgentStatusENUM } from '@kineticflux/shared-dto';
import { SCHEMA_VALIDATE_TIMEOUT_MS_DEFAULT, SCHEMA_VALIDATE_TIMEOUT_MS_SETTING_KEY } from '@kineticflux/shared-dto';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const agentCtx: AgentContext = {
  agentId: 'agent-1',
  organizationId: 'org-1',
  status: AgentStatusENUM.ACTIVE,
  runsMaxConcurrent: 5,
};

/** A healthy, configured, in-budget credit verdict — the base every case varies. */
const creditVerdict = (over: Partial<CreditVerdictDTO> = {}): CreditVerdictDTO => ({
  configured: true,
  canProceed: true,
  blockedBy: null,
  boundWindow: null,
  billingMode: BillingModeENUM.PREPAID,
  allotmentCredits: '1000',
  grantedCredits: '1000',
  spentCredits: '250',
  remainingCredits: '750',
  overageCapCredits: null,
  effectiveLimitCredits: '1000',
  ...over,
});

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
    autoRetry: true,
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
  let flowRunsWrite: jest.Mocked<{ manager: object; findOne: jest.Mock; update: jest.Mock<Promise<{ affected: number }>, [unknown, unknown]>; createQueryBuilder: jest.Mock }>;
  let flowRunsRead: jest.Mocked<{ manager: object; findOne: jest.Mock<Promise<FlowRun | null>, [unknown]>; find: jest.Mock<Promise<FlowRun[]>, [unknown]> }>;
  const dsQuery = jest.fn();
  let flowsRead: jest.Mocked<{ findOne: jest.Mock<Promise<Flow | null>, [unknown]> }>;
  let dsManager: jest.Mocked<{ findOne: jest.Mock; createQueryBuilder: jest.Mock; existsBy: jest.Mock }>;
  let qbMock: {
    update: jest.Mock;
    set: jest.Mock;
    where: jest.Mock<unknown, [string, Record<string, unknown>]>;
    andWhere: jest.Mock;
    execute: jest.Mock;
  };
  // Plain jest.Mock so `expect(events.emit)` does not trip unbound-method.
  let events: { emit: jest.Mock };
  // `verdict` (cents) is still mocked so the budget-check tests can assert it is
  // NOT consulted — the mid-run gate is credit-sourced as of FLUX-UX-1 C2.
  let gate: { verdict: jest.Mock; creditVerdict: jest.Mock };
  let artifactService: { createBatch: jest.Mock };
  let connectorCredentials: { resolveCredentialsEnvelopeForRun: jest.Mock };
  let streamRedis: { xadd: jest.Mock };
  let sharedRedis: { get: jest.Mock };
  const cancelledDto = { status: RunStatusENUM.CANCELLED } as RunTerminalDto;
  let platformSettings: { getInt: jest.Mock };

  beforeEach(async () => {
    qbMock = {
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      where: jest.fn<unknown, [string, Record<string, unknown>]>().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      execute: jest.fn().mockResolvedValue({ affected: 1 }),
    };

    flowRunsWrite = {
      manager: { connection: 'primary' },
      findOne: jest.fn(),
      update: jest.fn<Promise<{ affected: number }>, [unknown, unknown]>().mockResolvedValue({ affected: 1 }),
      // The heartbeat CAS (F4) runs through the write repo's own query builder.
      createQueryBuilder: jest.fn().mockReturnValue(qbMock),
    };
    flowRunsRead = {
      manager: { connection: 'replica' },
      findOne: jest.fn<Promise<FlowRun | null>, [unknown]>(),
      find: jest.fn<Promise<FlowRun[]>, [unknown]>().mockResolvedValue([]),
    };
    flowsRead = { findOne: jest.fn<Promise<Flow | null>, [unknown]>() };
    dsManager = {
      findOne: jest.fn(),
      existsBy: jest.fn().mockResolvedValue(false), // the organization is not suspended
      createQueryBuilder: jest.fn().mockReturnValue(qbMock),
    };
    events = { emit: jest.fn() };
    gate = { verdict: jest.fn(), creditVerdict: jest.fn() };
    artifactService = { createBatch: jest.fn() };
    connectorCredentials = { resolveCredentialsEnvelopeForRun: jest.fn() };
    streamRedis = { xadd: jest.fn().mockResolvedValue('1234-0') };
    sharedRedis = { get: jest.fn().mockResolvedValue(null) };
    platformSettings = { getInt: jest.fn().mockResolvedValue(SCHEMA_VALIDATE_TIMEOUT_MS_DEFAULT) };

    const module = await Test.createTestingModule({
      providers: [
        AgentRuntimeService,
        { provide: getRepositoryToken(FlowRun), useValue: flowRunsWrite },
        { provide: getRepositoryToken(FlowRun, 'read'), useValue: flowRunsRead },
        { provide: getRepositoryToken(Flow, 'read'), useValue: flowsRead },
        {
          provide: getDataSourceToken(),
          useValue: { manager: dsManager, query: dsQuery },
        },
        { provide: KFEventEmitterV2, useValue: events },
        { provide: BudgetGate, useValue: gate },
        { provide: RunArtifactService, useValue: artifactService },
        { provide: ConnectorInstanceInternalService, useValue: connectorCredentials },
        { provide: AGENT_STREAM_REDIS_CLIENT, useValue: streamRedis },
        { provide: SHARED_REDIS_CLIENT, useValue: sharedRedis },
        { provide: PlatformSettingsService, useValue: platformSettings },
        PayloadOffloadService,
      ],
    }).compile();

    svc = module.get(AgentRuntimeService);
  });

  // -------------------------------------------------------------------------
  // listAssignedRuns — reconnect reconciliation (RW-RECON)
  // -------------------------------------------------------------------------

  describe('listAssignedRuns', () => {
    /** The single `find` criteria object the service built. */
    const findCriteria = (): {
      where: Array<Record<string, unknown>>;
      select: Record<string, unknown>;
      order: Record<string, unknown>;
      take: number;
    } => {
      expect(flowRunsRead.find).toHaveBeenCalledTimes(1);
      return flowRunsRead.find.mock.calls[0][0] as ReturnType<typeof findCriteria>;
    };

    it('returns the assigned runs in the list envelope', async () => {
      flowRunsRead.find.mockResolvedValue([{ flowRunId: 'run-1' } as FlowRun, { flowRunId: 'run-2' } as FlowRun]);

      const result = await svc.listAssignedRuns(agentCtx);

      expect(result).toEqual({ items: [{ flowRunId: 'run-1' }, { flowRunId: 'run-2' }] });
    });

    it('returns an empty envelope — never a bare array — when nothing is assigned', async () => {
      flowRunsRead.find.mockResolvedValue([]);

      await expect(svc.listAssignedRuns(agentCtx)).resolves.toEqual({ items: [] });
    });

    it('scopes every where-arm to the bearer org AND this agent', async () => {
      await svc.listAssignedRuns(agentCtx);

      const { where } = findCriteria();
      // Both arms, not just the first: an unscoped OR-arm leaks the whole
      // platform's backlog to one agent, and TypeORM ORs the array.
      expect(where.length).toBeGreaterThan(0);
      for (const arm of where) {
        expect(arm.organizationId).toBe('org-1');
        expect(arm.executionTargetAgentId).toBe('agent-1');
      }
    });

    it('never widens to another org or another agent', async () => {
      const otherAgent: AgentContext = { ...agentCtx, agentId: 'agent-2', organizationId: 'org-2' };

      await svc.listAssignedRuns(otherAgent);

      // NEGATIVE CONTROL for the scoping case above: proves the predicate is
      // read from the CONTEXT rather than hardcoded to the fixture's values.
      for (const arm of findCriteria().where) {
        expect(arm.organizationId).toBe('org-2');
        expect(arm.executionTargetAgentId).toBe('agent-2');
      }
    });

    it('lists only QUEUED (unacknowledged) runs', async () => {
      await svc.listAssignedRuns(agentCtx);

      for (const arm of findCriteria().where) {
        expect(arm.status).toBe(RunStatusENUM.QUEUED);
      }
    });

    it('covers both the never-retried and the retry-due arms', async () => {
      await svc.listAssignedRuns(agentCtx);

      const { where } = findCriteria();
      // A NULL `retryAvailableAt` fails every SQL comparison operator, so a
      // single `LessThanOrEqual` arm would return ONLY runs that had already
      // failed once — i.e. silently drop every first-attempt run, which is most
      // of them. Two arms is the fix; this pins it. Each arm is there twice: for
      // an active organization, and for a retry in a suspended one (svc-073-03).
      expect(where).toHaveLength(4);
      const nullArm = where.find((arm) => (arm.retryAvailableAt as { type?: string })?.type === 'isNull');
      const dueArm = where.find((arm) => (arm.retryAvailableAt as { type?: string })?.type === 'lessThanOrEqual');
      expect(nullArm).toBeDefined();
      expect(dueArm).toBeDefined();
      expect((dueArm?.retryAvailableAt as { value?: unknown })?.value).toBeInstanceOf(Date);
    });

    it('selects only flowRunId and what it sorts by, oldest-first, bounded by the batch cap', async () => {
      await svc.listAssignedRuns(agentCtx);

      const criteria = findCriteria();
      expect(criteria.select).toEqual({ flowRunId: true, enqueuedAt: true });
      expect(criteria.order).toEqual({ enqueuedAt: 'ASC' });
      expect(criteria.take).toBe(AGENT_ASSIGNED_RUNS_LIMIT);
    });

    it('is read-only — no status write, no event emitted', async () => {
      flowRunsRead.find.mockResolvedValue([{ flowRunId: 'run-1' } as FlowRun]);

      await svc.listAssignedRuns(agentCtx);

      expect(flowRunsWrite.update).not.toHaveBeenCalled();
      expect(flowRunsWrite.createQueryBuilder).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('is idempotent across repeated reconnects', async () => {
      flowRunsRead.find.mockResolvedValue([{ flowRunId: 'run-1' } as FlowRun]);

      const first = await svc.listAssignedRuns(agentCtx);
      const second = await svc.listAssignedRuns(agentCtx);

      expect(second).toEqual(first);
    });
  });

  // -------------------------------------------------------------------------
  // getSnapshot
  // -------------------------------------------------------------------------

  describe('getSnapshot', () => {
    it('returns a RunSnapshotDto when run belongs to agent org', async () => {
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun());
      flowsRead.findOne.mockResolvedValue(makeFlow());
      dsManager.findOne.mockResolvedValue(makeFlowVersion());

      const result = await svc.getSnapshot('run-1', agentCtx);

      expect(result.flowRun.flowRunId).toBe('run-1');
      expect(result.flow.flowId).toBe('flow-1');
      expect(result.actorContext.organizationId).toBe('org-1');
      expect(result.resolvedSecrets).toEqual({});
    });

    it('gives the agent the inputs themselves when they were put in the bucket (svc-079-01)', async () => {
      const run = makeFlowRun({ enqueueNonce: 'nonce-2', offloadedInputsKey: 'payloads/org-1/nonce-1/inputs.json.gz', inputs: { $ref: 's3://b/payloads/org-1/nonce-1/inputs.json.gz', sizeBytes: 300_000 } });
      flowRunsWrite.findOne.mockResolvedValue(run);
      flowsRead.findOne.mockResolvedValue(makeFlow());
      dsManager.findOne.mockResolvedValue(makeFlowVersion());
      const resolve = jest.spyOn(PayloadOffloadService.prototype, 'resolve').mockResolvedValue({ large: 'inputs' });

      expect((await svc.getSnapshot('run-1', agentCtx)).flowRun.inputs).toEqual({ large: 'inputs' });
      expect(resolve).toHaveBeenCalledWith('org-1', { $ref: expect.stringMatching(/\/payloads\/org-1\/nonce-1\/inputs\.json\.gz$/) as unknown, sizeBytes: 0 });
      expect(flowRunsWrite.findOne).toHaveBeenCalledWith(expect.objectContaining({ select: expect.objectContaining({ enqueueNonce: true, offloadedInputsKey: true }) as unknown }));
      resolve.mockRestore();
    });

    it('reads the run from the primary, because the replica may still show an earlier attempt, with agentId + orgId scope', async () => {
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun());
      flowsRead.findOne.mockResolvedValue(makeFlow());
      dsManager.findOne.mockResolvedValue(makeFlowVersion());

      await svc.getSnapshot('run-1', agentCtx);

      expect(flowRunsWrite.findOne).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            flowRunId: 'run-1',
            executionTargetAgentId: 'agent-1',
            organizationId: 'org-1',
          },
        }),
      );
    });

    it('finds a flow that the replica does not have yet (svc-003-06)', async () => {
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun());
      flowsRead.findOne.mockResolvedValue(null);
      dsManager.findOne.mockImplementation((entity: unknown) => Promise.resolve(entity === Flow ? makeFlow() : makeFlowVersion()));
      expect((await svc.getSnapshot('run-1', agentCtx)).flow.flowId).toBe('flow-1');
      expect(dsManager.findOne).toHaveBeenCalledWith(Flow, { where: { flowId: 'flow-1', organizationId: 'org-1' } });
    });

    it('throws NotFoundException when run not found', async () => {
      flowRunsWrite.findOne.mockResolvedValue(null);

      await expect(svc.getSnapshot('run-1', agentCtx)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('throws NotFoundException when run belongs to different agent', async () => {
      // null because the agentId filter excludes the row
      flowRunsWrite.findOne.mockResolvedValue(null);

      const otherCtx: AgentContext = { ...agentCtx, agentId: 'agent-other' };
      await expect(svc.getSnapshot('run-1', otherCtx)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('handles missing version id gracefully (no version row)', async () => {
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun());
      flowsRead.findOne.mockResolvedValue(makeFlow({ publishedVersionId: null, draftVersionId: null }));

      const result = await svc.getSnapshot('run-1', agentCtx);

      expect(result.flow.data).toBeNull();
      // ds.manager.findOne should not have been called for FlowVersion
      expect(dsManager.findOne).not.toHaveBeenCalled();
    });

    it('SVC-BUG-003: resolves the graph from the run-pinned flowSnapshot, never the flow live version', async () => {
      // Cast: test fixtures deliberately use minimal node shapes, not the full
      // FlowNode contract (position/data) — irrelevant to the resolution-priority
      // behavior under test.
      const pinnedSnapshot = { nodes: [{ id: 'pinned-node' }], edges: [] } as unknown as FlowRun['flowSnapshot'];
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ flowSnapshot: pinnedSnapshot, flowVersionId: 'ignored-version' }));
      // A different flow live version — if this were consulted the wrong
      // graph would leak into the agent's dispatch.
      flowsRead.findOne.mockResolvedValue(makeFlow({ publishedVersionId: 'live-version-not-pinned' }));

      const result = await svc.getSnapshot('run-1', agentCtx);

      expect(result.flow.data).toEqual(pinnedSnapshot);
      expect(dsManager.findOne).not.toHaveBeenCalled();
    });

    it('SVC-BUG-003: falls back to the FK-pinned flowVersionId when flowSnapshot is empty', async () => {
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ flowSnapshot: {} as never, flowVersionId: 'pinned-version' }));
      flowsRead.findOne.mockResolvedValue(makeFlow({ publishedVersionId: 'live-version-not-pinned' }));
      dsManager.findOne.mockResolvedValue({ flowVersionId: 'pinned-version', data: { nodes: [{ id: 'pinned' }] } });

      const result = await svc.getSnapshot('run-1', agentCtx);

      expect(result.flow.data).toEqual({ nodes: [{ id: 'pinned' }] });
      expect(dsManager.findOne).toHaveBeenCalledWith(FlowVersion, expect.objectContaining({ where: { flowVersionId: 'pinned-version' } }));
    });

    it('hands over a step that was saved in an older version as a worker would get it, and leaves the stored graph', async () => {
      // A deal of Pipedrive had its amount as a text up to version 3.
      const stored = {
        nodes: [{ id: 'deal', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'pipedrive.pipedrive_create_deal', componentVersion: 3, title: 'x', value: '1000', currency: 'EUR' } }],
        edges: [],
      } as unknown as FlowRun['flowSnapshot'];
      const before = structuredClone(stored);
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ flowSnapshot: stored }));
      flowsRead.findOne.mockResolvedValue(makeFlow());

      const sent = (await svc.getSnapshot('run-1', agentCtx)).flow.data;

      expect(sent).toEqual(prepareRun(before, null).preparedGraph!.graph);
      expect(sent).not.toEqual(before);
      expect(stored).toEqual(before);
    });

    describe('partial runs (svc-003-02, runner-003-01)', () => {
      // a → target → downstream, plus an unrelated branch.
      const graph = {
        nodes: ['a', 'target', 'downstream', 'other'].map((id) => ({ id })),
        edges: [
          { id: 'e1', source: 'a', target: 'target' },
          { id: 'e2', source: 'target', target: 'downstream' },
          { id: 'e3', source: 'a', target: 'other' },
        ],
      } as unknown as FlowRun['flowSnapshot'];

      beforeEach(() => flowsRead.findOne.mockResolvedValue(makeFlow()));

      it('hands the agent only the target and what leads to it, with the outputs to reuse', async () => {
        flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ flowSnapshot: graph, kind: FlowRunKindENUM.PARTIAL, targetVertexId: 'target', seedOutputs: { a: { out: 1 } }, parentFlowRunId: 'run-0' }));

        const result = await svc.getSnapshot('run-1', agentCtx);

        expect(result.flow.data).toEqual({ nodes: [{ id: 'a' }, { id: 'target' }], edges: [{ id: 'e1', source: 'a', target: 'target' }] });
        expect(result.flowRun).toMatchObject({ seedOutputs: { a: { out: 1 } }, parentFlowRunId: 'run-0' });
        // seedOutputs is select:false, so an unlisted column reads as undefined.
        expect(flowRunsWrite.findOne).toHaveBeenCalledWith(expect.objectContaining({ select: expect.objectContaining({ targetVertexId: true, seedOutputs: true, parentFlowRunId: true }) as unknown }));
      });

      it('refuses a target that is not in the graph instead of sending an empty run', async () => {
        flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ flowSnapshot: graph, kind: FlowRunKindENUM.PARTIAL, targetVertexId: 'missing' }));
        await expect(svc.getSnapshot('run-1', agentCtx)).rejects.toBeInstanceOf(UnprocessableEntityException);
      });

      it('leaves a full run whole and sends no seed keys', async () => {
        flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ flowSnapshot: graph, kind: FlowRunKindENUM.FULL, targetVertexId: null, seedOutputs: null }));
        const result = await svc.getSnapshot('run-1', agentCtx);
        expect(result.flow.data).toEqual(graph);
        expect(result.flowRun).not.toHaveProperty('seedOutputs');
      });
    });

    it('populates limits.schemaValidateTimeoutMs from the platform setting', async () => {
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun());
      flowsRead.findOne.mockResolvedValue(makeFlow());
      dsManager.findOne.mockResolvedValue(makeFlowVersion());
      platformSettings.getInt.mockResolvedValue(250);

      const result = await svc.getSnapshot('run-1', agentCtx);

      expect(platformSettings.getInt).toHaveBeenCalledWith(SCHEMA_VALIDATE_TIMEOUT_MS_SETTING_KEY, SCHEMA_VALIDATE_TIMEOUT_MS_DEFAULT);
      expect(result.limits).toEqual({ schemaValidateTimeoutMs: 250 });
    });

    it('clamps an out-of-range stored value at read time', async () => {
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun());
      flowsRead.findOne.mockResolvedValue(makeFlow());
      dsManager.findOne.mockResolvedValue(makeFlowVersion());

      platformSettings.getInt.mockResolvedValue(999_999);
      await expect(svc.getSnapshot('run-1', agentCtx)).resolves.toMatchObject({
        limits: { schemaValidateTimeoutMs: 5000 },
      });

      platformSettings.getInt.mockResolvedValue(1);
      await expect(svc.getSnapshot('run-1', agentCtx)).resolves.toMatchObject({
        limits: { schemaValidateTimeoutMs: 10 },
      });
    });

    it('warns and omits limits (without throwing) when the settings read fails', async () => {
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun());
      flowsRead.findOne.mockResolvedValue(makeFlow());
      dsManager.findOne.mockResolvedValue(makeFlowVersion());
      platformSettings.getInt.mockRejectedValue(new Error('replica down'));
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});

      const result = await svc.getSnapshot('run-1', agentCtx);

      expect(result.limits).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('replica down'));
      // The rest of the snapshot must be fully assembled — a settings blip is
      // never allowed to degrade the run payload itself.
      expect(result.flowRun.flowRunId).toBe('run-1');
      expect(result.flow.flowId).toBe('flow-1');
      expect(result.resolvedSecrets).toEqual({});

      warnSpy.mockRestore();
    });

    it('tells the agent the limit of attempts, not what an old run has stored (svc-1002-02)', async () => {
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ maxRetries: 1_000_000 }));
      flowsRead.findOne.mockResolvedValue(makeFlow());
      dsManager.findOne.mockResolvedValue(makeFlowVersion());
      expect((await svc.getSnapshot('run-1', agentCtx)).flowRun.maxRetries).toBe(10);
    });

    it('leaves every other snapshot field unchanged', async () => {
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun());
      flowsRead.findOne.mockResolvedValue(makeFlow());
      dsManager.findOne.mockResolvedValue(makeFlowVersion());
      platformSettings.getInt.mockResolvedValue(250);

      const result = await svc.getSnapshot('run-1', agentCtx);

      expect(result.flowRun.timeoutSeconds).toBe(300);
      expect(result.flowRun.attempt).toBe(1);
      expect(result.flowRun.maxRetries).toBe(3);
      expect(result.actorContext.userId).toBe('user-1');
      expect(result.flow.name).toBe('My Flow');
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

    it('does not take a run whose flow is deleted (svc-924-01)', async () => {
      qbMock.execute.mockResolvedValue({ affected: 1 });
      await svc.claimStart('run-1', agentCtx);
      expect(qbMock.andWhere).toHaveBeenCalledWith(FLOW_NOT_DELETED);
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

  // svc-004-06: alerts show the name of the flow and the reason.
  describe('a claimed run that ends before its first step', () => {
    const ctx = { agentId: 'agent-1', organizationId: 'org-1' } as AgentContext;
    const error = { type: 'secret_unavailable', message: 'no secrets' };

    it.each([
      ['failClaimedRun', () => svc.failClaimedRun('run-1', ctx, error), 'run.failed', error],
      ['cancelClaimedRun', () => svc.cancelClaimedRun('run-1', ctx, 1), 'run.cancelled', null],
    ] as const)('%s tells the name of the flow and the error', async (_name, end, event, told) => {
      flowRunsWrite.findOne.mockResolvedValue({ ...makeFlowRun(), flow: { flowId: 'flow-1', name: 'My Flow' } });
      await end();
      expect(events.emit).toHaveBeenCalledTimes(1);
      expect(events.emit).toHaveBeenCalledWith(event, expect.objectContaining({ flowRunId: 'run-1', flowName: 'My Flow', errorType: told?.type ?? null, errorMessage: told?.message ?? null }));
      // Another server may have the stream of the agent, and its slot.
      expect(dsQuery).toHaveBeenLastCalledWith('SELECT pg_notify($1, $2)', ['agent_changes', JSON.stringify({ kind: 'run_ended', agentId: 'agent-1', flowRunId: 'run-1' })]);
    });
  });

  describe('heartbeat', () => {
    it('bumps heartbeatAt via a writer compare-and-swap on status=RUNNING (affected>0 → success)', async () => {
      qbMock.execute.mockResolvedValue({ affected: 1 });

      await expect(svc.heartbeat('run-1', agentCtx)).resolves.toEqual({ cancelRequested: false });

      // F4: writer CAS (repo query builder), NOT a plain repo .update() and NOT
      // a prior replica read. The heartbeatAt value is the DB clock (() => now()),
      // matching claimStart.
      expect(flowRunsWrite.update).not.toHaveBeenCalled();
      const setPatch = (qbMock.set.mock.calls as unknown[][])[0][0] as { heartbeatAt?: unknown };
      expect(typeof setPatch.heartbeatAt).toBe('function');
      const [whereSql, params] = qbMock.where.mock.calls[0] as [string, { flowRunId: string; orgId: string; agentId: string; running: string }];
      expect(whereSql).toContain('status = :running');
      expect(whereSql).toContain('"executionTargetAgentId" = :agentId');
      expect(params).toMatchObject({ flowRunId: 'run-1', orgId: 'org-1', agentId: 'agent-1', running: RunStatusENUM.RUNNING });
    });

    it('F4: does NOT consult the read replica for the liveness gate (so replica lag cannot 410 a genuinely-RUNNING run)', async () => {
      qbMock.execute.mockResolvedValue({ affected: 1 });

      await svc.heartbeat('run-1', agentCtx);

      // The whole point of F4: the decision is the writer CAS affected-count, so
      // the lagging read replica is never read for the gate. If it were, a run
      // the replica hadn't caught up to the claim on would 410.
      expect(flowRunsRead.findOne).not.toHaveBeenCalled();
    });

    it('F4: throws 410 GoneException (no heartbeat bump) when the CAS affects 0 rows and the run is terminal on the writer', async () => {
      // The run went terminal on the PRIMARY; the CAS on status=RUNNING matches
      // nothing (affected 0), so heartbeatAt is never bumped. The disambiguating
      // read finds the terminal row → 410.
      qbMock.execute.mockResolvedValue({ affected: 0 });
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.SUCCEEDED }));

      await expect(svc.heartbeat('run-1', agentCtx)).rejects.toBeInstanceOf(GoneException);
    });

    it('F4: the disambiguating read is on the WRITER (never the lagging replica) and scoped to org + this agent', async () => {
      qbMock.execute.mockResolvedValue({ affected: 0 });
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.TIMED_OUT }));

      await expect(svc.heartbeat('run-1', agentCtx)).rejects.toBeInstanceOf(GoneException);

      expect(flowRunsWrite.findOne).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            flowRunId: 'run-1',
            executionTargetAgentId: 'agent-1',
            organizationId: 'org-1',
          },
        }),
      );
      expect(flowRunsRead.findOne).not.toHaveBeenCalled();
    });

    it('throws NotFoundException when the CAS affects 0 rows and no owned run exists', async () => {
      qbMock.execute.mockResolvedValue({ affected: 0 });
      flowRunsWrite.findOne.mockResolvedValue(null);

      await expect(svc.heartbeat('run-1', agentCtx)).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  // -------------------------------------------------------------------------
  // applyTerminal
  // -------------------------------------------------------------------------

  describe('applyTerminal', () => {
    const successDto: RunTerminalDto = { status: RunStatusENUM.SUCCEEDED, result: { out: 1 } };
    const failedDto: RunTerminalDto = { status: RunStatusENUM.FAILED, error: { type: 'Error', message: 'boom' }, retryable: true };
    const timedOutDto: RunTerminalDto = { status: RunStatusENUM.TIMED_OUT, retryable: true };

    it('tells all servers that the agent has room again, if this report ended the attempt (svc-002-05)', async () => {
      dsQuery.mockReset().mockRejectedValueOnce(new Error('connection lost'));
      const room = ['SELECT pg_notify($1, $2)', ['agent_changes', JSON.stringify({ kind: 'run_ended', agentId: agentCtx.agentId, flowRunId: 'run-1' })]];
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.RUNNING, autoRetry: true }));
      await svc.applyTerminal('run-1', agentCtx, successDto); // what is not told is no failure of the report
      await svc.applyTerminal('run-1', agentCtx, failedDto); // another attempt
      expect(dsQuery.mock.calls).toEqual([room, room]);
      qbMock.execute.mockResolvedValue({ affected: 0 });
      await svc.applyTerminal('run-1', agentCtx, successDto);
      expect(dsQuery).toHaveBeenCalledTimes(2);
    });

    it('writes terminal SUCCEEDED status and finishedAt via a compare-and-swap UPDATE', async () => {
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.RUNNING }));

      await svc.applyTerminal('run-1', agentCtx, successDto);

      // SVC-BUG-001: the terminal write goes through ds.manager.createQueryBuilder
      // (a conditional UPDATE), not the plain repository .update() — so a stale
      // replica read can never blind-clobber a status the PRIMARY already moved
      // to terminal (e.g. a server-initiated CANCELLED).
      expect(flowRunsWrite.update).not.toHaveBeenCalled();
      const setCalls = qbMock.set.mock.calls as unknown[][];
      const patch = setCalls[0][0] as { status?: unknown; finishedAt?: unknown; result?: unknown };
      expect(patch.status).toBe(RunStatusENUM.SUCCEEDED);
      expect(patch.finishedAt).toBeInstanceOf(Date);
      expect(patch.result).toEqual({ out: 1 });

      const [whereSql, params] = qbMock.where.mock.calls[0] as [string, { flowRunId: string; orgId: string; running: string; expectedWorkerId: string }];
      // Stricter than `status NOT IN (terminal)`: only an attempt that runs on this agent.
      expect(whereSql).toContain('status = :running');
      expect(whereSql).toContain('"workerId" = :expectedWorkerId');
      expect(whereSql).not.toContain('attempt'); // not sent: an old agent
      expect(params.flowRunId).toBe('run-1');
      expect(params.orgId).toBe('org-1');
      expect(params.running).toBe(RunStatusENUM.RUNNING);
      expect(params.expectedWorkerId).toBe('agent:agent-1');
    });

    it('stores a list of masked outputs that later runs can read (svc-998-04)', async () => {
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.RUNNING }));

      await svc.applyTerminal('run-1', agentCtx, { status: RunStatusENUM.SUCCEEDED, result: { outputs: { a: 1 }, maskedOutputs: [null] } });

      expect((qbMock.set.mock.calls as unknown[][])[0][0]).toMatchObject({ result: { outputs: { a: 1 }, maskedOutputs: [{ vertexId: 'a', mayRepeat: false }] } });
    });

    it('emits run.completed on terminal write', async () => {
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.RUNNING }));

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

    it('says the name of the flow and the error, for the alert (svc-004-06)', async () => {
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.RUNNING, attempt: 3, flow: { name: 'Orders' } as Flow }));
      await svc.applyTerminal('run-1', agentCtx, failedDto);
      expect(flowRunsWrite.findOne).toHaveBeenCalledWith(expect.objectContaining({ relations: { flow: true } }));
      expect(events.emit).toHaveBeenCalledWith('run.failed', expect.objectContaining({ flowId: 'flow-1', flowName: 'Orders', errorType: 'Error', errorMessage: 'boom' }));
    });

    it('is idempotent — no-op when run already SUCCEEDED', async () => {
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.SUCCEEDED }));

      await svc.applyTerminal('run-1', agentCtx, successDto);

      expect(dsManager.createQueryBuilder).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('is idempotent — no-op when run already FAILED', async () => {
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.FAILED }));

      await svc.applyTerminal('run-1', agentCtx, failedDto);

      expect(dsManager.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('schedules auto-retry when FAILED and attempt < maxRetries', async () => {
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.RUNNING, attempt: 1, maxRetries: 3 }));

      await svc.applyTerminal('run-1', agentCtx, failedDto);

      expect(flowRunsWrite.update).not.toHaveBeenCalled();
      const setCalls = qbMock.set.mock.calls as unknown[][];
      const patch = setCalls[0][0] as { status?: unknown; attempt?: unknown; retryAvailableAt?: unknown; workerId?: unknown };
      expect(patch.status).toBe(RunStatusENUM.QUEUED);
      expect(patch.attempt).toBe(2);
      expect(patch.retryAvailableAt).toBeInstanceOf(Date);
      expect(patch.workerId).toBeNull();
      const [, params] = qbMock.where.mock.calls[0] as [string, { flowRunId: string; orgId: string }];
      expect(params.flowRunId).toBe('run-1');
      expect(params.orgId).toBe('org-1');
      // Must NOT emit a terminal event on a retry, but DOES emit run.retrying
      // so the dispatcher releases the agent's concurrency slot.
      expect(events.emit).not.toHaveBeenCalledWith('run.completed', expect.anything());
      expect(events.emit).not.toHaveBeenCalledWith('run.failed', expect.anything());
      expect(events.emit).toHaveBeenCalledWith('run.retrying', expect.objectContaining({ flowRunId: 'run-1', organizationId: 'org-1' }));
    });

    it('gives a run that was stored before the limit no 11th attempt (svc-1002-02)', async () => {
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.RUNNING, attempt: 10, maxRetries: 1_000_000 }));
      await svc.applyTerminal('run-1', agentCtx, failedDto);
      expect(events.emit).not.toHaveBeenCalledWith('run.retrying', expect.anything());
      expect(events.emit).toHaveBeenCalledWith('run.failed', expect.objectContaining({ flowRunId: 'run-1' }));
    });

    it.each([
      ['the agent says that a repeat could write twice', { retryable: false }, {}],
      ['the agent is too old to say', { retryable: undefined }, {}],
      ['somebody waits for the result', { retryable: true }, { autoRetry: false }],
    ])('does not retry when %s', async (_name, dto, row) => {
      for (const reported of [failedDto, timedOutDto]) {
        qbMock.set.mockClear();
        flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.RUNNING, attempt: 1, maxRetries: 3, ...row }));
        await svc.applyTerminal('run-1', agentCtx, { ...reported, ...dto });
        expect((qbMock.set.mock.calls as unknown[][])[0][0]).toMatchObject({ status: reported.status });
      }
      expect(events.emit).not.toHaveBeenCalledWith('run.retrying', expect.anything());
    });

    it('F1: the retry CAS pins the EXACT prior state — status=RUNNING + observed attempt + this agent workerId (not merely status NOT IN terminal)', async () => {
      // Negative control against a vacuous mocked-QB test: the criteria OBJECT
      // passed to .where() is what makes the transition idempotent against a
      // re-dispatched RUNNING row, so assert its contents (and the SQL fragment)
      // directly — not just that some UPDATE ran.
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.RUNNING, attempt: 2, maxRetries: 5, workerId: 'agent:agent-1' }));

      await svc.applyTerminal('run-1', agentCtx, failedDto);

      const [whereSql, params] = qbMock.where.mock.calls[0] as [string, { running?: unknown; expectedAttempt?: unknown; expectedWorkerId?: unknown; terminal?: unknown }];
      expect(whereSql).toContain('status = :running');
      expect(whereSql).toContain('attempt = :expectedAttempt');
      expect(whereSql).toContain('"workerId" = :expectedWorkerId');
      // The loose terminal-set guard must be GONE from the retry CAS.
      expect(whereSql).not.toContain('status NOT IN');
      expect(params.running).toBe(RunStatusENUM.RUNNING);
      // Observed attempt = the value read at the top of applyTerminal (2), so the
      // re-queue increments to 3 only if the row is still that same attempt.
      expect(params.expectedAttempt).toBe(2);
      expect(params.expectedWorkerId).toBe('agent:agent-1');
    });

    it('F1: a late-duplicate/re-dispatched terminal POST is a no-op (affected 0 → no run.retrying, no field reset)', async () => {
      // The first POST already re-queued the run and the dispatcher re-dispatched
      // it onto a fresh RUNNING attempt; the row this stale POST observed is no
      // longer the attempt it terminated, so the CAS matches 0 rows. The service
      // must return success WITHOUT re-emitting run.retrying (which would release
      // a second concurrency slot) and WITHOUT resetting workerId/attempt.
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.RUNNING, attempt: 1, maxRetries: 3, workerId: 'agent:agent-1' }));
      qbMock.execute.mockResolvedValue({ affected: 0 });

      await expect(svc.applyTerminal('run-1', agentCtx, failedDto)).resolves.toBeUndefined();

      expect(events.emit).not.toHaveBeenCalled();
    });

    it('writes terminal FAILED when attempt === maxRetries (no more retries)', async () => {
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.RUNNING, attempt: 3, maxRetries: 3 }));

      await svc.applyTerminal('run-1', agentCtx, failedDto);

      expect(flowRunsWrite.update).not.toHaveBeenCalled();
      expect(qbMock.set).toHaveBeenCalledWith(expect.objectContaining({ status: RunStatusENUM.FAILED }));
      expect(events.emit).toHaveBeenCalledWith(
        'run.failed',
        expect.objectContaining({
          status: RunStatusENUM.FAILED,
        }),
      );
    });

    it('schedules retry for TIMED_OUT when attempt < maxRetries', async () => {
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.RUNNING, attempt: 1, maxRetries: 2 }));

      await svc.applyTerminal('run-1', agentCtx, timedOutDto);

      expect(qbMock.set).toHaveBeenCalledWith(
        expect.objectContaining({
          status: RunStatusENUM.QUEUED,
          attempt: 2,
        }),
      );
    });

    it('emits run.timed_out on a terminal TIMED_OUT when retries exhausted (H13)', async () => {
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.RUNNING, attempt: 2, maxRetries: 2 }));

      await svc.applyTerminal('run-1', agentCtx, timedOutDto);

      expect(qbMock.set).toHaveBeenCalledWith(expect.objectContaining({ status: RunStatusENUM.TIMED_OUT }));
      expect(events.emit).toHaveBeenCalledWith('run.timed_out', expect.objectContaining({ status: RunStatusENUM.TIMED_OUT }));
    });

    it('terminal write is a no-op (no terminal event) when the compare-and-swap UPDATE affects 0 rows', async () => {
      // SVC-BUG-001 regression guard: the read-replica idempotency check saw a
      // non-terminal status, but the PRIMARY had already been moved to a
      // terminal status (e.g. CANCELLED) by the time this UPDATE runs — the
      // conditional WHERE must prevent the clobber, and no terminal event
      // should fire for a transition that didn't actually happen.
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.RUNNING, attempt: 3, maxRetries: 3 }));
      qbMock.execute.mockResolvedValue({ affected: 0 });

      await svc.applyTerminal('run-1', agentCtx, failedDto);

      expect(events.emit).not.toHaveBeenCalled();
    });

    it('throws NotFoundException when run not found', async () => {
      flowRunsWrite.findOne.mockResolvedValue(null);

      await expect(svc.applyTerminal('run-1', agentCtx, successDto)).rejects.toBeInstanceOf(NotFoundException);
    });

    // -----------------------------------------------------------------------
    // F2 (svc-01-F7): terminal result/error payloads are normalized with the
    // same depth/key-count/byte caps as batchLog meta, so an agent cannot bloat
    // the FlowRun.result/error jsonb. These caps had ZERO coverage before this;
    // a regression weakening them would otherwise ship green. The persisted
    // value is whatever the terminal-write .set() receives.
    // MAX_RESULT_DEPTH=10, MAX_RESULT_KEYS=200, MAX_RESULT_BYTES=64KB.
    // -----------------------------------------------------------------------
    const terminalSetPatch = () => (qbMock.set.mock.calls as unknown[][])[0][0] as { result?: unknown; error?: unknown };

    it('F2: replaces an oversized terminal result (>64KB) with the _truncated sentinel', async () => {
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.RUNNING }));
      const huge = { blob: 'x'.repeat(70 * 1024) }; // JSON well over 64KB; 1 key, depth 1

      await svc.applyTerminal('run-1', agentCtx, { status: RunStatusENUM.SUCCEEDED, result: huge });

      expect(terminalSetPatch().result).toEqual({ _truncated: true, _reason: 'too_large', _originalBytes: expect.any(Number) as unknown });
      // Truncation must NOT block completion — the terminal write + event still fire.
      expect(events.emit).toHaveBeenCalledWith('run.completed', expect.objectContaining({ status: RunStatusENUM.SUCCEEDED }));
    });

    it('F2: replaces a too-deep terminal result (>10 levels) with the _truncated sentinel', async () => {
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.RUNNING }));
      // 12 levels of nesting — exceeds MAX_RESULT_DEPTH (10)
      let deep: Record<string, unknown> = { v: 'leaf' };
      for (let i = 0; i < 12; i++) deep = { nest: deep };

      await svc.applyTerminal('run-1', agentCtx, { status: RunStatusENUM.SUCCEEDED, result: deep });

      expect(terminalSetPatch().result).toMatchObject({ _truncated: true, _reason: 'too_deep' });
    });

    it('F2: replaces a too-wide terminal result (>200 keys) with the _truncated sentinel', async () => {
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.RUNNING }));
      const wide = Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`k${i}`, i]));

      await svc.applyTerminal('run-1', agentCtx, { status: RunStatusENUM.SUCCEEDED, result: wide });

      expect(terminalSetPatch().result).toMatchObject({ _truncated: true, _reason: 'too_many_keys' });
    });

    it('F2: replaces an oversized terminal ERROR payload with the _truncated sentinel (retries exhausted → terminal FAILED)', async () => {
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.RUNNING, attempt: 3, maxRetries: 3 }));
      const hugeError = { type: 'Error', message: 'x'.repeat(70 * 1024) } as unknown as RunTerminalDto['error'];

      await svc.applyTerminal('run-1', agentCtx, { status: RunStatusENUM.FAILED, error: hugeError });

      expect(terminalSetPatch().error).toMatchObject({ _truncated: true, _reason: 'too_large' });
      expect(events.emit).toHaveBeenCalledWith('run.failed', expect.objectContaining({ status: RunStatusENUM.FAILED }));
    });

    it('F2: passes a well-formed small terminal error through unchanged (negative control)', async () => {
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.RUNNING, attempt: 3, maxRetries: 3 }));
      const error = { type: 'ComponentError', message: 'boom', stack: 'at x (file.ts:1)' } as unknown as RunTerminalDto['error'];

      await svc.applyTerminal('run-1', agentCtx, { status: RunStatusENUM.FAILED, error });

      expect(terminalSetPatch().error).toEqual(error);
    });

    // -----------------------------------------------------------------------
    // agentruntime-1-1: an ARRAY (or any object-typed) terminal result must be
    // run through the same depth/key/size caps as a plain object. @IsObject() +
    // ValidationPipe reject arrays today, but this normalizeMeta pass is the
    // defense-in-depth for a bypassed/weakened DTO layer — an oversized array
    // must NOT skip the caps and land UNBOUNDED in FlowRun.result.
    // -----------------------------------------------------------------------
    it('agentruntime-1-1: an oversized ARRAY terminal result is bounded by the size cap (not persisted raw)', async () => {
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.RUNNING }));
      // A one-element array whose single string element pushes the JSON well over
      // MAX_RESULT_BYTES (64KB). Under the old `!Array.isArray` gate this array
      // bypassed normalizeMeta and was written verbatim.
      const hugeArray: RunTerminalDto['result'] = ['x'.repeat(70 * 1024)];

      await svc.applyTerminal('run-1', agentCtx, { status: RunStatusENUM.SUCCEEDED, result: hugeArray });

      expect(terminalSetPatch().result).toEqual({ _truncated: true, _reason: 'too_large', _originalBytes: expect.any(Number) as unknown });
      // Bounding must NOT block completion.
      expect(events.emit).toHaveBeenCalledWith('run.completed', expect.objectContaining({ status: RunStatusENUM.SUCCEEDED }));
    });

    it('agentruntime-1-1: a too-wide ARRAY terminal result (>200 elements) is bounded by the key-count cap', async () => {
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.RUNNING }));
      // 201 elements → Object.keys(array).length = 201 > MAX_RESULT_KEYS (200).
      const wideArray: RunTerminalDto['result'] = Array.from({ length: 201 }, (_, i) => i);

      await svc.applyTerminal('run-1', agentCtx, { status: RunStatusENUM.SUCCEEDED, result: wideArray });

      expect(terminalSetPatch().result).toMatchObject({ _truncated: true, _reason: 'too_many_keys' });
    });

    it('refuses CANCELLED for a run nobody asked to cancel', async () => {
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.RUNNING }));

      // 409, not 403: the runner takes a 403 here as a dead session and exits.
      await expect(svc.applyTerminal('run-1', agentCtx, cancelledDto)).rejects.toBeInstanceOf(ConflictException);
      // No DB write must have occurred
      expect(dsManager.createQueryBuilder).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    // svc-003-04, D17
    describe('when the user asked to cancel the run', () => {
      beforeEach(() => {
        sharedRedis.get.mockResolvedValue('1');
        flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.RUNNING, attempt: 1, maxRetries: 3 }));
      });

      it('records CANCELLED and emits run.cancelled', async () => {
        await svc.applyTerminal('run-1', agentCtx, cancelledDto);
        expect(sharedRedis.get).toHaveBeenCalledWith(runCancelRequestKey('run-1'));
        expect(terminalSetPatch()).toMatchObject({ status: RunStatusENUM.CANCELLED });
        expect(events.emit).toHaveBeenCalledWith('run.cancelled', expect.objectContaining({ flowRunId: 'run-1', status: RunStatusENUM.CANCELLED, actorUserId: null }));
      });

      it('says in which impersonation staff cancelled it (svc-969-04)', async () => {
        const impersonation = { sessionId: '55555555-5555-4555-8555-555555555555', adminUserId: '99999999-9999-4999-8999-999999999999', effectiveUserId: 'u', effectiveOrgId: 'o' };
        const set = jest.fn().mockResolvedValue('OK');
        await withImpersonationContext(impersonation, () => requestRunCancel({ set } as never, 'run-1', impersonation.adminUserId));
        sharedRedis.get.mockResolvedValue((set.mock.lastCall as string[])[1]);
        let audited: unknown;
        events.emit.mockImplementation(() => (audited = getImpersonationContext()));
        await svc.applyTerminal('run-1', agentCtx, cancelledDto);
        expect(events.emit).toHaveBeenCalledWith('run.cancelled', expect.objectContaining({ actorUserId: impersonation.adminUserId }));
        expect(audited).toEqual(impersonation);
      });

      it.each([RunStatusENUM.FAILED, RunStatusENUM.TIMED_OUT])('does not queue a retry after %s', async (status) => {
        await svc.applyTerminal('run-1', agentCtx, { status, retryable: true } as RunTerminalDto);
        expect(terminalSetPatch()).toMatchObject({ status });
        expect(events.emit).not.toHaveBeenCalledWith('run.retrying', expect.anything());
      });
    });

    it('answers a retryable 503 to CANCELLED while the request cannot be read', async () => {
      sharedRedis.get.mockRejectedValue(new Error('ECONNREFUSED'));
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.RUNNING }));
      await expect(svc.applyTerminal('run-1', agentCtx, cancelledDto)).rejects.toBeInstanceOf(ServiceUnavailableException);
    });

    it('still accepts an ordinary terminal while the request cannot be read', async () => {
      sharedRedis.get.mockRejectedValue(new Error('ECONNREFUSED'));
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.RUNNING, attempt: 3, maxRetries: 3 }));
      await svc.applyTerminal('run-1', agentCtx, { status: RunStatusENUM.FAILED });
      expect(terminalSetPatch()).toMatchObject({ status: RunStatusENUM.FAILED });
    });

    it('heartbeat reports the cancel request, and "none" when it cannot be read', async () => {
      await expect(svc.heartbeat('run-1', agentCtx)).resolves.toEqual({ cancelRequested: false });
      sharedRedis.get.mockResolvedValueOnce('1');
      await expect(svc.heartbeat('run-1', agentCtx)).resolves.toEqual({ cancelRequested: true });
      sharedRedis.get.mockRejectedValueOnce(new Error('ECONNREFUSED'));
      await expect(svc.heartbeat('run-1', agentCtx)).resolves.toEqual({ cancelRequested: false });
    });

    it('is idempotent (no-op) when run is already CANCELLED — agent cannot overwrite server cancellation', async () => {
      // A server-cancelled run must not have its status overwritten by a late
      // SUCCEEDED/FAILED terminal from the agent. TERMINAL_STATUSES now includes
      // CANCELLED so the idempotent early-return fires before the AGENT_REPORTABLE
      // guard is reached — status stays CANCELLED regardless of the dto.status.
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.CANCELLED }));

      // Agent tries to report SUCCEEDED on a run the server already cancelled
      await svc.applyTerminal('run-1', agentCtx, successDto);

      // Must be a no-op: no DB write, no event emission
      expect(dsManager.createQueryBuilder).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('includes org_id scope in all reads', async () => {
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ status: RunStatusENUM.RUNNING }));

      await svc.applyTerminal('run-1', agentCtx, successDto);

      const [[opts]] = flowRunsWrite.findOne.mock.calls as unknown as Array<[{ where?: { organizationId?: unknown } }]>;
      expect(opts.where?.organizationId).toBe('org-1');
    });
  });

  // -------------------------------------------------------------------------
  // budgetCheck
  // -------------------------------------------------------------------------

  describe('budgetCheck', () => {
    it('allows a configured org that is still inside its credit limit', async () => {
      flowRunsRead.findOne.mockResolvedValue(makeFlowRun());
      gate.creditVerdict.mockResolvedValueOnce(creditVerdict());
      const v = await svc.budgetCheck('run-1', agentCtx);
      expect(v.canProceed).toBe(true);
      expect(v.remainingCredits).toBe('750');
    });

    it('finds the owner of a run that the replica does not have yet (svc-003-06)', async () => {
      flowRunsRead.findOne.mockResolvedValue(null);
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun());
      gate.creditVerdict.mockResolvedValueOnce(creditVerdict());
      expect((await svc.budgetCheck('run-1', agentCtx)).canProceed).toBe(true);
    });

    it('refuses an org whose credits are exhausted', async () => {
      flowRunsRead.findOne.mockResolvedValue(makeFlowRun());
      gate.creditVerdict.mockResolvedValueOnce(creditVerdict({ canProceed: false, blockedBy: TokenBudgetBlockerENUM.CREDITS, boundWindow: CreditCapWindowENUM.PERIOD, spentCredits: '1000', remainingCredits: '0' }));
      const v = await svc.budgetCheck('run-1', agentCtx);
      expect(v.canProceed).toBe(false);
      expect(v.blockedBy).toBe(TokenBudgetBlockerENUM.CREDITS);
    });

    it('reports WHICH window bound the refusal when a velocity cap is what binds (T2)', async () => {
      flowRunsRead.findOne.mockResolvedValue(makeFlowRun());
      // Period allotment is barely touched — only the weekly cap binds.
      gate.creditVerdict.mockResolvedValueOnce(creditVerdict({ canProceed: false, blockedBy: TokenBudgetBlockerENUM.CREDITS, boundWindow: CreditCapWindowENUM.WEEK, spentCredits: '250', remainingCredits: '750' }));
      const v = await svc.budgetCheck('run-1', agentCtx);
      expect(v.canProceed).toBe(false);
      expect(v.boundWindow).toBe(CreditCapWindowENUM.WEEK);
      expect(v.remainingCredits).toBe('750');
    });

    it('fails OPEN with a synthetic allow-verdict when token-svc is unreachable', async () => {
      flowRunsRead.findOne.mockResolvedValue(makeFlowRun());
      gate.creditVerdict.mockResolvedValueOnce(null);
      const v = await svc.budgetCheck('run-1', agentCtx);
      expect(v).toMatchObject({ configured: false, canProceed: true, blockedBy: null, boundWindow: null });
      // Negative control: a degraded check must not fabricate spendable balance.
      expect(v.remainingCredits).toBe('0');
      expect(v.effectiveLimitCredits).toBe('0');
    });

    it('scopes the budget check to the run org (not a caller-supplied value)', async () => {
      flowRunsRead.findOne.mockResolvedValue(makeFlowRun({ organizationId: 'org-1' }));
      gate.creditVerdict.mockResolvedValueOnce(null);
      await svc.budgetCheck('run-1', agentCtx);
      expect(gate.creditVerdict).toHaveBeenCalledWith('org-1', 'allow');
    });

    it('no longer consults the cents verdict', async () => {
      flowRunsRead.findOne.mockResolvedValue(makeFlowRun());
      gate.creditVerdict.mockResolvedValueOnce(creditVerdict());
      await svc.budgetCheck('run-1', agentCtx);
      expect(gate.verdict).not.toHaveBeenCalled();
    });

    it('throws NotFoundException when run not found or not bound to agent', async () => {
      flowRunsRead.findOne.mockResolvedValue(null);
      await expect(svc.budgetCheck('run-1', agentCtx)).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  // -------------------------------------------------------------------------
  // batchCreateArtifacts
  // -------------------------------------------------------------------------

  describe('batchCreateArtifacts', () => {
    it('takes records only while this agent runs the run, as the primary says', async () => {
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun());
      artifactService.createBatch.mockResolvedValue([]);
      await svc.batchCreateArtifacts('run-1', agentCtx, []);
      const where = expect.objectContaining({ status: RunStatusENUM.RUNNING, workerId: `agent:${agentCtx.agentId}` }) as unknown;
      expect(flowRunsWrite.findOne).toHaveBeenCalledWith(expect.objectContaining({ where }));
      expect(flowRunsRead.findOne).not.toHaveBeenCalled();
    });

    const fakeArtifact = { runArtifactId: 'art-1', flowRunId: 'run-1', organizationId: 'org-1' };

    it('delegates to artifactService.createBatch using orgId from the run (not the body)', async () => {
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ organizationId: 'org-1' }));
      artifactService.createBatch.mockResolvedValue([fakeArtifact]);

      const records = [{ flowRunId: 'run-1', vertexId: 'v1' }] as Parameters<typeof svc.batchCreateArtifacts>[2];
      const result = await svc.batchCreateArtifacts('run-1', agentCtx, records);

      expect(artifactService.createBatch).toHaveBeenCalledWith('org-1', 'run-1', records);
      expect(result).toEqual([fakeArtifact]);
    });

    it('throws NotFoundException when run not found or not this agent', async () => {
      flowRunsWrite.findOne.mockResolvedValue(null);
      await expect(svc.batchCreateArtifacts('run-1', agentCtx, [])).rejects.toBeInstanceOf(NotFoundException);
    });

    it('throws ForbiddenException when batch exceeds limit', async () => {
      const oversized = Array.from({ length: 51 }, (_, i) => ({ flowRunId: 'run-1', vertexId: `v${i}` })) as Parameters<typeof svc.batchCreateArtifacts>[2];
      await expect(svc.batchCreateArtifacts('run-1', agentCtx, oversized)).rejects.toBeInstanceOf(ForbiddenException);
      expect(artifactService.createBatch).not.toHaveBeenCalled();
    });

    // svc-006-03: the row binds an object to a connector whose credentials svc
    // later uses to sign and to delete. An agent may name only a connector its
    // run references, the same rule resolve-credentials applies.
    it.each<[string, (id: string) => object]>([
      ['destination', (id) => ({ destination: { kind: 'S3', connectorInstanceId: id, bucketKey: 'k' }, destinationRef: { bucketKey: 'k', bucket: 'b', region: 'us-east-1' } })],
      // Never sent by the runner; a hostile agent might. shared-dto refuses it too.
      ['destinationRef', (id) => ({ destination: { kind: 'LOCAL_FS', path: '/x' }, destinationRef: { connectorInstanceId: id } })],
    ])('refuses a connector the run does not reference, named in %s', async (_where, build) => {
      const referenced = '11111111-1111-1111-1111-111111111111';
      const other = '22222222-2222-2222-2222-222222222222';
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ flowSnapshot: makeGraphWithConnectorIds(referenced) as unknown as FlowRun['flowSnapshot'] }));
      artifactService.createBatch.mockResolvedValue([fakeArtifact]);
      const records = (id: string) => [{ flowRunId: 'run-1', vertexId: 'v1', destinationKind: 'S3', ...build(id) }] as unknown as Parameters<typeof svc.batchCreateArtifacts>[2];

      await expect(svc.batchCreateArtifacts('run-1', agentCtx, records(other))).rejects.toBeInstanceOf(ForbiddenException);
      expect(artifactService.createBatch).not.toHaveBeenCalled();

      await expect(svc.batchCreateArtifacts('run-1', agentCtx, records(referenced))).resolves.toEqual([fakeArtifact]);
    });

    it('does NOT use organizationId from records — only from the run row', async () => {
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ organizationId: 'org-1' }));
      artifactService.createBatch.mockResolvedValue([fakeArtifact]);

      await svc.batchCreateArtifacts('run-1', agentCtx, [{ flowRunId: 'run-1', vertexId: 'v1' }] as Parameters<typeof svc.batchCreateArtifacts>[2]);

      // Org is always taken from the run row, never from any request-supplied field
      const [orgArg] = artifactService.createBatch.mock.calls[0] as [string, ...unknown[]];
      expect(orgArg).toBe('org-1');
    });
  });

  // -------------------------------------------------------------------------
  // resolveCredentials
  // -------------------------------------------------------------------------

  /** Build a graph with nodes that reference the given connectorInstanceIds. */
  const makeGraphWithConnectorIds = (...ids: string[]) => ({
    nodes: ids.map((id, i) => ({
      id: `node-${i}`,
      type: 'component',
      data: { componentId: `some.component`, connectorInstance: id },
    })),
    edges: [],
  });

  describe('resolveCredentials', () => {
    const CONNECTOR_ID = '11111111-1111-1111-1111-111111111111';

    beforeEach(() => {
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun());
      flowsRead.findOne.mockResolvedValue(makeFlow({ publishedVersionId: 'ver-1' }));
      dsManager.findOne.mockResolvedValue({ data: makeGraphWithConnectorIds(CONNECTOR_ID) });
      connectorCredentials.resolveCredentialsEnvelopeForRun.mockResolvedValue({
        authType: 'S3_ACCESS_KEY',
        creds: { accessKeyId: 'AK', secretAccessKey: 'SK', region: 'us-east-1', bucket: 'b' },
      });
    });

    it('returns resolved credentials when connectorInstanceId is in the run graph', async () => {
      const result = await svc.resolveCredentials('run-1', agentCtx, CONNECTOR_ID);
      expect(result.authType).toBe('S3_ACCESS_KEY');
      expect(connectorCredentials.resolveCredentialsEnvelopeForRun).toHaveBeenCalledWith(CONNECTOR_ID, 'run-1');
    });

    it('loads the FlowRun row only ONCE (MED-1: no duplicate query)', async () => {
      await svc.resolveCredentials('run-1', agentCtx, CONNECTOR_ID);
      // flowRunsWrite.findOne is called once (ownership + flowId), NOT a second
      // time inside extractConnectorInstanceIdsForFlow (which receives flowId directly).
      expect(flowRunsWrite.findOne).toHaveBeenCalledTimes(1);
    });

    it('asks the primary for a run that goes on, on this agent (svc-001-05)', async () => {
      await svc.resolveCredentials('run-1', agentCtx, CONNECTOR_ID);
      expect(flowRunsWrite.findOne).toHaveBeenCalledWith(
        expect.objectContaining({ where: { flowRunId: 'run-1', executionTargetAgentId: agentCtx.agentId, organizationId: agentCtx.organizationId, status: RunStatusENUM.RUNNING, workerId: `agent:${agentCtx.agentId}` } }),
      );
    });

    it('emits credential-access audit log at WARN level (not INFO)', async () => {
      const warnSpy = jest.spyOn(svc['logger'], 'warn');
      await svc.resolveCredentials('run-1', agentCtx, CONNECTOR_ID);
      expect(warnSpy).toHaveBeenCalledWith(
        'agent credential access',
        expect.objectContaining({
          agentId: agentCtx.agentId,
          organizationId: agentCtx.organizationId,
          flowRunId: 'run-1',
          connectorInstanceId: CONNECTOR_ID,
        }),
      );
      warnSpy.mockRestore();
    });

    it('throws ForbiddenException when connectorInstanceId is NOT in the run graph', async () => {
      const otherId = '22222222-2222-2222-2222-222222222222';
      await expect(svc.resolveCredentials('run-1', agentCtx, otherId)).rejects.toBeInstanceOf(ForbiddenException);
      expect(connectorCredentials.resolveCredentialsEnvelopeForRun).not.toHaveBeenCalled();
    });

    it('throws NotFoundException when run not found or not this agent', async () => {
      flowRunsWrite.findOne.mockResolvedValue(null);
      await expect(svc.resolveCredentials('run-1', agentCtx, CONNECTOR_ID)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('throws ForbiddenException when graph has no nodes (empty set)', async () => {
      dsManager.findOne.mockResolvedValue({ data: { nodes: [], edges: [] } });
      await expect(svc.resolveCredentials('run-1', agentCtx, CONNECTOR_ID)).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('throws ForbiddenException when no flow version exists (graph absent)', async () => {
      flowsRead.findOne.mockResolvedValue(makeFlow({ publishedVersionId: null, draftVersionId: null }));
      await expect(svc.resolveCredentials('run-1', agentCtx, CONNECTOR_ID)).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('does NOT resolve credentials for a connectorInstanceId not in the graph', async () => {
      const foreignId = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
      dsManager.findOne.mockResolvedValue({ data: makeGraphWithConnectorIds(CONNECTOR_ID) });
      await expect(svc.resolveCredentials('run-1', agentCtx, foreignId)).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('svc-01-F2: detects a connectorInstanceId nested inside node.data (e.g. data.config.connectorInstanceId)', async () => {
      // A component that stores its connector reference one level deeper than
      // the direct node.data properties. The old code only scanned top-level
      // entries and would have 403'd this as "not in the graph".
      dsManager.findOne.mockResolvedValue({
        data: {
          nodes: [
            {
              id: 'node-0',
              type: 'component',
              data: {
                componentId: 'some.component',
                config: { connectorInstanceId: CONNECTOR_ID },
              },
            },
          ],
          edges: [],
        },
      });
      const result = await svc.resolveCredentials('run-1', agentCtx, CONNECTOR_ID);
      expect(result.authType).toBe('S3_ACCESS_KEY');
    });

    it('svc-01-F2: detects a connectorInstanceId nested inside an array in node.data', async () => {
      dsManager.findOne.mockResolvedValue({
        data: {
          nodes: [
            {
              id: 'node-0',
              type: 'component',
              data: {
                componentId: 'some.component',
                connectorIds: [CONNECTOR_ID],
              },
            },
          ],
          edges: [],
        },
      });
      const result = await svc.resolveCredentials('run-1', agentCtx, CONNECTOR_ID);
      expect(result.authType).toBe('S3_ACCESS_KEY');
    });

    it('agentruntime-1-3: collects a connectorInstanceId nested deeper than the old depth-8 cap (invariant: false negatives impossible)', async () => {
      // The gate documents an invariant that a real connector reference can NEVER
      // be missed. The old collectUuids stopped at depth>8, so a reference nested
      // ~10 levels under node.data was silently dropped → resolveCredentials
      // false-403'd a legitimately-referenced instance mid-run. Build data.config
      // nested ~10 `level` wrappers with the id at the bottom (well past depth 8,
      // well under the raised cap).
      let nested: Record<string, unknown> = { connectorInstanceId: CONNECTOR_ID };
      for (let i = 0; i < 10; i++) nested = { level: nested };
      dsManager.findOne.mockResolvedValue({
        data: { nodes: [{ id: 'node-0', type: 'component', data: { componentId: 'some.component', config: nested } }], edges: [] },
      });

      const result = await svc.resolveCredentials('run-1', agentCtx, CONNECTOR_ID);
      expect(result.authType).toBe('S3_ACCESS_KEY');
    });

    it('agentruntime-1-3: terminates on a cyclic graph payload (does not overflow the stack) and still resolves', async () => {
      // A pathological/cyclic payload must still terminate. Build a node.data with
      // a self-reference AND a legitimate connector id; the scan must halt (via the
      // visited-set / node budget) and still find the id.
      const cyclic: Record<string, unknown> = { componentId: 'some.component', connectorInstance: CONNECTOR_ID };
      cyclic.self = cyclic;
      dsManager.findOne.mockResolvedValue({ data: { nodes: [{ id: 'node-0', type: 'component', data: cyclic }], edges: [] } });

      const result = await svc.resolveCredentials('run-1', agentCtx, CONNECTOR_ID);
      expect(result.authType).toBe('S3_ACCESS_KEY');
    });

    it('SVC-BUG-003: run-reference gate scans the run-pinned flowSnapshot, not the flow live version', async () => {
      const otherId = '22222222-2222-2222-2222-222222222222';
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ flowSnapshot: makeGraphWithConnectorIds(CONNECTOR_ID) as unknown as FlowRun['flowSnapshot'] }));
      // The flow's live graph references a DIFFERENT connector — under the
      // old live-version resolution this would 403 the pinned reference.
      dsManager.findOne.mockResolvedValue({ data: makeGraphWithConnectorIds(otherId) });

      const result = await svc.resolveCredentials('run-1', agentCtx, CONNECTOR_ID);
      expect(result.authType).toBe('S3_ACCESS_KEY');
      expect(dsManager.findOne).not.toHaveBeenCalled();
    });

    it('SVC-BUG-003: run-reference gate rejects a connectorInstanceId only present in the flow live version, not the pinned snapshot', async () => {
      flowRunsWrite.findOne.mockResolvedValue(makeFlowRun({ flowSnapshot: makeGraphWithConnectorIds() as unknown as FlowRun['flowSnapshot'] }));
      // The flow's live graph references CONNECTOR_ID, but the run's pinned
      // snapshot does not — the live version must never be consulted here.
      dsManager.findOne.mockResolvedValue({ data: makeGraphWithConnectorIds(CONNECTOR_ID) });

      await expect(svc.resolveCredentials('run-1', agentCtx, CONNECTOR_ID)).rejects.toBeInstanceOf(ForbiddenException);
      expect(dsManager.findOne).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // batchLog
  // -------------------------------------------------------------------------

  describe('batchLog', () => {
    it('XADDs a log event for each entry in the batch', async () => {
      flowRunsRead.findOne.mockResolvedValue(makeFlowRun({ organizationId: 'org-1' }));

      const entries = [
        { vertexId: 'v1', level: 'info' as const, message: 'hello' },
        { vertexId: 'v2', level: 'warn' as const, message: 'warning' },
      ];

      await svc.batchLog('run-1', agentCtx, entries);

      // Allow micro-task queue to drain (xadd is fire-and-forget void)
      await new Promise((r) => setImmediate(r));

      expect(streamRedis.xadd).toHaveBeenCalledTimes(2);
      const firstCall = streamRedis.xadd.mock.calls[0] as string[];
      expect(firstCall[0]).toContain('kf:run-events');
      // The JSON payload should contain the log event shape
      const eventJson = firstCall[firstCall.length - 1];
      const parsed = JSON.parse(eventJson) as { type: string; runId: string; vertexId: string; level: string };
      expect(parsed.type).toBe('log');
      expect(parsed.runId).toBe('run-1');
      expect(parsed.vertexId).toBe('v1');
      expect(parsed.level).toBe('info');
    });

    it('throws NotFoundException when run not found or not this agent', async () => {
      flowRunsRead.findOne.mockResolvedValue(null);
      await expect(svc.batchLog('run-1', agentCtx, [{ vertexId: 'v1', level: 'info', message: 'x' }])).rejects.toBeInstanceOf(NotFoundException);
    });

    it('throws ForbiddenException when batch exceeds the 100-entry cap', async () => {
      const oversized = Array.from({ length: 101 }, (_, i) => ({
        vertexId: `v${i}`,
        level: 'info' as const,
        message: `msg ${i}`,
      }));
      await expect(svc.batchLog('run-1', agentCtx, oversized)).rejects.toBeInstanceOf(ForbiddenException);
      expect(streamRedis.xadd).not.toHaveBeenCalled();
    });

    it('truncates message strings exceeding the 1024-byte cap', async () => {
      flowRunsRead.findOne.mockResolvedValue(makeFlowRun());
      // A credential crosses the cut: those who watch the run get the text cleaned, but a part is not recognized (svc-954-01).
      const longMessage = `${'word '.repeat(200)}ghp_${'aB3dE6gH9k'.repeat(4).slice(0, 36)} ${'word '.repeat(200)}`;

      await svc.batchLog('run-1', agentCtx, [{ vertexId: 'v1', level: 'info', message: longMessage }]);
      await new Promise((r) => setImmediate(r));

      expect(streamRedis.xadd).toHaveBeenCalledTimes(1);
      const call = streamRedis.xadd.mock.calls[0] as string[];
      const payload = JSON.parse(call[call.length - 1]) as { message: string };
      expect(payload.message.length).toBeLessThanOrEqual(1024);
      expect(payload.message).not.toContain('ghp_');
      expect(payload.message).toContain('[truncated]');
    });

    it('truncates meta objects exceeding the 4096-byte cap', async () => {
      flowRunsRead.findOne.mockResolvedValue(makeFlowRun());
      const hugeMeta = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`k${i}`, 'x'.repeat(50)]));

      await svc.batchLog('run-1', agentCtx, [{ vertexId: 'v1', level: 'info', message: 'ok', meta: hugeMeta }]);
      await new Promise((r) => setImmediate(r));

      const call = streamRedis.xadd.mock.calls[0] as string[];
      const payload = JSON.parse(call[call.length - 1]) as { meta?: { _truncated?: boolean; _reason?: string } };
      expect(payload.meta?._truncated).toBe(true);
    });

    it('agentruntime-1-2: enforces the byte cap in UTF-8 bytes, not UTF-16 code units (multibyte payload)', async () => {
      flowRunsRead.findOne.mockResolvedValue(makeFlowRun());
      // 2000 CJK chars: JSON.stringify(...).length (UTF-16 code units) ≈ 2011,
      // comfortably UNDER MAX_LOG_META_BYTES (4096) — so the old `.length` check
      // waved it through. But each char is 3 UTF-8 bytes → ≈ 6011 real bytes,
      // OVER the byte-named cap. It must now be rejected as too_large.
      const multibyteMeta = { blob: '中'.repeat(2000) };
      const utf16Len = JSON.stringify(multibyteMeta).length;
      const utf8Bytes = new TextEncoder().encode(JSON.stringify(multibyteMeta)).length;
      expect(utf16Len).toBeLessThanOrEqual(4096); // fixture precondition: under cap by UTF-16
      expect(utf8Bytes).toBeGreaterThan(4096); // fixture precondition: over cap by UTF-8

      await svc.batchLog('run-1', agentCtx, [{ vertexId: 'v1', level: 'info', message: 'ok', meta: multibyteMeta }]);
      await new Promise((r) => setImmediate(r));

      const call = streamRedis.xadd.mock.calls[0] as string[];
      const payload = JSON.parse(call[call.length - 1]) as { meta?: { _truncated?: boolean; _reason?: string } };
      expect(payload.meta?._truncated).toBe(true);
      expect(payload.meta?._reason).toBe('too_large');
    });

    it('replaces meta with sentinel when key count exceeds 50 (LOW-2 shallow guard)', async () => {
      flowRunsRead.findOne.mockResolvedValue(makeFlowRun());
      // 51 top-level keys — exceeds MAX_META_KEYS
      const wideMeta = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`k${i}`, i]));

      await svc.batchLog('run-1', agentCtx, [{ vertexId: 'v1', level: 'info', message: 'wide', meta: wideMeta }]);
      await new Promise((r) => setImmediate(r));

      const call = streamRedis.xadd.mock.calls[0] as string[];
      const payload = JSON.parse(call[call.length - 1]) as { meta?: { _truncated?: boolean; _reason?: string } };
      expect(payload.meta?._truncated).toBe(true);
      expect(payload.meta?._reason).toBe('too_many_keys');
    });

    it('replaces meta with sentinel when nesting exceeds depth 5 (LOW-2 shallow guard)', async () => {
      flowRunsRead.findOne.mockResolvedValue(makeFlowRun());
      // 6 levels deep — exceeds MAX_META_DEPTH (5)
      const deepMeta = { a: { b: { c: { d: { e: { f: 'deep' } } } } } };

      await svc.batchLog('run-1', agentCtx, [{ vertexId: 'v1', level: 'info', message: 'deep', meta: deepMeta }]);
      await new Promise((r) => setImmediate(r));

      const call = streamRedis.xadd.mock.calls[0] as string[];
      const payload = JSON.parse(call[call.length - 1]) as { meta?: { _truncated?: boolean; _reason?: string } };
      expect(payload.meta?._truncated).toBe(true);
      expect(payload.meta?._reason).toBe('too_deep');
    });

    it('SVC-BUG-008: counts nesting inside arrays so array-wrapped depth cannot bypass the too_deep guard', async () => {
      flowRunsRead.findOne.mockResolvedValue(makeFlowRun());
      // Object graph nested INSIDE arrays. Previously objectDepth returned 0 for
      // arrays and never recursed, so this measured as shallow and slipped past the
      // depth cap. Depth here well exceeds MAX_META_DEPTH (5) once arrays count.
      const arrayDeepMeta = { a: [{ b: [{ c: [{ d: [{ e: [{ f: 'deep' }] }] }] }] }] };

      await svc.batchLog('run-1', agentCtx, [{ vertexId: 'v1', level: 'info', message: 'arr-deep', meta: arrayDeepMeta }]);
      await new Promise((r) => setImmediate(r));

      const call = streamRedis.xadd.mock.calls[0] as string[];
      const payload = JSON.parse(call[call.length - 1]) as { meta?: { _truncated?: boolean; _reason?: string } };
      expect(payload.meta?._truncated).toBe(true);
      expect(payload.meta?._reason).toBe('too_deep');
    });

    it('stores no credential of the meta in the stream (svc-963-05)', async () => {
      flowRunsRead.findOne.mockResolvedValue(makeFlowRun());

      await svc.batchLog('run-1', agentCtx, [{ vertexId: 'v1', level: 'info', message: 'ok', meta: { password: 'x1y2', target: 'postgres://app:hunter2pw9@db.invalid/orders', headers: { 'X-Api-Key': 'x3y4' }, rows: 3 } }]);
      await new Promise((r) => setImmediate(r));

      const call = streamRedis.xadd.mock.calls[0] as string[];
      expect(JSON.parse(call[call.length - 1])).toMatchObject({ meta: { password: '[REDACTED]', target: 'postgres://app:[REDACTED]@db.invalid/orders', headers: { 'X-Api-Key': '[REDACTED]' }, rows: 3 } });
    });

    it('passes shallow well-formed meta through unchanged', async () => {
      flowRunsRead.findOne.mockResolvedValue(makeFlowRun());
      const goodMeta = { rowCount: 42, durationMs: 120, status: 'ok' };

      await svc.batchLog('run-1', agentCtx, [{ vertexId: 'v1', level: 'info', message: 'ok', meta: goodMeta }]);
      await new Promise((r) => setImmediate(r));

      const call = streamRedis.xadd.mock.calls[0] as string[];
      const payload = JSON.parse(call[call.length - 1]) as { meta?: { rowCount?: number } };
      expect(payload.meta?.rowCount).toBe(42);
    });
  });
});
