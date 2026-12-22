/**
 * Unit tests for Flux D Task 9's wiring of BudgetGate.assertCreditsAvailable
 * (Task 8) into RunsEnqueueService's enqueue/enqueuePartial/
 * resolveScheduledKickoffInput. Since FLUX-UX-1 C3 retired the cents dimension
 * this read-only credit check is the SOLE enqueue gate, and it is
 * unconditional. Kept in a standalone spec file (rather than extending
 * runsEnqueue.service.spec.ts / runsEnqueue.scheduled.spec.ts directly) to
 * avoid merge collisions with other concurrent work on those shared files.
 *
 * Mocking strategy for enqueue/enqueuePartial mirrors runsEnqueue.service.spec.ts;
 * resolveScheduledKickoffInput mirrors runsEnqueue.scheduled.spec.ts (it reads via
 * em.getRepository(...), not the injected read repos).
 */
import { getQueueToken } from '@nestjs/bullmq';
import { Test, TestingModule } from '@nestjs/testing';
import { getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import { COMPONENT_NODE_TYPE, Flow, FlowRun, FlowVersion, Organization, RunPriorityTierENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import type { StandardFields } from '@kineticflux/shared-dto/shared/models/standardField.entity';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { RunsEnqueueService } from './runsEnqueue.service.js';
import { ArtifactValidationService } from '../../artifacts/services/artifact-validation.service.js';
import { BudgetGate } from '../../budget/services/budgetGate.service.js';
import { BudgetExceededException } from '../../budget/exceptions/budgetExceeded.exception.js';
import { BudgetGateUnavailableException } from '../../budget/exceptions/budgetGateUnavailable.exception.js';
import { PayloadOffloadService } from '../../payloadOffload/services/payloadOffload.service.js';
import { TokenBudgetBlockerENUM } from '@kineticflux/shared-dto/enums/tokenBudgetBlocker.enum';

const ORG_ID = 'org-credit-1';
const FLOW_ID = 'flow-credit-1';
const PUB_VERSION_ID = 'pub-version-credit-1';
const DRAFT_VERSION_ID = 'draft-version-credit-1';

// Both fixtures below carry a 'vertex-credit-1' node — the resolveScheduledKickoffInput
// describe block below fires with VERTEX_ID='vertex-credit-1' (its own local const),
// and resolveScheduledKickoffInput now gates on that vertex existing in the published
// graph (TRIGGER_VERTEX_NOT_PUBLISHED); the enqueue/enqueuePartial describe block above
// doesn't pass a vertexId at all, so the extra node is inert there.

/** A graph with a cost-incurring LLM node — both budget gates MUST fire. */
const LLM_FLOW_DATA = {
  nodes: [
    { id: 'vertex-credit-1', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'generic.schedule_trigger' } },
    { id: 'n-llm', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.llm' } },
  ],
  edges: [],
  viewport: { x: 0, y: 0, zoom: 1 },
};

/** A graph with no cost-incurring component — neither gate should fire. */
const NON_COST_FLOW_DATA = {
  nodes: [
    { id: 'vertex-credit-1', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'generic.schedule_trigger' } },
    { id: 'n-halt', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'core.halt' } },
  ],
  edges: [],
  viewport: { x: 0, y: 0, zoom: 1 },
};

function buildVersion(overrides: Partial<FlowVersion> = {}): FlowVersion {
  return {
    flowVersionId: PUB_VERSION_ID,
    organizationId: ORG_ID,
    flowId: FLOW_ID,
    versionNumber: 1,
    data: LLM_FLOW_DATA,
    publishedAt: new Date(),
    createdByUserId: 'user-1',
    standardFields: {} as unknown as StandardFields,
    ...overrides,
  } as FlowVersion;
}

function buildFlow(overrides: Partial<Flow> = {}): Flow {
  return {
    flowId: FLOW_ID,
    organizationId: ORG_ID,
    isActive: true,
    publishedVersionId: PUB_VERSION_ID,
    draftVersionId: DRAFT_VERSION_ID,
    isLocked: false,
    lockedByUserId: null,
    lockedAt: null,
    deletedAt: null,
    deletedByUserId: null,
    ...overrides,
  } as unknown as Flow;
}

const creditsExceeded = new BudgetExceededException({
  code: 'BUDGET_EXCEEDED',
  blockedBy: TokenBudgetBlockerENUM.CREDITS,
  remaining: { day: null, week: null, month: null, year: '0' },
  cap: { day: null, week: null, month: null, year: '1000' },
  currency: 'CREDITS',
  message: 'Credit balance exhausted',
});

// runsenq-5: assertCreditsAvailable throws blockedBy=BILLING for a SUSPENDED /
// CANCELED subscription — an inactive-subscription state, not credit exhaustion.
const billingInactive = new BudgetExceededException({
  code: 'BUDGET_EXCEEDED',
  blockedBy: TokenBudgetBlockerENUM.BILLING,
  remaining: { day: null, week: null, month: null, year: '0' },
  cap: { day: null, week: null, month: null, year: '0' },
  currency: 'CREDITS',
  message: 'Subscription inactive — billing period ended',
});

describe('RunsEnqueueService — credit gate wiring (Flux D Task 9)', () => {
  describe('enqueue / enqueuePartial', () => {
    let service: RunsEnqueueService;
    let runsRepo: jest.Mocked<Pick<Repository<FlowRun>, 'create' | 'save'>>;
    let orgReadRepo: jest.Mocked<Pick<Repository<Organization>, 'findOne'>>;
    let flowReadRepo: jest.Mocked<Pick<Repository<Flow>, 'findOne'>>;
    let flowVersionReadRepo: jest.Mocked<Pick<Repository<FlowVersion>, 'findOne'>>;

    const queues = {
      'runs-default': { add: jest.fn().mockResolvedValue(undefined) },
      'runs-high': { add: jest.fn().mockResolvedValue(undefined) },
      'runs-low': { add: jest.fn().mockResolvedValue(undefined) },
    };
    const events = { sendMessage: jest.fn() };
    const budgetGateMock = { assertCreditsAvailable: jest.fn() };

    let mockTransactionEm: Partial<DataSource['manager']> = {};
    const mockDataSource = {
      transaction: jest.fn((cb: (em: unknown) => Promise<unknown>) => cb(mockTransactionEm)),
      query: jest.fn().mockResolvedValue(undefined),
    };

    beforeEach(async () => {
      queues['runs-default'].add.mockReset();
      queues['runs-default'].add.mockResolvedValue(undefined);
      queues['runs-high'].add.mockReset();
      queues['runs-high'].add.mockResolvedValue(undefined);
      queues['runs-low'].add.mockReset();
      queues['runs-low'].add.mockResolvedValue(undefined);
      events.sendMessage.mockReset();
      mockDataSource.transaction.mockReset();
      budgetGateMock.assertCreditsAvailable.mockReset();
      budgetGateMock.assertCreditsAvailable.mockResolvedValue(undefined);

      mockTransactionEm = {
        save: jest.fn((_entity: unknown, data: unknown) => Promise.resolve({ ...(data as object), flowRunId: 'fr-credit-1' })),
        create: jest.fn((_entity: unknown, data: unknown) => data),
        query: jest.fn().mockResolvedValue([{}]), // runRefusal: nothing forbids the run
      } as unknown as Partial<DataSource['manager']>;
      mockDataSource.transaction.mockImplementation(async (cb: (em: unknown) => Promise<unknown>) => cb(mockTransactionEm));

      runsRepo = {
        create: jest.fn((x) => x as FlowRun),
        save: jest.fn((x) => Promise.resolve({ ...x, flowRunId: 'fr-credit-1' }) as Promise<FlowRun>),
      } as unknown as jest.Mocked<Pick<Repository<FlowRun>, 'create' | 'save'>>;
      orgReadRepo = {
        findOne: jest.fn(() => Promise.resolve({ organizationId: ORG_ID, runsPriorityTier: RunPriorityTierENUM.DEFAULT, runsMaxConcurrent: 5 } as Organization)),
      } as unknown as jest.Mocked<Pick<Repository<Organization>, 'findOne'>>;
      flowReadRepo = {
        findOne: jest.fn(() => Promise.resolve(buildFlow())),
      } as unknown as jest.Mocked<Pick<Repository<Flow>, 'findOne'>>;
      flowVersionReadRepo = {
        findOne: jest.fn(() => Promise.resolve(buildVersion())),
      } as unknown as jest.Mocked<Pick<Repository<FlowVersion>, 'findOne'>>;

      const moduleRef: TestingModule = await Test.createTestingModule({
        providers: [
          RunsEnqueueService,
          { provide: getRepositoryToken(FlowRun), useValue: runsRepo },
          { provide: getRepositoryToken(FlowRun, 'read'), useValue: { createQueryBuilder: jest.fn() } },
          { provide: getRepositoryToken(Organization, 'read'), useValue: orgReadRepo },
          { provide: getRepositoryToken(Flow, 'read'), useValue: flowReadRepo },
          { provide: getRepositoryToken(FlowVersion, 'read'), useValue: flowVersionReadRepo },
          { provide: getQueueToken('runs-default'), useValue: queues['runs-default'] },
          { provide: getQueueToken('runs-high'), useValue: queues['runs-high'] },
          { provide: getQueueToken('runs-low'), useValue: queues['runs-low'] },
          { provide: KFEventEmitterV2, useValue: events },
          { provide: BudgetGate, useValue: budgetGateMock },
          {
            provide: ArtifactValidationService,
            useValue: {
              validateForSave: jest.fn().mockResolvedValue({ errors: [], warnings: [] }),
              validateForEnqueue: jest.fn().mockResolvedValue({ errors: [] }),
            },
          },
          { provide: getDataSourceToken(), useValue: mockDataSource },
          { provide: PayloadOffloadService, useValue: { maybeOffload: jest.fn((_, __, ___, payload: unknown) => Promise.resolve(payload)) } },
        ],
      }).compile();

      service = moduleRef.get(RunsEnqueueService);
    });

    it('enqueue calls assertCreditsAvailable exactly once for a cost-incurring flow', async () => {
      const run = await service.enqueue({ organizationId: ORG_ID, flowId: FLOW_ID, triggeredBy: RunTriggerENUM.API });

      expect(budgetGateMock.assertCreditsAvailable).toHaveBeenCalledTimes(1);
      expect(budgetGateMock.assertCreditsAvailable).toHaveBeenCalledWith(ORG_ID, 'deny');
      expect(run.flowRunId).toBe('fr-credit-1');
    });

    /**
     * Flow-compute billing (ruling #3). This assertion is the inverse of what it
     * once was: an LLM-free flow used to skip the gate, because spend was only
     * ever incurred on LLM calls. Now every run that starts is charged for its
     * compute time, so a pure-integration flow must clear the credits gate —
     * otherwise an org at a zero balance runs them free forever.
     */
    it('enqueue checks credits for an LLM-free flow', async () => {
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: NON_COST_FLOW_DATA }));

      await service.enqueue({ organizationId: ORG_ID, flowId: FLOW_ID, triggeredBy: RunTriggerENUM.API });

      expect(budgetGateMock.assertCreditsAvailable).toHaveBeenCalledWith(ORG_ID, 'deny');
    });

    it('enqueue blocks an LLM-free flow when the org has no credits left, and creates no FlowRun row', async () => {
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: NON_COST_FLOW_DATA }));
      budgetGateMock.assertCreditsAvailable.mockRejectedValueOnce(creditsExceeded);

      await expect(service.enqueue({ organizationId: ORG_ID, flowId: FLOW_ID, triggeredBy: RunTriggerENUM.API })).rejects.toThrow(BudgetExceededException);

      expect(mockDataSource.transaction).not.toHaveBeenCalled();
    });

    it('enqueue propagates BudgetExceededException (blockedBy=CREDITS) from assertCreditsAvailable and creates no FlowRun row', async () => {
      budgetGateMock.assertCreditsAvailable.mockRejectedValueOnce(creditsExceeded);

      await expect(service.enqueue({ organizationId: ORG_ID, flowId: FLOW_ID, triggeredBy: RunTriggerENUM.API })).rejects.toThrow(BudgetExceededException);

      expect(mockDataSource.transaction).not.toHaveBeenCalled();
    });

    it('enqueuePartial calls assertCreditsAvailable exactly once for a cost-incurring flow', async () => {
      const graphData = {
        nodes: [{ id: 'v-llm', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.llm' } }],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      };
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: graphData }));

      await service.enqueuePartial({ organizationId: ORG_ID, flowId: FLOW_ID, targetVertexId: 'v-llm' });

      expect(budgetGateMock.assertCreditsAvailable).toHaveBeenCalledTimes(1);
      expect(budgetGateMock.assertCreditsAvailable).toHaveBeenCalledWith(ORG_ID, 'deny');
    });

    it('enqueuePartial checks credits for an LLM-free flow but still skips the cents gate', async () => {
      const graphData = {
        nodes: [{ id: 'v-halt', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'core.halt' } }],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      };
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: graphData }));

      await service.enqueuePartial({ organizationId: ORG_ID, flowId: FLOW_ID, targetVertexId: 'v-halt' });

      expect(budgetGateMock.assertCreditsAvailable).toHaveBeenCalledWith(ORG_ID, 'deny');
    });

    /**
     * The fourth gate site. A single-vertex test run from the editor is still a
     * run: it occupies a worker for real wall-clock time, so it is charged and
     * therefore gated, even when the one vertex under test is a pure integration
     * node that incurs no LLM spend.
     */
    it('enqueueSingleVertex checks credits for an LLM-free vertex but still skips the cents gate', async () => {
      const graphData = {
        nodes: [{ id: 'v-halt', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'core.halt' } }],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      };
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: graphData }));

      await service.enqueueSingleVertex({ organizationId: ORG_ID, flowId: FLOW_ID, vertexId: 'v-halt' });

      expect(budgetGateMock.assertCreditsAvailable).toHaveBeenCalledWith(ORG_ID, 'deny');
    });

    it('enqueueSingleVertex blocks a credit-exhausted org and creates no FlowRun row', async () => {
      const graphData = {
        nodes: [{ id: 'v-halt', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'core.halt' } }],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      };
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: graphData }));
      budgetGateMock.assertCreditsAvailable.mockRejectedValueOnce(creditsExceeded);

      await expect(service.enqueueSingleVertex({ organizationId: ORG_ID, flowId: FLOW_ID, vertexId: 'v-halt' })).rejects.toThrow(BudgetExceededException);

      expect(mockDataSource.transaction).not.toHaveBeenCalled();
    });

    it('enqueuePartial propagates BudgetExceededException (blockedBy=CREDITS) and creates no FlowRun row', async () => {
      budgetGateMock.assertCreditsAvailable.mockRejectedValueOnce(creditsExceeded);
      const graphData = {
        nodes: [{ id: 'v-llm', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.llm' } }],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      };
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: graphData }));

      await expect(service.enqueuePartial({ organizationId: ORG_ID, flowId: FLOW_ID, targetVertexId: 'v-llm' })).rejects.toThrow(BudgetExceededException);

      expect(mockDataSource.transaction).not.toHaveBeenCalled();
    });

    /**
     * SVC-SEC-054 ruling #18 — the admission sites all fail CLOSED on a degraded
     * token-svc, and they do it with an error that is honestly distinguishable
     * from "you're out of credits". Conflating the two would generate false
     * credit-balance support tickets out of our own downtime.
     */
    describe('degraded token-svc denies admission (ruling #18)', () => {
      beforeEach(() => {
        budgetGateMock.assertCreditsAvailable.mockRejectedValue(new BudgetGateUnavailableException('credit_check'));
      });

      it('enqueue refuses with 503 BUDGET_CHECK_UNAVAILABLE and creates no FlowRun row', async () => {
        const thrown = await service.enqueue({ organizationId: ORG_ID, flowId: FLOW_ID, triggeredBy: RunTriggerENUM.API }).catch((e: unknown) => e);

        expect(thrown).toBeInstanceOf(BudgetGateUnavailableException);
        // Not the over-cap exception — an instanceof branch anywhere downstream
        // must never absorb one as the other.
        expect(thrown).not.toBeInstanceOf(BudgetExceededException);
        expect((thrown as BudgetGateUnavailableException).getStatus()).toBe(503);
        expect(((thrown as BudgetGateUnavailableException).getResponse() as Record<string, unknown>).code).toBe('BUDGET_CHECK_UNAVAILABLE');
        // The whole point of failing closed here: nothing was started.
        expect(mockDataSource.transaction).not.toHaveBeenCalled();
      });

      it('enqueuePartial refuses and creates no FlowRun row', async () => {
        flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: { nodes: [{ id: 'v-halt', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'core.halt' } }], edges: [], viewport: { x: 0, y: 0, zoom: 1 } } }));

        await expect(service.enqueuePartial({ organizationId: ORG_ID, flowId: FLOW_ID, targetVertexId: 'v-halt' })).rejects.toBeInstanceOf(BudgetGateUnavailableException);

        expect(mockDataSource.transaction).not.toHaveBeenCalled();
      });

      it('enqueueSingleVertex refuses and creates no FlowRun row', async () => {
        flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: { nodes: [{ id: 'v-halt', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'core.halt' } }], edges: [], viewport: { x: 0, y: 0, zoom: 1 } } }));

        await expect(service.enqueueSingleVertex({ organizationId: ORG_ID, flowId: FLOW_ID, vertexId: 'v-halt' })).rejects.toBeInstanceOf(BudgetGateUnavailableException);

        expect(mockDataSource.transaction).not.toHaveBeenCalled();
      });
    });
  });

  describe('resolveScheduledKickoffInput', () => {
    let service: RunsEnqueueService;
    const budgetGateMock = { assertCreditsAvailable: jest.fn() };
    const queues = {
      'runs-default': { add: jest.fn().mockResolvedValue(undefined) },
      'runs-high': { add: jest.fn().mockResolvedValue(undefined) },
      'runs-low': { add: jest.fn().mockResolvedValue(undefined) },
    };
    const events = { sendMessage: jest.fn() };
    const mockDataSource = { transaction: jest.fn(), query: jest.fn() };
    const stubRepo = { findOne: jest.fn(), createQueryBuilder: jest.fn() };
    const TRIGGER_ID = 'trigger-credit-1';
    const VERTEX_ID = 'vertex-credit-1';
    const SCHEDULED_FOR = new Date('2026-07-10T12:00:00Z');
    const TIMEZONE = 'UTC';

    function buildEmMock(entityResults: { org?: Organization | null; flow?: Flow | null; version?: FlowVersion | null }): EntityManager {
      const repoMock = (entity: unknown) => {
        if (entity === Organization) return { findOne: jest.fn().mockResolvedValue(entityResults.org ?? null) };
        if (entity === Flow) return { findOne: jest.fn().mockResolvedValue(entityResults.flow ?? null) };
        if (entity === FlowVersion) return { findOne: jest.fn().mockResolvedValue(entityResults.version ?? null) };
        return { findOne: jest.fn().mockResolvedValue(null) };
      };
      return { getRepository: jest.fn(repoMock), query: jest.fn().mockResolvedValue([{}]) } as unknown as EntityManager;
    }

    beforeEach(async () => {
      budgetGateMock.assertCreditsAvailable.mockReset();
      budgetGateMock.assertCreditsAvailable.mockResolvedValue(undefined);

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
          {
            provide: ArtifactValidationService,
            useValue: {
              validateForSave: jest.fn().mockResolvedValue({ errors: [], warnings: [] }),
              validateForEnqueue: jest.fn().mockResolvedValue({ errors: [] }),
            },
          },
          { provide: getDataSourceToken(), useValue: mockDataSource },
          { provide: PayloadOffloadService, useValue: { maybeOffload: jest.fn((_, __, ___, payload: unknown) => Promise.resolve(payload)) } },
        ],
      }).compile();

      service = moduleRef.get(RunsEnqueueService);
    });

    it('calls assertCreditsAvailable exactly once for a cost-incurring flow on the fire path', async () => {
      const em = buildEmMock({ org: { organizationId: ORG_ID, runsPriorityTier: RunPriorityTierENUM.DEFAULT } as unknown as Organization, flow: buildFlow(), version: buildVersion({ data: LLM_FLOW_DATA }) });

      const result = await service.resolveScheduledKickoffInput(em, ORG_ID, FLOW_ID, TRIGGER_ID, undefined, SCHEDULED_FOR, TIMEZONE, VERTEX_ID);

      expect(result.fire).toBe(true);
      expect(budgetGateMock.assertCreditsAvailable).toHaveBeenCalledTimes(1);
      expect(budgetGateMock.assertCreditsAvailable).toHaveBeenCalledWith(ORG_ID, 'deny');
    });

    it('checks credits for a non-cost-incurring flow', async () => {
      const em = buildEmMock({ org: { organizationId: ORG_ID, runsPriorityTier: RunPriorityTierENUM.DEFAULT } as unknown as Organization, flow: buildFlow(), version: buildVersion({ data: NON_COST_FLOW_DATA }) });

      const result = await service.resolveScheduledKickoffInput(em, ORG_ID, FLOW_ID, TRIGGER_ID, undefined, SCHEDULED_FOR, TIMEZONE, VERTEX_ID);

      expect(result.fire).toBe(true);
      expect(budgetGateMock.assertCreditsAvailable).toHaveBeenCalledWith(ORG_ID, 'deny');
    });

    /**
     * A scheduled tick reports instead of throwing, so an exhausted balance has
     * to reach the caller as a skipped fire — the same shape an exhausted cents
     * budget already produced. If this leaked the exception instead, the poller
     * would log a claim/fire failure and retry the trigger every 10 seconds.
     */
    it('returns fire:false reason:OVER_BUDGET for a credit-exhausted org on a non-cost-incurring flow', async () => {
      budgetGateMock.assertCreditsAvailable.mockRejectedValueOnce(creditsExceeded);
      const em = buildEmMock({ org: { organizationId: ORG_ID, runsPriorityTier: RunPriorityTierENUM.DEFAULT } as unknown as Organization, flow: buildFlow(), version: buildVersion({ data: NON_COST_FLOW_DATA }) });

      const result = await service.resolveScheduledKickoffInput(em, ORG_ID, FLOW_ID, TRIGGER_ID, undefined, SCHEDULED_FOR, TIMEZONE, VERTEX_ID);

      expect(result).toEqual({ fire: false, reason: 'OVER_BUDGET' });
    });

    it('returns fire:false reason:OVER_BUDGET (non-throwing) when assertCreditsAvailable rejects on a cost-incurring flow', async () => {
      budgetGateMock.assertCreditsAvailable.mockRejectedValueOnce(creditsExceeded);
      const em = buildEmMock({ org: { organizationId: ORG_ID, runsPriorityTier: RunPriorityTierENUM.DEFAULT } as unknown as Organization, flow: buildFlow(), version: buildVersion({ data: LLM_FLOW_DATA }) });

      const result = await service.resolveScheduledKickoffInput(em, ORG_ID, FLOW_ID, TRIGGER_ID, undefined, SCHEDULED_FOR, TIMEZONE, VERTEX_ID);

      expect(result).toEqual({ fire: false, reason: 'OVER_BUDGET' });
    });

    /**
     * runsenq-5. A BILLING-blocked budget error (SUSPENDED / CANCELED subscription)
     * is NOT credit exhaustion. The old catch mapped every non-unavailable rejection
     * to OVER_BUDGET, so an operator reading the poller logs saw "over budget" when
     * the org's subscription was inactive. The catch now distinguishes it.
     * (Mutation check: collapsing the catch back to a bare `return OVER_BUDGET`
     * turns this RED.)
     */
    it('returns fire:false reason:SUBSCRIPTION_INACTIVE — NOT OVER_BUDGET — when the budget error is BILLING-blocked', async () => {
      budgetGateMock.assertCreditsAvailable.mockRejectedValueOnce(billingInactive);
      const em = buildEmMock({ org: { organizationId: ORG_ID, runsPriorityTier: RunPriorityTierENUM.DEFAULT } as unknown as Organization, flow: buildFlow(), version: buildVersion({ data: LLM_FLOW_DATA }) });

      const result = await service.resolveScheduledKickoffInput(em, ORG_ID, FLOW_ID, TRIGGER_ID, undefined, SCHEDULED_FOR, TIMEZONE, VERTEX_ID);

      expect(result).toEqual({ fire: false, reason: 'SUBSCRIPTION_INACTIVE' });
      expect(result).not.toEqual({ fire: false, reason: 'OVER_BUDGET' });
    });

    it('still returns OVER_BUDGET for genuine credit exhaustion (blockedBy=CREDITS), preserving the existing contract', async () => {
      budgetGateMock.assertCreditsAvailable.mockRejectedValueOnce(creditsExceeded);
      const em = buildEmMock({ org: { organizationId: ORG_ID, runsPriorityTier: RunPriorityTierENUM.DEFAULT } as unknown as Organization, flow: buildFlow(), version: buildVersion({ data: LLM_FLOW_DATA }) });

      const result = await service.resolveScheduledKickoffInput(em, ORG_ID, FLOW_ID, TRIGGER_ID, undefined, SCHEDULED_FOR, TIMEZONE, VERTEX_ID);

      expect(result).toEqual({ fire: false, reason: 'OVER_BUDGET' });
    });

    /**
     * SVC-SEC-054 ruling #18. The tick still skips rather than throwing — the
     * poller must not roll back its claim transaction — but under a DIFFERENT
     * reason. The old bare `catch` reported every refusal as OVER_BUDGET, which
     * during a token-svc outage would have told an operator reading the logs
     * that every org's balance was exhausted.
     */
    it('returns a DISTINCT reason when the credit check is unavailable — not OVER_BUDGET', async () => {
      budgetGateMock.assertCreditsAvailable.mockRejectedValueOnce(new BudgetGateUnavailableException('credit_check'));
      const em = buildEmMock({ org: { organizationId: ORG_ID, runsPriorityTier: RunPriorityTierENUM.DEFAULT } as unknown as Organization, flow: buildFlow(), version: buildVersion({ data: LLM_FLOW_DATA }) });

      const result = await service.resolveScheduledKickoffInput(em, ORG_ID, FLOW_ID, TRIGGER_ID, undefined, SCHEDULED_FOR, TIMEZONE, VERTEX_ID);

      expect(result).toEqual({ fire: false, reason: 'BUDGET_CHECK_UNAVAILABLE' });
      expect(result).not.toEqual({ fire: false, reason: 'OVER_BUDGET' });
    });
  });
});
