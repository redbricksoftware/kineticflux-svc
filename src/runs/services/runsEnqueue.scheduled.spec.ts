/**
 * Unit tests for RunsEnqueueService.resolveScheduledKickoffInput —
 * the read-only resolution path the scheduler poller uses before firing.
 *
 * Mocking strategy: the method receives an EntityManager (em) and calls
 * em.getRepository(X).findOne(...) rather than the injected read repos, so we
 * mock those on a per-call em stub rather than the NestJS provider tokens.
 * BudgetGate is still injected and mocked via the module builder.
 */
import { getQueueToken } from '@nestjs/bullmq';
import { Test, TestingModule } from '@nestjs/testing';
import { getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import { Flow, FlowIoTypeENUM, FlowRun, FlowVersion, Organization, RunPriorityTierENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import type { StandardFields } from '@kineticflux/shared-dto/shared/models/standardField.entity';
import { EntityManager } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { RunsEnqueueService } from './runsEnqueue.service.js';
import { ArtifactValidationService } from '../../artifacts/services/artifact-validation.service.js';
import { BudgetGate } from '../../budget/services/budgetGate.service.js';
import { PayloadOffloadService } from '../../payloadOffload/services/payloadOffload.service.js';
import { usableTier, withTierKey } from '../../../test-support/usableTier.js';

withTierKey();

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const ORG_ID = 'org-sched-1';
const FLOW_ID = 'flow-sched-1';
const TRIGGER_ID = 'trigger-sched-1';
const PUB_VERSION_ID = 'pub-version-sched-1';
const VERTEX_ID = 'vertex-trigger-sched';
const SCHEDULED_FOR = new Date('2026-06-10T12:00:00Z');
const TIMEZONE = 'America/Chicago';

// Every non-empty fixture below includes a `VERTEX_ID` node representing the
// schedule trigger vertex itself — resolveScheduledKickoffInput now gates on
// its presence in the published graph (TRIGGER_VERTEX_NOT_PUBLISHED), so any
// fixture used on a fire:true path must carry it.
const PLAIN_FLOW_DATA = {
  nodes: [
    { id: VERTEX_ID, type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'generic.schedule_trigger' } },
    { id: 'n1', type: 'echo', position: { x: 0, y: 0 }, data: {} },
  ],
  edges: [],
  viewport: { x: 0, y: 0, zoom: 1 },
};

/** A graph that contains an LLM node — triggers the budget gate. */
const LLM_FLOW_DATA = {
  nodes: [
    { id: VERTEX_ID, type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'generic.schedule_trigger' } },
    { id: 'n-llm', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.llm' } },
  ],
  edges: [],
  viewport: { x: 0, y: 0, zoom: 1 },
};

/** A KF-tier LLM node — must be rejected when the flow targets an on-prem agent. */
const KF_TIER_LLM_FLOW_DATA = {
  nodes: [
    { id: VERTEX_ID, type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'generic.schedule_trigger' } },
    { id: 'n-llm', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.llm', modelSource: 'KF_TIER' } },
  ],
  edges: [],
  viewport: { x: 0, y: 0, zoom: 1 },
};

/**
 * A flow carrying BOTH a schedule trigger and a FlowInputTrigger. Only one of
 * them fires per run, but the executor runs EVERY in-degree-0 vertex — so an
 * unseeded FlowInputTrigger still executes on a schedule-initiated run.
 */
const DUAL_TRIGGER_FLOW_DATA = {
  nodes: [
    { id: VERTEX_ID, type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'generic.schedule_trigger' } },
    { id: 'vertex-flow-input', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'generic.flow_input_trigger' } },
    { id: 'n1', type: 'echo', position: { x: 0, y: 0 }, data: {} },
  ],
  edges: [],
  viewport: { x: 0, y: 0, zoom: 1 },
};

/** Zero-node published graph — bug 1c root cause (PUBLISHED_GRAPH_EMPTY). */
const EMPTY_FLOW_DATA = {
  nodes: [],
  edges: [],
  viewport: { x: 0, y: 0, zoom: 1 },
};

/** Non-empty graph that does NOT contain the firing schedule trigger's vertex (TRIGGER_VERTEX_NOT_PUBLISHED). */
const FLOW_DATA_MISSING_TRIGGER_VERTEX = {
  nodes: [{ id: 'n1', type: 'echo', position: { x: 0, y: 0 }, data: {} }],
  edges: [],
  viewport: { x: 0, y: 0, zoom: 1 },
};

function buildOrg(overrides: Partial<Organization> = {}): Organization {
  return {
    organizationId: ORG_ID,
    isActive: true,
    runsPriorityTier: RunPriorityTierENUM.DEFAULT,
    ...overrides,
  } as unknown as Organization;
}

function buildFlow(overrides: Partial<Flow> = {}): Flow {
  return {
    flowId: FLOW_ID,
    organizationId: ORG_ID,
    isActive: true,
    publishedVersionId: PUB_VERSION_ID,
    draftVersionId: 'draft-v-1',
    isLocked: false,
    lockedByUserId: null,
    lockedAt: null,
    deletedAt: null,
    deletedByUserId: null,
    executionTargetAgentId: null,
    ...overrides,
  } as unknown as Flow;
}

function buildVersion(overrides: Partial<FlowVersion> = {}): FlowVersion {
  return {
    flowVersionId: PUB_VERSION_ID,
    organizationId: ORG_ID,
    flowId: FLOW_ID,
    versionNumber: 1,
    data: PLAIN_FLOW_DATA,
    publishedAt: new Date(),
    createdByUserId: 'user-1',
    standardFields: {} as unknown as StandardFields,
    flowInterface: null,
    ...overrides,
  } as unknown as FlowVersion;
}

/**
 * Build a minimal EntityManager mock whose getRepository() returns
 * per-entity findOne mocks driven by the provided map.
 */
function buildEmMock(entityResults: { org?: Organization | null; flow?: Flow | null; version?: FlowVersion | null }): EntityManager {
  const repoMock = (entity: unknown) => {
    if (entity === Organization) {
      return { findOne: jest.fn().mockResolvedValue(entityResults.org ?? null) };
    }
    if (entity === Flow) {
      return { findOne: jest.fn().mockResolvedValue(entityResults.flow ?? null) };
    }
    if (entity === FlowVersion) {
      return { findOne: jest.fn().mockResolvedValue(entityResults.version ?? null) };
    }
    return { findOne: jest.fn().mockResolvedValue(null) };
  };
  return { getRepository: jest.fn(repoMock), ...usableTier, query: jest.fn().mockResolvedValue([{}]) } as unknown as EntityManager;
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('RunsEnqueueService.resolveScheduledKickoffInput', () => {
  let service: RunsEnqueueService;
  const budgetGateMock = { assertCreditsAvailable: jest.fn() };

  const queues = {
    'runs-default': { add: jest.fn().mockResolvedValue(undefined) },
    'runs-high': { add: jest.fn().mockResolvedValue(undefined) },
    'runs-low': { add: jest.fn().mockResolvedValue(undefined) },
  };
  const events = { sendMessage: jest.fn() };
  const mockDataSource = { transaction: jest.fn(), query: jest.fn() };
  // Hoisted so the artifact-destination skip test can drive validateForEnqueue
  // to return errors (roulette F1 poller gate).
  const artifactValidationMock = { validateForSave: jest.fn(), validateForEnqueue: jest.fn() };

  // Stub read repos (not used by resolveScheduledKickoffInput, but NestJS DI needs them)
  const stubRepo = { findOne: jest.fn(), createQueryBuilder: jest.fn() };

  beforeEach(async () => {
    budgetGateMock.assertCreditsAvailable.mockReset();
    budgetGateMock.assertCreditsAvailable.mockResolvedValue(undefined);
    budgetGateMock.assertCreditsAvailable.mockReset();
    budgetGateMock.assertCreditsAvailable.mockResolvedValue(undefined);
    artifactValidationMock.validateForSave.mockReset();
    artifactValidationMock.validateForSave.mockResolvedValue({ errors: [], warnings: [] });
    artifactValidationMock.validateForEnqueue.mockReset();
    artifactValidationMock.validateForEnqueue.mockResolvedValue({ errors: [] });

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        RunsEnqueueService,
        { provide: getRepositoryToken(FlowRun), useValue: stubRepo },
        { provide: getRepositoryToken(FlowRun, 'read'), useValue: stubRepo },
        { provide: getRepositoryToken(Organization, 'read'), useValue: stubRepo },
        { provide: getRepositoryToken(Flow, 'read'), useValue: stubRepo },
        { provide: getRepositoryToken(FlowVersion, 'read'), useValue: stubRepo },
        { provide: getQueueToken('runs-default'), useValue: queues['runs-default'] },
        { provide: getQueueToken('runs-high'), useValue: queues['runs-high'] },
        { provide: getQueueToken('runs-low'), useValue: queues['runs-low'] },
        { provide: KFEventEmitterV2, useValue: events },
        { provide: BudgetGate, useValue: budgetGateMock },
        { provide: ArtifactValidationService, useValue: artifactValidationMock },
        { provide: getDataSourceToken(), useValue: mockDataSource },
        { provide: PayloadOffloadService, useValue: { maybeOffload: jest.fn((_, __, ___, payload: unknown) => Promise.resolve(payload)) } },
      ],
    }).compile();

    service = moduleRef.get(RunsEnqueueService);
  });

  // -------------------------------------------------------------------------
  // Skip branches
  // -------------------------------------------------------------------------

  it('returns FLOW_NOT_PUBLISHED when the flow has no publishedVersionId', async () => {
    const em = buildEmMock({ org: buildOrg(), flow: buildFlow({ publishedVersionId: null }) });

    const result = await service.resolveScheduledKickoffInput(em, ORG_ID, FLOW_ID, TRIGGER_ID, undefined, SCHEDULED_FOR, TIMEZONE, VERTEX_ID);

    expect(result).toEqual({ fire: false, reason: 'FLOW_NOT_PUBLISHED' });
    expect(budgetGateMock.assertCreditsAvailable).not.toHaveBeenCalled();
  });

  it('returns FLOW_DISABLED when flow.isActive is false', async () => {
    const em = buildEmMock({ org: buildOrg(), flow: buildFlow({ isActive: false }) });

    const result = await service.resolveScheduledKickoffInput(em, ORG_ID, FLOW_ID, TRIGGER_ID, undefined, SCHEDULED_FOR, TIMEZONE, VERTEX_ID);

    expect(result).toEqual({ fire: false, reason: 'FLOW_DISABLED' });
    expect(budgetGateMock.assertCreditsAvailable).not.toHaveBeenCalled();
  });

  it('skips the tick, rather than throwing, when the vault is locked and the flow needs a secret', async () => {
    const em = buildEmMock({ org: buildOrg(), flow: buildFlow(), version: buildVersion() });
    (em.query as jest.Mock).mockResolvedValue([{ needsLockedVault: true }]);

    const result = await service.resolveScheduledKickoffInput(em, ORG_ID, FLOW_ID, TRIGGER_ID, undefined, SCHEDULED_FOR, TIMEZONE, VERTEX_ID);

    expect(result).toEqual({ fire: false, reason: 'VAULT_LOCKED' });
  });

  it('returns ORG_NOT_FOUND when the org is missing', async () => {
    const em = buildEmMock({ org: null });

    const result = await service.resolveScheduledKickoffInput(em, ORG_ID, FLOW_ID, TRIGGER_ID, undefined, SCHEDULED_FOR, TIMEZONE, VERTEX_ID);

    expect(result).toEqual({ fire: false, reason: 'ORG_NOT_FOUND' });
  });

  it('returns FLOW_NOT_FOUND when the flow is missing', async () => {
    const em = buildEmMock({ org: buildOrg(), flow: null });

    const result = await service.resolveScheduledKickoffInput(em, ORG_ID, FLOW_ID, TRIGGER_ID, undefined, SCHEDULED_FOR, TIMEZONE, VERTEX_ID);

    expect(result).toEqual({ fire: false, reason: 'FLOW_NOT_FOUND' });
  });

  // -------------------------------------------------------------------------
  // Empty-graph / stale-trigger-vertex guardrail (bug 1c root cause):
  // triggers are provisioned from the DRAFT on save, but scheduled runs
  // execute the PUBLISHED version. A flow whose published version has zero
  // nodes (e.g. graph work only ever landed in the draft) or whose published
  // graph no longer contains the vertex the firing Trigger row points at
  // (e.g. the draft's schedule node was deleted/recreated before publish)
  // must never enqueue a run destined to fail at the runner with
  // EMPTY_GRAPH/SOURCE_EMPTY. Non-throwing (same skip-reason pattern as
  // every other check here) so a misconfigured schedule doesn't roll back
  // the poller's claim transaction.
  // -------------------------------------------------------------------------

  it('returns PUBLISHED_GRAPH_EMPTY when the published version has zero nodes', async () => {
    const em = buildEmMock({ org: buildOrg(), flow: buildFlow(), version: buildVersion({ data: EMPTY_FLOW_DATA }) });

    const result = await service.resolveScheduledKickoffInput(em, ORG_ID, FLOW_ID, TRIGGER_ID, undefined, SCHEDULED_FOR, TIMEZONE, VERTEX_ID);

    expect(result).toEqual({ fire: false, reason: 'PUBLISHED_GRAPH_EMPTY' });
    expect(budgetGateMock.assertCreditsAvailable).not.toHaveBeenCalled();
  });

  it('returns TRIGGER_VERTEX_NOT_PUBLISHED when the firing vertex is absent from the (non-empty) published graph', async () => {
    const em = buildEmMock({ org: buildOrg(), flow: buildFlow(), version: buildVersion({ data: FLOW_DATA_MISSING_TRIGGER_VERTEX }) });

    const result = await service.resolveScheduledKickoffInput(em, ORG_ID, FLOW_ID, TRIGGER_ID, undefined, SCHEDULED_FOR, TIMEZONE, VERTEX_ID);

    expect(result).toEqual({ fire: false, reason: 'TRIGGER_VERTEX_NOT_PUBLISHED' });
    expect(budgetGateMock.assertCreditsAvailable).not.toHaveBeenCalled();
  });

  it('returns INTERFACE_REQUIRES_INPUTS when a co-resident FlowInputTrigger declares a required input a scheduled run cannot supply', async () => {
    // Dual-trigger flow. The schedule fire seeds ONLY its own vertex, and the
    // executor runs every in-degree-0 vertex — so the unseeded FlowInputTrigger
    // executes and throws on the missing required field. Skipping the fire beats
    // minting a run that is guaranteed to fail on every tick.
    const version = buildVersion({
      data: DUAL_TRIGGER_FLOW_DATA,
      flowInterface: {
        callable: true,
        inputs: [{ name: 'customerId', type: FlowIoTypeENUM.STRING, required: true }],
        outputs: [],
        signatureHash: 'hash',
      },
    } as unknown as Partial<FlowVersion>);
    const em = buildEmMock({ org: buildOrg(), flow: buildFlow(), version });

    const result = await service.resolveScheduledKickoffInput(em, ORG_ID, FLOW_ID, TRIGGER_ID, undefined, SCHEDULED_FOR, TIMEZONE, VERTEX_ID);

    expect(result).toEqual({ fire: false, reason: 'INTERFACE_REQUIRES_INPUTS' });
    expect(budgetGateMock.assertCreditsAvailable).not.toHaveBeenCalled();
  });

  it('fires despite a required declared input when the published graph carries NO FlowInputTrigger vertex', async () => {
    // A stamped `callable` interface whose graph has no FlowInputTrigger node
    // (legacy/pruned row) has no consumer for the declared fields — nothing gets
    // seeded and nothing throws, so skipping the fire would be a false positive
    // that silently disables the schedule.
    const version = buildVersion({
      data: PLAIN_FLOW_DATA,
      flowInterface: {
        callable: true,
        inputs: [{ name: 'customerId', type: FlowIoTypeENUM.STRING, required: true }],
        outputs: [],
        signatureHash: 'hash',
      },
    } as unknown as Partial<FlowVersion>);
    const em = buildEmMock({ org: buildOrg(), flow: buildFlow(), version });

    const result = await service.resolveScheduledKickoffInput(em, ORG_ID, FLOW_ID, TRIGGER_ID, undefined, SCHEDULED_FOR, TIMEZONE, VERTEX_ID);

    expect(result.fire).toBe(true);
  });

  it('fires when a co-resident FlowInputTrigger declares only optional inputs (defaults satisfy it)', async () => {
    const version = buildVersion({
      data: DUAL_TRIGGER_FLOW_DATA,
      flowInterface: {
        callable: true,
        inputs: [{ name: 'note', type: FlowIoTypeENUM.STRING, required: false }],
        outputs: [],
        signatureHash: 'hash',
      },
    } as unknown as Partial<FlowVersion>);
    const em = buildEmMock({ org: buildOrg(), flow: buildFlow(), version });

    const result = await service.resolveScheduledKickoffInput(em, ORG_ID, FLOW_ID, TRIGGER_ID, undefined, SCHEDULED_FOR, TIMEZONE, VERTEX_ID);

    expect(result.fire).toBe(true);
  });

  // -------------------------------------------------------------------------
  // Fire branch — happy path
  // -------------------------------------------------------------------------

  it('returns fire=true with triggeredBy=SCHEDULE and resolved tier for a healthy flow', async () => {
    const em = buildEmMock({ org: buildOrg(), flow: buildFlow(), version: buildVersion() });

    const result = await service.resolveScheduledKickoffInput(em, ORG_ID, FLOW_ID, TRIGGER_ID, undefined, SCHEDULED_FOR, TIMEZONE, VERTEX_ID);

    expect(result.fire).toBe(true);
    if (result.fire) {
      expect(result.input.triggeredBy).toBe(RunTriggerENUM.SCHEDULE);
      expect(result.input.organizationId).toBe(ORG_ID);
      expect(result.input.flowId).toBe(FLOW_ID);
      expect(result.input.triggerId).toBe(TRIGGER_ID);
      expect(result.input.priorityTier).toBe(RunPriorityTierENUM.DEFAULT);
      expect(result.input.flowVersionId).toBe(PUB_VERSION_ID);
      expect(result.input.flowSnapshot).toEqual(PLAIN_FLOW_DATA);
      expect(result.input.maxRetries).toBe(3);
    }
  });

  it('respects an explicit tierOverride', async () => {
    const em = buildEmMock({ org: buildOrg(), flow: buildFlow(), version: buildVersion() });

    const result = await service.resolveScheduledKickoffInput(em, ORG_ID, FLOW_ID, TRIGGER_ID, RunPriorityTierENUM.HIGH, SCHEDULED_FOR, TIMEZONE, VERTEX_ID);

    expect(result.fire).toBe(true);
    if (result.fire) {
      expect(result.input.priorityTier).toBe(RunPriorityTierENUM.HIGH);
    }
  });

  it('falls back to org.runsPriorityTier when tierOverride is undefined', async () => {
    const em = buildEmMock({ org: buildOrg({ runsPriorityTier: RunPriorityTierENUM.LOW }), flow: buildFlow(), version: buildVersion() });

    const result = await service.resolveScheduledKickoffInput(em, ORG_ID, FLOW_ID, TRIGGER_ID, undefined, SCHEDULED_FOR, TIMEZONE, VERTEX_ID);

    expect(result.fire).toBe(true);
    if (result.fire) {
      expect(result.input.priorityTier).toBe(RunPriorityTierENUM.LOW);
    }
  });

  // svc-115-02: the credit check is a network call and this method runs inside the
  // poller's claim transaction. The poller asks creditBlockReason beforehand.
  it('does not check credits, not even for a cost-incurring flow', async () => {
    const em = buildEmMock({ org: buildOrg(), flow: buildFlow(), version: buildVersion({ data: LLM_FLOW_DATA }) });

    const result = await service.resolveScheduledKickoffInput(em, ORG_ID, FLOW_ID, TRIGGER_ID, undefined, SCHEDULED_FOR, TIMEZONE, VERTEX_ID);

    expect(result.fire).toBe(true);
    expect(budgetGateMock.assertCreditsAvailable).not.toHaveBeenCalled();
  });

  it('returns ORG_SUSPENDED for an inactive organization (D11: block runs only)', async () => {
    const em = buildEmMock({ org: buildOrg({ isActive: false }), flow: buildFlow(), version: buildVersion() });

    const result = await service.resolveScheduledKickoffInput(em, ORG_ID, FLOW_ID, TRIGGER_ID, undefined, SCHEDULED_FOR, TIMEZONE, VERTEX_ID);

    expect(result).toEqual({ fire: false, reason: 'ORG_SUSPENDED' });
  });

  it('includes scheduledFor and timezone in the inputs payload', async () => {
    const em = buildEmMock({ org: buildOrg(), flow: buildFlow(), version: buildVersion() });

    const result = await service.resolveScheduledKickoffInput(em, ORG_ID, FLOW_ID, TRIGGER_ID, undefined, SCHEDULED_FOR, TIMEZONE, VERTEX_ID);

    expect(result.fire).toBe(true);
    if (result.fire) {
      expect(result.input.inputs).toMatchObject({
        [VERTEX_ID]: {
          scheduledFor: SCHEDULED_FOR.toISOString(),
          timezone: TIMEZONE,
        },
      });
    }
  });

  it('includes executionTargetAgentId from the flow', async () => {
    const agentId = 'agent-abc';
    const em = buildEmMock({ org: buildOrg(), flow: buildFlow({ executionTargetAgentId: agentId }), version: buildVersion() });

    const result = await service.resolveScheduledKickoffInput(em, ORG_ID, FLOW_ID, TRIGGER_ID, undefined, SCHEDULED_FOR, TIMEZONE, VERTEX_ID);

    expect(result.fire).toBe(true);
    if (result.fire) {
      expect(result.input.executionTargetAgentId).toBe(agentId);
    }
  });

  // -------------------------------------------------------------------------
  // KF-tier / on-prem guardrail — cron bypass-path fix. Previously this method
  // built + returned {fire:true, input} for ANY combination, including a
  // KF-tier LLM vertex targeting an on-prem agent — the poller would then call
  // kickoffWithinTransaction with that input and queue a run no on-prem agent
  // can actually service. Non-throwing (mirrors every other skip reason above)
  // so a misconfigured scheduled flow does not roll back the poller's claim
  // transaction — see the class-level doc comment on resolveScheduledKickoffInput.
  // -------------------------------------------------------------------------

  it('returns KF_TIER_ON_PREM_AGENT when a KF-tier LLM vertex targets an on-prem agent', async () => {
    const em = buildEmMock({ org: buildOrg(), flow: buildFlow({ executionTargetAgentId: 'agent-1' }), version: buildVersion({ data: KF_TIER_LLM_FLOW_DATA }) });

    const result = await service.resolveScheduledKickoffInput(em, ORG_ID, FLOW_ID, TRIGGER_ID, undefined, SCHEDULED_FOR, TIMEZONE, VERTEX_ID);

    expect(result).toEqual({ fire: false, reason: 'KF_TIER_ON_PREM_AGENT' });
    expect(budgetGateMock.assertCreditsAvailable).not.toHaveBeenCalled();
  });

  it.each([
    ['agent-1', { fire: false, reason: 'MEMORY_ON_PREM_AGENT' }],
    [null, { fire: true }],
  ])('a Memory step, on agent %s: %o (runner-003-08, D77)', async (executionTargetAgentId, expected) => {
    const data = { ...KF_TIER_LLM_FLOW_DATA, nodes: KF_TIER_LLM_FLOW_DATA.nodes.map((n) => ({ ...n, data: { componentId: 'kineticflux.memory' } })) };
    const em = buildEmMock({ org: buildOrg(), flow: buildFlow({ executionTargetAgentId }), version: buildVersion({ data }) });
    expect(await service.resolveScheduledKickoffInput(em, ORG_ID, FLOW_ID, TRIGGER_ID, undefined, SCHEDULED_FOR, TIMEZONE, VERTEX_ID)).toMatchObject(expected);
  });

  it('skips the tick when the tier of a step is not published, so the steps before it have no effect', async () => {
    const em = buildEmMock({ org: buildOrg(), flow: buildFlow(), version: buildVersion({ data: KF_TIER_LLM_FLOW_DATA }) });
    Object.assign(em, { find: () => Promise.resolve([]) });
    const result = await service.resolveScheduledKickoffInput(em, ORG_ID, FLOW_ID, TRIGGER_ID, undefined, SCHEDULED_FOR, TIMEZONE, VERTEX_ID);
    expect(result).toEqual({ fire: false, reason: 'TIER_NOT_AVAILABLE' });
  });

  it('fires for a KF-tier LLM vertex when the flow has no on-prem target (cloud run)', async () => {
    const em = buildEmMock({ org: buildOrg(), flow: buildFlow({ executionTargetAgentId: null }), version: buildVersion({ data: KF_TIER_LLM_FLOW_DATA }) });

    const result = await service.resolveScheduledKickoffInput(em, ORG_ID, FLOW_ID, TRIGGER_ID, undefined, SCHEDULED_FOR, TIMEZONE, VERTEX_ID);

    expect(result.fire).toBe(true);
  });

  // -------------------------------------------------------------------------
  // Artifact-destination guardrail — roulette F1. resolveScheduledKickoffInput
  // now gates artifact destinations the target runner can't service, with the
  // same non-throwing skip-reason discipline as KF-tier: a misconfigured
  // schedule skips the tick rather than throwing kickoffWithinTransaction's
  // backstop, which would roll back the poller's claim into a hot re-fire loop.
  // -------------------------------------------------------------------------

  it('returns ARTIFACT_DESTINATION_UNSUPPORTED (skip, not throw) when the published graph fails artifact validation, without reaching the budget gate', async () => {
    // Drive the validator to the error it returns in Phase 3 (Phase 1 blocks
    // LOCAL_FS at the DTO layer) to prove the gate wiring works.
    artifactValidationMock.validateForEnqueue.mockResolvedValueOnce({
      errors: [{ type: 'destination_capability_missing', vertexId: 'n1', kind: 'LOCAL_FS' }],
    });
    const em = buildEmMock({ org: buildOrg(), flow: buildFlow(), version: buildVersion({ data: PLAIN_FLOW_DATA }) });

    const result = await service.resolveScheduledKickoffInput(em, ORG_ID, FLOW_ID, TRIGGER_ID, undefined, SCHEDULED_FOR, TIMEZONE, VERTEX_ID);

    expect(result).toEqual({ fire: false, reason: 'ARTIFACT_DESTINATION_UNSUPPORTED' });
    // Deterministic local guard runs BEFORE the network budget gate (F2).
    expect(budgetGateMock.assertCreditsAvailable).not.toHaveBeenCalled();
  });
});
