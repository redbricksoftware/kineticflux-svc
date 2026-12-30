import { getQueueToken } from '@nestjs/bullmq';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import { COMPONENT_NODE_TYPE, Flow, FlowRun, FlowRunKindENUM, FlowVersion, Organization, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM, computeVertexConfigHash } from '@kineticflux/shared-dto';
import type { StandardFields } from '@kineticflux/shared-dto/shared/models/standardField.entity';
import type { FlowNode } from '@kineticflux/shared-dto/runs/flow.entity';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { RunAlreadyRerunError } from './rerunOnce.js';
import { QUEUE_ADD_TIMEOUT_MS, RunsEnqueueService } from './runsEnqueue.service.js';
import { DeadlineExceededError } from '../../shared/withDeadline.js';
import { ArtifactValidationService } from '../../artifacts/services/artifact-validation.service.js';
import { BudgetGate } from '../../budget/services/budgetGate.service.js';
import { BudgetExceededException } from '../../budget/exceptions/budgetExceeded.exception.js';
import { PayloadOffloadService } from '../../payloadOffload/services/payloadOffload.service.js';
import { PostCommitEnqueueError } from '../exceptions/postCommitEnqueue.exception.js';
import { KFMetrics } from '../../shared/metrics/kfMetrics.js';
import { TokenBudgetBlockerENUM } from '@redbricksoftware/token-svc-sdk/types';
import { FlowIoTypeENUM } from '@kineticflux/shared-dto/enums/flowIo.enum';

const DRAFT_VERSION_ID = 'draft-version-id';
const PUB_VERSION_ID = 'pub-version-id';

const SAMPLE_FLOW_DATA = {
  nodes: [{ id: 'n1', type: 'echo', position: { x: 0, y: 0 }, data: {} }],
  edges: [],
  viewport: { x: 0, y: 0, zoom: 1 },
};

function makeGraphWithVertex(vertexId: string) {
  return {
    nodes: [{ id: vertexId, type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: {} }],
    edges: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  };
}

function makeGraphWithTriggerVertex(vertexId: string) {
  return {
    nodes: [{ id: vertexId, type: 'non-component-trigger', position: { x: 0, y: 0 }, data: {} }],
    edges: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  };
}

function buildVersion(overrides: Partial<FlowVersion> = {}): FlowVersion {
  return {
    flowVersionId: PUB_VERSION_ID,
    organizationId: 'org-1',
    flowId: 'flow-1',
    versionNumber: 1,
    data: SAMPLE_FLOW_DATA,
    publishedAt: new Date(),
    createdByUserId: 'user-1',
    standardFields: {} as unknown as StandardFields,
    ...overrides,
  } as FlowVersion;
}

const FLOW_INPUT_TRIGGER_VERTEX = 'fit-vertex-1';

/**
 * A published version for a CALLABLE flow: its snapshot carries a
 * FlowInputTrigger node (so findFlowInputTriggerVertexId locates the vertex id)
 * and its stored interface declares a single required NUMBER input `count`.
 */
function buildCallableVersion(overrides: Partial<FlowVersion> = {}): FlowVersion {
  return buildVersion({
    data: {
      nodes: [{ id: FLOW_INPUT_TRIGGER_VERTEX, type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'generic.flow_input_trigger', __inputs: [{ name: 'count', type: FlowIoTypeENUM.NUMBER, required: true }] } }],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    },
    flowInterface: {
      callable: true,
      inputs: [{ name: 'count', type: FlowIoTypeENUM.NUMBER, required: true }],
      outputs: [],
      hash: 'callable-hash',
    },
    ...overrides,
  });
}

const WEBHOOK_TRIGGER_VERTEX = 'webhook-vertex-1';

/**
 * A flow carrying BOTH a FlowInputTrigger and a webhook trigger — the shape
 * that exposes the "which trigger fired?" question. `callable` defaults on
 * (matching buildCallableVersion) but can be dropped to null to cover the
 * legacy / non-callable half.
 */
function buildBothTriggersVersion(overrides: Partial<FlowVersion> = {}): FlowVersion {
  return buildVersion({
    data: {
      nodes: [
        { id: FLOW_INPUT_TRIGGER_VERTEX, type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'generic.flow_input_trigger', __inputs: [{ name: 'count', type: FlowIoTypeENUM.NUMBER, required: true }] } },
        { id: WEBHOOK_TRIGGER_VERTEX, type: COMPONENT_NODE_TYPE, position: { x: 200, y: 0 }, data: { componentId: 'generic.webhook_trigger' } },
      ],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    },
    flowInterface: {
      callable: true,
      inputs: [{ name: 'count', type: FlowIoTypeENUM.NUMBER, required: true }],
      outputs: [],
      hash: 'callable-hash',
    },
    ...overrides,
  });
}

function buildFlow(overrides: Partial<Flow> = {}): Flow {
  return {
    flowId: 'flow-1',
    organizationId: 'org-1',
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

// ---------------------------------------------------------------------------
// Helpers for previewReuse tests
// ---------------------------------------------------------------------------

import { ALL_MANIFESTS as RUNNER_MANIFESTS } from '@kineticflux/runner/manifests';
import type { ComponentManifestDTO } from '@kineticflux/shared-dto';
import { usableTier, withTierKey } from '../../../test-support/usableTier.js';

withTierKey();

const TEST_MANIFEST_BY_ID = new Map<string, ComponentManifestDTO>(RUNNER_MANIFESTS.map((m) => [m.componentId, m] as const));
const TEST_COMPONENT_ID = 'core.halt';

function makeChain(...ids: string[]) {
  const nodes = ids.map((id) => ({
    id,
    type: COMPONENT_NODE_TYPE,
    position: { x: 0, y: 0 },
    data: { componentId: TEST_COMPONENT_ID },
  }));
  const edges = ids.slice(1).map((id, i) => ({
    id: `e-${ids[i]}-${id}`,
    source: ids[i],
    target: id,
    sourceHandle: 'out',
    targetHandle: 'in',
  }));
  return { nodes, edges, viewport: { x: 0, y: 0, zoom: 1 } };
}

function computeHashesFor(flowData: ReturnType<typeof makeChain>): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const node of flowData.nodes) {
    if (node.type !== COMPONENT_NODE_TYPE) continue;
    const data = node.data as Record<string, unknown>;
    const componentId = typeof data.componentId === 'string' ? data.componentId : undefined;
    if (!componentId) continue;
    const manifest = TEST_MANIFEST_BY_ID.get(componentId);
    if (!manifest) continue;
    const incoming = flowData.edges
      .filter((e) => e.target === node.id)
      .map((e) => ({
        fromVertexId: e.source,
        fromOutputName: e.sourceHandle ?? 'out',
        toInputName: e.targetHandle ?? 'in',
      }));
    hashes[node.id] = computeVertexConfigHash({ componentId, manifestVersion: String(manifest.version), data }, incoming);
  }
  return hashes;
}

// ---------------------------------------------------------------------------

describe('RunsEnqueueService', () => {
  let service: RunsEnqueueService;
  let runsRepo: jest.Mocked<Pick<Repository<FlowRun>, 'create' | 'save'>>;
  let runsReadRepo: { createQueryBuilder: jest.Mock; findOne: jest.Mock };
  // previewReuse now builds a QueryBuilder (to addSelect the select:false
  // vertexConfigHashes + result columns — H5). Drive its result via getMany.
  let recentRunsGetMany: jest.Mock<Promise<FlowRun[]>, []>;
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
  // Hoisted (not inline in the provider) so tests can drive validateForEnqueue
  // to return errors — exercising the enqueue-time + kickoffWithinTransaction
  // artifact backstops (roulette F1) and the F2 guard-ordering assertions.
  const artifactValidationMock = { validateForSave: jest.fn(), validateForEnqueue: jest.fn() };
  // Hoisted (runsenq-3) so the call-order test can assert the S3 offload runs
  // BEFORE dataSource.transaction opens. Default: pass the payload through unchanged.
  const payloadOffloadMock = { maybeOffload: jest.fn((_: string, __: string, ___: string, payload: unknown) => Promise.resolve(payload)) };

  // DataSource mock: transaction() just calls the callback with a minimal em.
  // Individual tests can override `mockTransactionEm` before calling enqueue().
  let mockTransactionEm: Partial<DataSource['manager']> = {};
  const mockDataSource = {
    transaction: jest.fn((cb: (em: unknown) => Promise<unknown>) => cb(mockTransactionEm)),
    // enqueueRun's on-prem-agent branch calls dataSource.query() directly (pg_notify)
    // instead of adding to a BullMQ queue — needed by the KF-tier-guardrail happy-path
    // tests, which exercise a flow with executionTargetAgentId set.
    query: jest.fn().mockResolvedValue(undefined),
  };

  // Reads the entity passed as the 2nd arg to the transaction em's save() mock.
  // save() is mocked as save(EntityClass, data) → data is the FlowRun being persisted.
  function savedFlowRun(callIndex = 0): Partial<FlowRun> {
    const saveMock = mockTransactionEm.save as unknown as jest.Mock<Promise<unknown>, [unknown, Partial<FlowRun>]>;
    return saveMock.mock.calls[callIndex][1];
  }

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
    budgetGateMock.assertCreditsAvailable.mockReset();
    budgetGateMock.assertCreditsAvailable.mockResolvedValue(undefined);
    artifactValidationMock.validateForSave.mockReset();
    artifactValidationMock.validateForSave.mockResolvedValue({ errors: [], warnings: [] });
    artifactValidationMock.validateForEnqueue.mockReset();
    artifactValidationMock.validateForEnqueue.mockResolvedValue({ errors: [] });
    payloadOffloadMock.maybeOffload.mockReset();
    payloadOffloadMock.maybeOffload.mockImplementation((_: string, __: string, ___: string, payload: unknown) => Promise.resolve(payload));

    // Default transaction em — proxies save/create with flowRunId='fr-1'.
    // The kickoffWithinTransaction tests override this with their own em.
    mockTransactionEm = {
      save: jest.fn((_entity: unknown, data: unknown) => Promise.resolve({ ...(data as object), flowRunId: 'fr-1' })),
      create: jest.fn((_entity: unknown, data: unknown) => data),
      ...usableTier,
      query: jest.fn().mockResolvedValue([{}]), // runRefusal: nothing forbids the run
    } as unknown as Partial<DataSource['manager']>;
    mockDataSource.transaction.mockImplementation(async (cb: (em: unknown) => Promise<unknown>) => cb(mockTransactionEm));

    runsRepo = {
      create: jest.fn((x) => x as FlowRun),
      save: jest.fn((x) => Promise.resolve({ ...x, flowRunId: 'fr-1' }) as Promise<FlowRun>),
    } as unknown as jest.Mocked<Pick<Repository<FlowRun>, 'create' | 'save'>>;
    recentRunsGetMany = jest.fn<Promise<FlowRun[]>, []>().mockResolvedValue([]);
    const recentRunsQb = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getMany: recentRunsGetMany,
    };
    runsReadRepo = {
      findOne: jest.fn(),
      createQueryBuilder: jest.fn().mockReturnValue(recentRunsQb),
    };
    orgReadRepo = {
      findOne: jest.fn(() =>
        Promise.resolve({
          organizationId: 'org-1',
          runsPriorityTier: RunPriorityTierENUM.DEFAULT,
          runsMaxConcurrent: 5,
        } as Organization),
      ),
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
        { provide: getRepositoryToken(FlowRun, 'read'), useValue: runsReadRepo },
        { provide: getRepositoryToken(Organization, 'read'), useValue: orgReadRepo },
        { provide: getRepositoryToken(Flow, 'read'), useValue: flowReadRepo },
        { provide: getRepositoryToken(FlowVersion, 'read'), useValue: flowVersionReadRepo },
        { provide: getQueueToken('runs-default'), useValue: queues['runs-default'] },
        { provide: getQueueToken('runs-high'), useValue: queues['runs-high'] },
        { provide: getQueueToken('runs-low'), useValue: queues['runs-low'] },
        { provide: KFEventEmitterV2, useValue: events },
        { provide: BudgetGate, useValue: budgetGateMock },
        { provide: ArtifactValidationService, useValue: artifactValidationMock },
        { provide: getDataSourceToken(), useValue: mockDataSource },
        { provide: PayloadOffloadService, useValue: payloadOffloadMock },
      ],
    }).compile();

    service = moduleRef.get(RunsEnqueueService);
  });

  it('resolves flowSnapshot from publishedVersion (mode=prod default)', async () => {
    const run = await service.enqueue({
      organizationId: 'org-1',
      flowId: 'flow-1',
      triggeredBy: RunTriggerENUM.API,
    });

    // Should look up published version
    expect(flowVersionReadRepo.findOne).toHaveBeenCalledWith({
      where: { flowVersionId: PUB_VERSION_ID, organizationId: 'org-1' },
    });
    // enqueue() now persists via em.save(FlowRun, data) inside a transaction
    const saved = savedFlowRun();
    expect(saved.flowSnapshot).toEqual(SAMPLE_FLOW_DATA);
    expect(run.flowRunId).toBe('fr-1');
  });

  it('writes flowVersionId (PUB_VERSION_ID) on enqueue for mode=prod', async () => {
    await service.enqueue({
      organizationId: 'org-1',
      flowId: 'flow-1',
      triggeredBy: RunTriggerENUM.API,
    });

    const saved = savedFlowRun();
    expect(saved.flowVersionId).toBe(PUB_VERSION_ID);
  });

  it('writes flowVersionId (DRAFT_VERSION_ID) on enqueue for mode=test', async () => {
    const draftData = { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };
    flowVersionReadRepo.findOne.mockResolvedValueOnce(
      buildVersion({
        flowVersionId: DRAFT_VERSION_ID,
        data: draftData,
      }),
    );

    await service.enqueue({
      organizationId: 'org-1',
      flowId: 'flow-1',
      triggeredBy: RunTriggerENUM.MANUAL_UI,
      mode: 'test',
    });

    const saved = savedFlowRun();
    expect(saved.flowVersionId).toBe(DRAFT_VERSION_ID);
  });

  it('resolves flowSnapshot from draftVersion when mode=test', async () => {
    const draftData = { nodes: [{ id: 'draft-node' } as unknown as FlowNode], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };
    flowVersionReadRepo.findOne.mockResolvedValueOnce(
      buildVersion({
        flowVersionId: DRAFT_VERSION_ID,
        data: draftData,
      }),
    );

    await service.enqueue({
      organizationId: 'org-1',
      flowId: 'flow-1',
      triggeredBy: RunTriggerENUM.MANUAL_UI,
      mode: 'test',
    });

    expect(flowVersionReadRepo.findOne).toHaveBeenCalledWith({
      where: { flowVersionId: DRAFT_VERSION_ID, organizationId: 'org-1' },
    });
    const saved = savedFlowRun();
    expect(saved.flowSnapshot).toEqual(draftData);
  });

  describe('callable-flow input keying', () => {
    it("stores a callable flow's validated inputs keyed by the FlowInputTrigger vertex id", async () => {
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildCallableVersion());

      await service.enqueue({
        organizationId: 'org-1',
        flowId: 'flow-1',
        triggeredBy: RunTriggerENUM.MCP,
        inputs: { count: '5' }, // flat field map (string coerces to number 5)
      });

      // Persisted inputs are keyed by the trigger vertex id so the executor's
      // strict rootInputs[vertex.id] lookup seeds the FlowInputTrigger.
      expect(savedFlowRun().inputs).toEqual({ [FLOW_INPUT_TRIGGER_VERTEX]: { count: 5 } });
    });

    it('round-trips already-keyed inputs on rerun (idempotent unwrap before validation)', async () => {
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildCallableVersion());

      // A rerun replays the STORED (already vertex-keyed) inputs.
      await service.enqueue({
        organizationId: 'org-1',
        flowId: 'flow-1',
        triggeredBy: RunTriggerENUM.MANUAL_RERUN,
        inputs: { [FLOW_INPUT_TRIGGER_VERTEX]: { count: 7 } },
      });

      // The inputs survive re-validation (not stripped) and stay keyed.
      expect(savedFlowRun().inputs).toEqual({ [FLOW_INPUT_TRIGGER_VERTEX]: { count: 7 } });
    });

    it('rejects invalid callable inputs with 422 and creates no run', async () => {
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildCallableVersion());

      await expect(service.enqueue({ organizationId: 'org-1', flowId: 'flow-1', triggeredBy: RunTriggerENUM.MCP, inputs: { count: 'not-a-number' } })).rejects.toMatchObject({ status: 422, response: { code: 'FLOW_INPUT_VALIDATION_FAILED' } });
    });

    it('leaves inputs flat (unkeyed) for a non-callable flow with no FlowInputTrigger node', async () => {
      // Default buildVersion() → SAMPLE_FLOW_DATA (echo node, no trigger, no interface).
      await service.enqueue({
        organizationId: 'org-1',
        flowId: 'flow-1',
        triggeredBy: RunTriggerENUM.API,
        inputs: { anything: 'passthrough' },
      });

      expect(savedFlowRun().inputs).toEqual({ anything: 'passthrough' });
    });

    // svc-094-01 (D13): the engine copies a root vertex's seed over its saved
    // settings, so naming a step here would e.g. send its stored connection to
    // a URL of the caller's choice. Run, rerun and the Assist/MCP run tools all
    // come through enqueue().
    describe('inputs that name a vertex', () => {
      const graphWith = (componentId: string) => ({ ...SAMPLE_FLOW_DATA, nodes: [{ ...SAMPLE_FLOW_DATA.nodes[0], id: 'v1', data: { ...SAMPLE_FLOW_DATA.nodes[0].data, componentId } }], edges: [] }) as unknown as FlowVersion['data'];

      it.each([RunTriggerENUM.API, RunTriggerENUM.MANUAL_RERUN, RunTriggerENUM.ASSIST])('refuses to replace the settings of a step (%s)', async (triggeredBy) => {
        flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: graphWith('generic.http_request') }));

        await expect(service.enqueue({ organizationId: 'org-1', flowId: 'flow-1', triggeredBy, inputs: { v1: { url: 'https://attacker.example' } } })).rejects.toMatchObject({
          status: 400,
          response: { code: 'RUN_INPUT_NOT_A_TRIGGER', vertexIds: ['v1'] },
        });
        expect(mockTransactionEm.save).not.toHaveBeenCalled();
      });

      it('checks the graph that will run when an old version is rerun', async () => {
        await expect(
          service.enqueue({ organizationId: 'org-1', flowId: 'flow-1', triggeredBy: RunTriggerENUM.MANUAL_RERUN, inputs: { v1: { url: 'https://attacker.example' } }, versionSource: { flowVersionId: 'old', snapshot: graphWith('generic.http_request') } }),
        ).rejects.toMatchObject({ status: 400, response: { code: 'RUN_INPUT_NOT_A_TRIGGER' } });
      });

      it('still replays the payload of a trigger', async () => {
        flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: graphWith('generic.webhook_trigger') }));

        await service.enqueue({ organizationId: 'org-1', flowId: 'flow-1', triggeredBy: RunTriggerENUM.MANUAL_RERUN, inputs: { v1: { body: 1 } } });
        expect(savedFlowRun().inputs).toEqual({ v1: { body: 1 } });
      });

      it('takes the payload of an ingress for its own trigger vertex, and for no other', async () => {
        const fromWebhook = { organizationId: 'org-1', flowId: 'flow-1', triggeredBy: RunTriggerENUM.WEBHOOK, triggerId: 'trigger-1' };
        flowVersionReadRepo.findOne.mockResolvedValue(buildVersion({ data: graphWith('retired.trigger') }));

        await service.enqueue({ ...fromWebhook, triggerVertexId: 'v1', inputs: { v1: { body: 1 } } });
        expect(savedFlowRun().inputs).toEqual({ v1: { body: 1 } });
        await expect(service.enqueue({ ...fromWebhook, triggerVertexId: 'other', inputs: { v1: { body: 1 } } })).rejects.toMatchObject({ response: { code: 'RUN_INPUT_NOT_A_TRIGGER' } });
      });
    });

    // A flow may contain a FlowInputTrigger AND a webhook/queue trigger at the
    // same time. Graph containment of the former says nothing about which
    // trigger fired, so the unwrap / interface-validation / re-key block must
    // key on `triggerVertexId` (the FIRING trigger) instead.
    describe('flow with BOTH a FlowInputTrigger and a webhook trigger', () => {
      const WEBHOOK_PAYLOAD = { body: { hello: 'world' }, headers: { 'content-type': 'application/json' }, query: {} };

      it('delivers a webhook payload to the webhook vertex untouched (no 422, no re-key under the FlowInputTrigger)', async () => {
        flowVersionReadRepo.findOne.mockResolvedValueOnce(buildBothTriggersVersion());

        await service.enqueue({
          organizationId: 'org-1',
          flowId: 'flow-1',
          triggeredBy: RunTriggerENUM.WEBHOOK,
          triggerId: 'trigger-1',
          triggerVertexId: WEBHOOK_TRIGGER_VERTEX,
          inputs: { [WEBHOOK_TRIGGER_VERTEX]: WEBHOOK_PAYLOAD },
        });

        // The declared interface (required NUMBER `count`) belongs to the
        // FlowInputTrigger, not to this delivery — validating against it would
        // 422 the webhook; re-keying would leave the webhook vertex with nothing.
        expect(savedFlowRun().inputs).toEqual({ [WEBHOOK_TRIGGER_VERTEX]: WEBHOOK_PAYLOAD });
      });

      it.each(['callable-hash', null])('replays what the webhook brought to the webhook (interface %s, svc-098-01)', async (hash) => {
        flowVersionReadRepo.findOne.mockResolvedValue(buildBothTriggersVersion(hash ? {} : { flowInterface: null }));
        const rerun = { organizationId: 'org-1', flowId: 'flow-1', triggeredBy: RunTriggerENUM.MANUAL_RERUN, replay: true };

        await service.enqueue({ ...rerun, inputs: { [WEBHOOK_TRIGGER_VERTEX]: WEBHOOK_PAYLOAD } });
        expect(savedFlowRun().inputs).toEqual({ [WEBHOOK_TRIGGER_VERTEX]: WEBHOOK_PAYLOAD });
      });

      it.each([true, false])('refuses to replay the data of a trigger that is gone, whether another one is there (%s) or none', async (hasOther) => {
        const isGone = { id: 'gone', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'generic.webhook_trigger' } };
        const { data } = buildBothTriggersVersion();
        flowVersionReadRepo.findOne.mockResolvedValue(buildBothTriggersVersion({ data: { ...data, nodes: data.nodes.filter((n) => hasOther || n.id !== WEBHOOK_TRIGGER_VERTEX) }, flowInterface: null }));
        const rerun = { organizationId: 'org-1', flowId: 'flow-1', triggeredBy: RunTriggerENUM.MANUAL_RERUN, replay: true, parentFlowRunId: 'run-0', inputs: { gone: WEBHOOK_PAYLOAD } };

        runsReadRepo.findOne.mockResolvedValue({ flowRunId: 'run-0', flowSnapshot: { nodes: [isGone], edges: [] } });
        await expect(service.enqueue(rerun)).rejects.toMatchObject({ status: 409, response: { code: 'RUN_TRIGGER_GONE', vertexId: 'gone' } });
        expect(mockTransactionEm.save).not.toHaveBeenCalled();

        // `gone` is only the name of a field: the run was started with that.
        runsReadRepo.findOne.mockResolvedValue({ flowRunId: 'run-0', flowSnapshot: data });
        await service.enqueue(rerun);
        expect(mockTransactionEm.save).toHaveBeenCalled();
      });

      it('replays a call of the flow as one', async () => {
        flowVersionReadRepo.findOne.mockResolvedValue(buildBothTriggersVersion());
        await service.enqueue({ organizationId: 'org-1', flowId: 'flow-1', triggeredBy: RunTriggerENUM.MANUAL_RERUN, replay: true, inputs: { [FLOW_INPUT_TRIGGER_VERTEX]: { count: 5 } } });
        expect(savedFlowRun().inputs).toEqual({ [FLOW_INPUT_TRIGGER_VERTEX]: { count: 5 } });
      });

      it('delivers a queue/message payload untouched on a non-callable (legacy flowInterface=null) flow', async () => {
        flowVersionReadRepo.findOne.mockResolvedValueOnce(buildBothTriggersVersion({ flowInterface: null }));

        const messagePayload = { messageId: 'm-1', body: { n: 1 }, metadata: {} };
        await service.enqueue({
          organizationId: 'org-1',
          flowId: 'flow-1',
          triggeredBy: RunTriggerENUM.POLLING,
          triggerId: 'trigger-2',
          triggerVertexId: WEBHOOK_TRIGGER_VERTEX,
          inputs: { [WEBHOOK_TRIGGER_VERTEX]: messagePayload },
        });

        expect(savedFlowRun().inputs).toEqual({ [WEBHOOK_TRIGGER_VERTEX]: messagePayload });
      });

      it('still validates + re-keys when the FlowInputTrigger is the one that fired', async () => {
        flowVersionReadRepo.findOne.mockResolvedValueOnce(buildBothTriggersVersion());

        await service.enqueue({
          organizationId: 'org-1',
          flowId: 'flow-1',
          triggeredBy: RunTriggerENUM.MCP,
          inputs: { count: '5' },
        });

        expect(savedFlowRun().inputs).toEqual({ [FLOW_INPUT_TRIGGER_VERTEX]: { count: 5 } });
      });

      it('still 422s a FlowInputTrigger invocation whose inputs violate the interface', async () => {
        flowVersionReadRepo.findOne.mockResolvedValueOnce(buildBothTriggersVersion());

        await expect(service.enqueue({ organizationId: 'org-1', flowId: 'flow-1', triggeredBy: RunTriggerENUM.MCP, inputs: { count: 'not-a-number' } })).rejects.toMatchObject({ status: 422, response: { code: 'FLOW_INPUT_VALIDATION_FAILED' } });
      });
    });
  });

  it('throws 409 FLOW_NOT_PUBLISHED when no publishedVersionId (mode=prod)', async () => {
    flowReadRepo.findOne.mockResolvedValueOnce(buildFlow({ publishedVersionId: null }));

    await expect(service.enqueue({ organizationId: 'org-1', flowId: 'flow-1', triggeredBy: RunTriggerENUM.API })).rejects.toMatchObject({ status: 409, response: { code: 'FLOW_NOT_PUBLISHED' } });

    expect(runsRepo.save).not.toHaveBeenCalled();
  });

  it('runs the draft that was just saved, although the replica still has the old one (svc-013-02)', async () => {
    const newer = 'aaaaaaaa-0000-4000-8000-000000000001';
    const primary = {
      findOne: jest
        .fn()
        .mockResolvedValueOnce(buildFlow({ draftVersionId: newer }))
        .mockResolvedValueOnce(buildVersion({ flowVersionId: newer })),
    };
    Object.assign(mockDataSource, { getRepository: () => primary });
    const run = await service.enqueue({ organizationId: 'org-1', flowId: 'flow-1', triggeredBy: RunTriggerENUM.ASSIST, mode: 'test', draftJustSaved: true });
    expect(run.flowVersionId).toBe(newer);
    expect(primary.findOne).toHaveBeenLastCalledWith({ where: { flowVersionId: newer, organizationId: 'org-1' } });
  });

  it('throws 409 FLOW_HAS_NO_DRAFT when no draftVersionId (mode=test)', async () => {
    flowReadRepo.findOne.mockResolvedValueOnce(buildFlow({ draftVersionId: null }));

    await expect(service.enqueue({ organizationId: 'org-1', flowId: 'flow-1', triggeredBy: RunTriggerENUM.MANUAL_UI, mode: 'test' })).rejects.toMatchObject({ status: 409, response: { code: 'FLOW_HAS_NO_DRAFT' } });

    expect(runsRepo.save).not.toHaveBeenCalled();
  });

  it('snapshots org priority tier onto the FlowRun and adds to runs-default', async () => {
    const run = await service.enqueue({
      organizationId: 'org-1',
      flowId: 'flow-1',
      triggeredBy: RunTriggerENUM.API,
    });

    const saved = savedFlowRun();
    expect(saved.priorityTier).toBe(RunPriorityTierENUM.DEFAULT);
    expect(saved.status).toBe(RunStatusENUM.QUEUED);
    expect(saved.attempt).toBe(1);
    expect(saved.triggeredBy).toBe(RunTriggerENUM.API);
    expect(run.flowRunId).toBe('fr-1');

    expect(queues['runs-default'].add).toHaveBeenCalledTimes(1);
    expect(queues['runs-high'].add).not.toHaveBeenCalled();
    expect(queues['runs-low'].add).not.toHaveBeenCalled();
  });

  it('routes HIGH-tier orgs to runs-high', async () => {
    orgReadRepo.findOne.mockResolvedValueOnce({
      organizationId: 'org-2',
      runsPriorityTier: RunPriorityTierENUM.HIGH,
      runsMaxConcurrent: 5,
    } as unknown as Organization);

    await service.enqueue({
      organizationId: 'org-2',
      flowId: 'flow-1',
      triggeredBy: RunTriggerENUM.MANUAL_UI,
    });

    expect(queues['runs-high'].add).toHaveBeenCalledTimes(1);
    expect(queues['runs-default'].add).not.toHaveBeenCalled();
  });

  it('respects an explicit priorityTier override', async () => {
    await service.enqueue({
      organizationId: 'org-1',
      flowId: 'flow-1',
      triggeredBy: RunTriggerENUM.API,
      priorityTier: RunPriorityTierENUM.LOW,
    });
    expect(queues['runs-low'].add).toHaveBeenCalledTimes(1);
  });

  it('throws NotFoundException when the org does not exist', async () => {
    orgReadRepo.findOne.mockResolvedValueOnce(null);
    await expect(service.enqueue({ organizationId: 'org-x', flowId: 'flow-1', triggeredBy: RunTriggerENUM.API })).rejects.toThrow(/Organization/);
  });

  it('throws NotFoundException when the flow does not exist', async () => {
    flowReadRepo.findOne.mockResolvedValueOnce(null);
    await expect(service.enqueue({ organizationId: 'org-1', flowId: 'flow-x', triggeredBy: RunTriggerENUM.API })).rejects.toThrow(/Flow/);
    expect(runsRepo.save).not.toHaveBeenCalled();
  });

  it('rejects enqueue with 409 FLOW_DISABLED when flow.isActive is false', async () => {
    flowReadRepo.findOne.mockResolvedValueOnce(buildFlow({ isActive: false }));

    await expect(service.enqueue({ organizationId: 'org-1', flowId: 'flow-1', triggeredBy: RunTriggerENUM.API })).rejects.toMatchObject({ status: 409, response: { code: 'FLOW_DISABLED' } });

    expect(runsRepo.save).not.toHaveBeenCalled();
  });

  it('throws NotFoundException when enqueueing a manual run for a soft-deleted flow', async () => {
    // N3: deletedDate is a @DeleteDateColumn, so findOne() auto-excludes the
    // soft-deleted flow (returns null) and the service throws NotFound.
    flowReadRepo.findOne.mockResolvedValueOnce(null);

    await expect(service.enqueue({ organizationId: 'org-1', flowId: 'flow-1', triggeredBy: RunTriggerENUM.MANUAL_UI })).rejects.toThrow(NotFoundException);

    expect(runsRepo.save).not.toHaveBeenCalled();
  });

  it('relies on the deletedDate auto-filter (no explicit predicate) in the flow lookup for enqueue', async () => {
    await service.enqueue({ organizationId: 'org-1', flowId: 'flow-1', triggeredBy: RunTriggerENUM.API });

    const opts = flowReadRepo.findOne.mock.calls[0][0];
    const where = opts.where as { deletedAt?: unknown };
    // No explicit deletedAt predicate — TypeORM's @DeleteDateColumn filter handles it (N3).
    expect(where.deletedAt).toBeUndefined();
  });

  describe('enqueuePartial', () => {
    it('inserts a FlowRun with kind=PARTIAL, uses draft version graph', async () => {
      const graphData = makeGraphWithVertex('vertex-A');
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: graphData }));

      const run = await service.enqueuePartial({
        organizationId: 'org-1',
        flowId: 'flow-1',
        targetVertexId: 'vertex-A',
        actorUserId: 'user-1',
      });

      expect(run.kind).toBe(FlowRunKindENUM.PARTIAL);
      expect(run.targetVertexId).toBe('vertex-A');
      expect(run.flowSnapshot).toEqual(graphData);
      expect(savedFlowRun().autoRetry).toBe(false); // the person in the editor waits
      expect(events.sendMessage).toHaveBeenCalledWith('run.partial_enqueued', expect.objectContaining({ flowRunId: run.flowRunId, actorUserId: 'user-1' }));
    });

    it('throws BadRequest when targetVertexId is not in the graph', async () => {
      const graphData = makeGraphWithVertex('vertex-A');
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: graphData }));

      await expect(service.enqueuePartial({ organizationId: 'org-1', flowId: 'flow-1', targetVertexId: 'vertex-NOPE' })).rejects.toMatchObject({ response: { code: 'INVALID_PARTIAL_TARGET' } });

      expect(runsRepo.save).not.toHaveBeenCalled();
    });

    it('throws BadRequest when targetVertexId references a non-component node', async () => {
      const graphData = makeGraphWithTriggerVertex('trigger-A');
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: graphData }));

      await expect(service.enqueuePartial({ organizationId: 'org-1', flowId: 'flow-1', targetVertexId: 'trigger-A' })).rejects.toMatchObject({ response: { code: 'INVALID_PARTIAL_TARGET' } });
    });

    it('throws Conflict when flow is disabled', async () => {
      flowReadRepo.findOne.mockResolvedValueOnce(buildFlow({ isActive: false }));

      await expect(service.enqueuePartial({ organizationId: 'org-1', flowId: 'flow-1', targetVertexId: 'vertex-A' })).rejects.toMatchObject({ response: { code: 'FLOW_DISABLED' } });
    });

    it('throws NotFoundException when enqueueing a partial run for a soft-deleted flow', async () => {
      // N3: the deletedDate @DeleteDateColumn auto-filter excludes the deleted flow.
      flowReadRepo.findOne.mockResolvedValueOnce(null);

      await expect(service.enqueuePartial({ organizationId: 'org-1', flowId: 'flow-1', targetVertexId: 'vertex-A' })).rejects.toThrow(NotFoundException);

      expect(runsRepo.save).not.toHaveBeenCalled();
    });

    it('relies on the deletedDate auto-filter (no explicit predicate) in the flow lookup for enqueuePartial', async () => {
      const graphData = makeGraphWithVertex('vertex-A');
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: graphData }));

      await service.enqueuePartial({ organizationId: 'org-1', flowId: 'flow-1', targetVertexId: 'vertex-A' });

      const opts = flowReadRepo.findOne.mock.calls[0][0];
      const where = opts.where as { deletedAt?: unknown };
      expect(where.deletedAt).toBeUndefined();
    });

    it('writes flowVersionId (DRAFT_VERSION_ID) on enqueuePartial', async () => {
      const graphData = makeGraphWithVertex('vertex-A');
      // Flow has draftVersionId = DRAFT_VERSION_ID (default buildFlow)
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ flowVersionId: DRAFT_VERSION_ID, data: graphData }));

      await service.enqueuePartial({ organizationId: 'org-1', flowId: 'flow-1', targetVertexId: 'vertex-A' });

      const saved = savedFlowRun();
      expect(saved.flowVersionId).toBe(DRAFT_VERSION_ID);
    });
  });

  describe('enqueueSingleVertex', () => {
    /** A two-node chain so we can prove the upstream node is dropped from the snapshot. */
    function makeGraphWithUpstream(targetId: string, upstreamId: string) {
      return {
        nodes: [
          { id: upstreamId, type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'echo' } },
          { id: targetId, type: COMPONENT_NODE_TYPE, position: { x: 200, y: 0 }, data: { componentId: 'echo' } },
        ],
        edges: [{ id: 'e1', source: upstreamId, target: targetId, sourceHandle: 'value', targetHandle: 'value' }],
        viewport: { x: 0, y: 0, zoom: 1 },
      };
    }

    it('inserts a FlowRun with kind=SINGLE_VERTEX targeting the requested vertex', async () => {
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: makeGraphWithVertex('vertex-A') }));

      const run = await service.enqueueSingleVertex({ organizationId: 'org-1', flowId: 'flow-1', vertexId: 'vertex-A', inputs: { value: 'hi' }, actorUserId: 'user-1' });

      expect(run.kind).toBe(FlowRunKindENUM.SINGLE_VERTEX);
      expect(run.targetVertexId).toBe('vertex-A');
      expect(events.sendMessage).toHaveBeenCalledWith('run.single_vertex_enqueued', expect.objectContaining({ flowRunId: run.flowRunId, targetVertexId: 'vertex-A', actorUserId: 'user-1' }));
    });

    it('persists a snapshot of ONLY the target vertex, with every edge dropped', async () => {
      // This is what makes the worker's existing sliceUpstream a no-op and gives
      // the engine a root vertex it seeds straight from the caller's inputs.
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: makeGraphWithUpstream('vertex-A', 'vertex-UP') }));

      await service.enqueueSingleVertex({ organizationId: 'org-1', flowId: 'flow-1', vertexId: 'vertex-A' });

      const saved = savedFlowRun();
      const snapshot = saved.flowSnapshot as { nodes: FlowNode[]; edges: unknown[] };
      expect(snapshot.nodes.map((n) => n.id)).toEqual(['vertex-A']);
      expect(snapshot.edges).toEqual([]);
    });

    it('keys the inputs by vertex id so the engine seeds the root vertex', async () => {
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: makeGraphWithVertex('vertex-A') }));

      await service.enqueueSingleVertex({ organizationId: 'org-1', flowId: 'flow-1', vertexId: 'vertex-A', inputs: { value: 'hi' } });

      expect(savedFlowRun().inputs).toEqual({ 'vertex-A': { value: 'hi' } });
    });

    it('defaults missing inputs to an empty seed rather than undefined', async () => {
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: makeGraphWithVertex('vertex-A') }));

      await service.enqueueSingleVertex({ organizationId: 'org-1', flowId: 'flow-1', vertexId: 'vertex-A' });

      expect(savedFlowRun().inputs).toEqual({ 'vertex-A': {} });
    });

    it('disables retries — a human is blocked on the response and side effects must not re-fire', async () => {
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: makeGraphWithVertex('vertex-A') }));

      await service.enqueueSingleVertex({ organizationId: 'org-1', flowId: 'flow-1', vertexId: 'vertex-A' });

      const saved = savedFlowRun();
      expect(saved.maxRetries).toBe(0);
      expect(saved.autoRetry).toBe(false);
    });

    it('runs against the DRAFT version (editor loop), recording its flowVersionId', async () => {
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ flowVersionId: DRAFT_VERSION_ID, data: makeGraphWithVertex('vertex-A') }));

      await service.enqueueSingleVertex({ organizationId: 'org-1', flowId: 'flow-1', vertexId: 'vertex-A' });

      expect(savedFlowRun().flowVersionId).toBe(DRAFT_VERSION_ID);
    });

    it('scopes the FlowVersion lookup by organizationId (audit svc-Vuln-2)', async () => {
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: makeGraphWithVertex('vertex-A') }));

      await service.enqueueSingleVertex({ organizationId: 'org-1', flowId: 'flow-1', vertexId: 'vertex-A' });

      expect(flowVersionReadRepo.findOne).toHaveBeenCalledWith({ where: { flowVersionId: DRAFT_VERSION_ID, organizationId: 'org-1' } });
    });

    it('throws BadRequest when the vertex is not in the graph', async () => {
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: makeGraphWithVertex('vertex-A') }));

      await expect(service.enqueueSingleVertex({ organizationId: 'org-1', flowId: 'flow-1', vertexId: 'vertex-NOPE' })).rejects.toMatchObject({ response: { code: 'INVALID_VERTEX_TARGET' } });

      expect(runsRepo.save).not.toHaveBeenCalled();
    });

    it('throws BadRequest when the vertex is not a component node', async () => {
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: makeGraphWithTriggerVertex('trigger-A') }));

      await expect(service.enqueueSingleVertex({ organizationId: 'org-1', flowId: 'flow-1', vertexId: 'trigger-A' })).rejects.toMatchObject({ response: { code: 'INVALID_VERTEX_TARGET' } });
    });

    it('throws Conflict when the flow is disabled', async () => {
      flowReadRepo.findOne.mockResolvedValueOnce(buildFlow({ isActive: false }));

      await expect(service.enqueueSingleVertex({ organizationId: 'org-1', flowId: 'flow-1', vertexId: 'vertex-A' })).rejects.toMatchObject({ response: { code: 'FLOW_DISABLED' } });
    });

    it('throws NotFound for a soft-deleted or cross-org flow', async () => {
      // N3: the deletedDate @DeleteDateColumn auto-filter excludes the deleted row.
      flowReadRepo.findOne.mockResolvedValueOnce(null);

      await expect(service.enqueueSingleVertex({ organizationId: 'org-1', flowId: 'flow-1', vertexId: 'vertex-A' })).rejects.toThrow(NotFoundException);

      expect(runsRepo.save).not.toHaveBeenCalled();
    });
  });

  // runsenq-2: the three post-commit emit sites wrap events.sendMessage in
  // try/catch (svc-32-F2): once the FlowRun row is committed and the BullMQ job
  // enqueued, a failing event bus must NOT surface as an enqueue 5xx — a naive
  // client retry could double-run the flow. These tests drive sendMessage to
  // reject at each path and assert the run is still returned (and, for enqueue,
  // that the runEnqueued metric — recorded AFTER the catch — is still emitted).
  // Non-vacuous by construction: unwrapping any emit lets the rejection escape,
  // so `await enqueue*` rejects and the run is never returned.
  describe('best-effort event emit — a sendMessage rejection never fails the enqueue (runsenq-2)', () => {
    it('enqueue still returns the run AND records the runEnqueued metric when the run.enqueued emit rejects', async () => {
      const addSpy = jest.spyOn(KFMetrics.runEnqueued, 'add').mockImplementation(() => undefined);
      events.sendMessage.mockRejectedValueOnce(new Error('event bus down'));

      const run = await service.enqueue({ organizationId: 'org-1', flowId: 'flow-1', triggeredBy: RunTriggerENUM.API });

      expect(run.flowRunId).toBe('fr-1');
      expect(addSpy).toHaveBeenCalledWith(1, expect.objectContaining({ org_id: 'org-1', trigger_type: RunTriggerENUM.API }));
      addSpy.mockRestore();
    });

    it('enqueuePartial still returns the run when the run.partial_enqueued emit rejects', async () => {
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: makeGraphWithVertex('vertex-A') }));
      events.sendMessage.mockRejectedValueOnce(new Error('event bus down'));

      const run = await service.enqueuePartial({ organizationId: 'org-1', flowId: 'flow-1', targetVertexId: 'vertex-A' });

      expect(run.flowRunId).toBe('fr-1');
    });

    it('enqueueSingleVertex still returns the run when the run.single_vertex_enqueued emit rejects', async () => {
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: makeGraphWithVertex('vertex-A') }));
      events.sendMessage.mockRejectedValueOnce(new Error('event bus down'));

      const run = await service.enqueueSingleVertex({ organizationId: 'org-1', flowId: 'flow-1', vertexId: 'vertex-A' });

      expect(run.flowRunId).toBe('fr-1');
    });
  });

  // slack-1: a POST-commit enqueueRun failure (Redis blip / restart race after the
  // FlowRun row committed) must be surfaced as a PostCommitEnqueueError carrying the
  // committed flowRunId — NOT the raw error, and NOT swallowed into a success. The
  // typed error is what lets a webhook ingress holding a dedup claim distinguish
  // "run committed, don't release the claim" from a pre-commit failure. Non-vacuous:
  // dropping the try/catch wrap lets the raw queue error escape, so the instanceof
  // assertion goes red.
  describe('post-commit enqueueRun failure surfaces PostCommitEnqueueError (slack-1)', () => {
    it('throws PostCommitEnqueueError carrying the committed flowRunId when queue.add rejects post-commit', async () => {
      queues['runs-default'].add.mockRejectedValueOnce(new Error('redis down'));

      const err = await service.enqueue({ organizationId: 'org-1', flowId: 'flow-1', triggeredBy: RunTriggerENUM.WEBHOOK }).then(
        () => null,
        (e: unknown) => e,
      );

      expect(err).toBeInstanceOf(PostCommitEnqueueError);
      expect((err as PostCommitEnqueueError).flowRunId).toBe('fr-1');
      // The run WAS committed, so the post-commit event emit must not have masked it.
      expect((err as PostCommitEnqueueError).cause).toBeInstanceOf(Error);
    });

    // RES-SVC-3: BullMQ's addJob awaits `waitUntilReady()`, which resolves only on
    // ioredis' 'ready'/'end' — and the default retryStrategy reconnects forever, so
    // during a Redis outage `queue.add` HANGS rather than rejecting. Unbounded, the
    // catch above never ran: the request blocked holding a committed QUEUED row and
    // the whole PostCommitEnqueueError recovery design was unreachable.
    it('converts a HANGING queue.add into PostCommitEnqueueError once the deadline elapses', async () => {
      jest.useFakeTimers();
      try {
        queues['runs-default'].add.mockReturnValueOnce(new Promise<never>(() => {}));

        const pending = service.enqueue({ organizationId: 'org-1', flowId: 'flow-1', triggeredBy: RunTriggerENUM.WEBHOOK }).then(
          () => null,
          (e: unknown) => e,
        );
        await jest.advanceTimersByTimeAsync(QUEUE_ADD_TIMEOUT_MS + 50);
        const err = await pending;

        expect(err).toBeInstanceOf(PostCommitEnqueueError);
        expect((err as PostCommitEnqueueError).flowRunId).toBe('fr-1');
        expect((err as PostCommitEnqueueError).cause).toBeInstanceOf(DeadlineExceededError);
      } finally {
        jest.useRealTimers();
      }
    });

    it('does NOT throw PostCommitEnqueueError for a PRE-commit failure (org not found, before any row is created)', async () => {
      orgReadRepo.findOne.mockResolvedValueOnce(null);

      const err = await service.enqueue({ organizationId: 'org-1', flowId: 'flow-1', triggeredBy: RunTriggerENUM.WEBHOOK }).then(
        () => null,
        (e: unknown) => e,
      );

      expect(err).toBeInstanceOf(NotFoundException);
      expect(err).not.toBeInstanceOf(PostCommitEnqueueError);
      // No row committed → queue.add never reached.
      expect(queues['runs-default'].add).not.toHaveBeenCalled();
    });
  });

  // runsenq-3: the S3 input offload (a network PUT, up to 15s) must run BEFORE the
  // DB transaction opens, so it never extends a FOR-UPDATE lock hold / holds a
  // pooled connection across the round-trip. invocationCallOrder is a global
  // monotonic counter across all mocks, so comparing maybeOffload's order to
  // transaction's proves which ran first. (Mutation check: dropping the pre-computed
  // `prepared` arg from a call site pushes the offload back inside the transaction
  // callback, flipping the order and turning that path's test RED.)
  describe('input offload runs before the DB transaction (runsenq-3)', () => {
    // Only the runs of an agent are offloaded (svc-079-01).
    beforeEach(() => flowReadRepo.findOne.mockResolvedValue(buildFlow({ executionTargetAgentId: 'agent-1' })));

    it('leaves the inputs of a run in the cloud in the row: the worker reads them there (svc-079-01)', async () => {
      flowReadRepo.findOne.mockResolvedValue(buildFlow());
      payloadOffloadMock.maybeOffload.mockResolvedValue({ $ref: 's3://b/k', sizeBytes: 1 });

      await service.enqueue({ organizationId: 'org-1', flowId: 'flow-1', triggeredBy: RunTriggerENUM.API, inputs: { big: 'x' } });

      expect(payloadOffloadMock.maybeOffload).not.toHaveBeenCalled();
      expect(savedFlowRun()).toMatchObject({ inputs: { big: 'x' }, offloadedInputsKey: null });
    });

    it('keeps where the inputs are apart from them: a $ref of the caller is only data (svc-1021-04)', async () => {
      const send = (inputs: object) => service.enqueue({ organizationId: 'org-1', flowId: 'flow-1', triggeredBy: RunTriggerENUM.API, inputs });
      await send({ $ref: 's3://b/payloads/org-1/other/inputs.json.gz' });
      expect(savedFlowRun().offloadedInputsKey).toBeNull();
    });

    it('writes the key of the inputs that were put in the bucket (svc-1021-02)', async () => {
      payloadOffloadMock.maybeOffload.mockResolvedValue({ $ref: 's3://b/k', sizeBytes: 1 });
      await service.enqueue({ organizationId: 'org-1', flowId: 'flow-1', triggeredBy: RunTriggerENUM.API, inputs: { big: 'x' } });
      const { enqueueNonce, offloadedInputsKey } = savedFlowRun();
      expect(offloadedInputsKey).toBe(`payloads/org-1/${enqueueNonce}/inputs.json.gz`);
    });

    it('enqueue offloads inputs BEFORE opening the transaction', async () => {
      await service.enqueue({ organizationId: 'org-1', flowId: 'flow-1', triggeredBy: RunTriggerENUM.API });

      expect(payloadOffloadMock.maybeOffload).toHaveBeenCalledTimes(1);
      expect(mockDataSource.transaction).toHaveBeenCalledTimes(1);
      const offloadOrder = payloadOffloadMock.maybeOffload.mock.invocationCallOrder[0];
      const txOrder = mockDataSource.transaction.mock.invocationCallOrder[0];
      expect(offloadOrder).toBeLessThan(txOrder);
    });

    it('enqueuePartial offloads before opening the transaction', async () => {
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: makeGraphWithVertex('vertex-A') }));

      await service.enqueuePartial({ organizationId: 'org-1', flowId: 'flow-1', targetVertexId: 'vertex-A' });

      const offloadOrder = payloadOffloadMock.maybeOffload.mock.invocationCallOrder[0];
      const txOrder = mockDataSource.transaction.mock.invocationCallOrder[0];
      expect(offloadOrder).toBeLessThan(txOrder);
    });

    it('enqueueSingleVertex offloads before opening the transaction', async () => {
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: makeGraphWithVertex('vertex-A') }));

      await service.enqueueSingleVertex({ organizationId: 'org-1', flowId: 'flow-1', vertexId: 'vertex-A', inputs: { value: 'hi' } });

      const offloadOrder = payloadOffloadMock.maybeOffload.mock.invocationCallOrder[0];
      const txOrder = mockDataSource.transaction.mock.invocationCallOrder[0];
      expect(offloadOrder).toBeLessThan(txOrder);
    });
  });

  describe('previewReuse', () => {
    it('excludes SINGLE_VERTEX runs from the reuse candidate set', async () => {
      // A single-vertex test run produces a matching vertexConfigHash but its
      // output came from inputs a human typed in the editor, not from the real
      // upstream — reusing it would seed a partial run with fabricated data
      // that is indistinguishable from an authentic upstream result.
      const graphData = makeChain('A', 'B', 'C');
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: graphData }));
      recentRunsGetMany.mockResolvedValueOnce([]);

      await service.previewReuse({ organizationId: 'org-1', flowId: 'flow-1', targetVertexId: 'C' });

      const qb = runsReadRepo.createQueryBuilder.mock.results[0]?.value as { andWhere: jest.Mock };
      expect(qb.andWhere).toHaveBeenCalledWith('run.kind != :singleVertexKind', { singleVertexKind: FlowRunKindENUM.SINGLE_VERTEX });
    });

    it('returns reusable=[] when there are no prior successful runs', async () => {
      const graphData = makeChain('A', 'B', 'C');
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: graphData }));
      recentRunsGetMany.mockResolvedValueOnce([]);

      const result = await service.previewReuse({
        organizationId: 'org-1',
        flowId: 'flow-1',
        targetVertexId: 'C',
      });

      expect(result.reusable).toEqual([]);
      expect(result.mustReExecute.sort()).toEqual(['A', 'B', 'C']);
      expect(result.lastRunAt).toBeNull();
    });

    it('marks vertices reusable when a prior run produced a matching hash + present output', async () => {
      const graphData = makeChain('A', 'B', 'C');
      const hashes = computeHashesFor(graphData);
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: graphData }));
      const now = new Date();
      recentRunsGetMany.mockResolvedValueOnce([
        {
          flowRunId: 'fr-prior-1',
          status: RunStatusENUM.SUCCEEDED,
          result: { outputs: { A: { value: 1 }, B: { value: 2 } } },
          vertexConfigHashes: hashes,
          enqueuedAt: now,
        } as unknown as FlowRun,
      ]);

      const result = await service.previewReuse({
        organizationId: 'org-1',
        flowId: 'flow-1',
        targetVertexId: 'C',
      });

      expect(result.reusable.sort()).toEqual(['A', 'B']);
      expect(result.mustReExecute).toEqual(['C']);
      expect(result.seedOutputs).toMatchObject({ A: { value: 1 }, B: { value: 2 } });
    });

    it('applies transitive invalidation: ancestor hash mismatch invalidates descendants', async () => {
      const graphData = makeChain('A', 'B', 'C');
      const hashes = computeHashesFor(graphData);
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: graphData }));
      recentRunsGetMany.mockResolvedValueOnce([
        {
          flowRunId: 'fr-prior-2',
          status: RunStatusENUM.SUCCEEDED,
          result: { outputs: { A: { value: 1 }, B: { value: 2 } } },
          vertexConfigHashes: { ...hashes, A: 'stale-hash' },
          enqueuedAt: new Date(),
        } as unknown as FlowRun,
      ]);

      const result = await service.previewReuse({
        organizationId: 'org-1',
        flowId: 'flow-1',
        targetVertexId: 'C',
      });

      expect(result.reusable).toEqual([]);
      expect(result.mustReExecute.sort()).toEqual(['A', 'B', 'C']);
    });
  });

  describe('what a saved output lacks is made again (runner-157-05)', () => {
    type Step = [id: string, componentId: string, data?: Record<string, unknown>];
    const at = (from: string, output: string, to: string, input: string) => ({ id: `${from}-${to}`, source: from, target: to, sourceHandle: output, targetHandle: input });
    async function preview(steps: Step[], edges: ReturnType<typeof at>[], outputs: Record<string, unknown>, maskedOutputs: object[] = []) {
      const data = { nodes: steps.map(([id, componentId, rest]) => ({ id, type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId, ...rest } })), edges, viewport: { x: 0, y: 0, zoom: 1 } };
      flowVersionReadRepo.findOne.mockResolvedValue(buildVersion({ data }));
      recentRunsGetMany.mockResolvedValue([{ flowRunId: 'fr-1', status: RunStatusENUM.SUCCEEDED, result: { outputs, maskedOutputs }, vertexConfigHashes: computeHashesFor(data), enqueuedAt: new Date() } as unknown as FlowRun]);
      const { reusable, mustReExecute, seedOutputs } = await service.previewReuse({ organizationId: 'org-1', flowId: 'flow-1', targetVertexId: steps.at(-1)![0] });
      return { again: mustReExecute.sort(), reusable: reusable.sort(), seeds: Object.keys(seedOutputs ?? {}).sort() };
    }
    const target: Step = ['z', 'kineticflux.http_request', { url: 'https://a.example', body: 'Get {{a.signedUrl}}' }];

    it('a step that is only used by a template', async () => {
      const wires = [at('a', 'expiresAt', 'z', 'headers')];
      expect(await preview([['a', 's3.s3_signed_url'], target], wires, { a: { expiresAt: 'x' } })).toEqual({ again: ['a', 'z'], reusable: [], seeds: [] });
      expect(
        await preview(
          [
            ['a', 's3.s3_signed_url'],
            ['z', target[1], { url: 'https://a.example' }],
          ],
          wires,
          { a: { expiresAt: 'x' } },
        ),
      ).toEqual({ again: ['z'], reusable: ['a'], seeds: ['a'] });
    });

    it('never a step that writes', async () => {
      const speech: Step = ['a', 'core.text-to-speech', { provider: 'elevenlabs', text: 'hi' }];
      expect(await preview([speech, ['z', target[1], { url: 'https://a.example' }]], [at('a', 'file', 'z', 'body')], { a: { mimeType: 'audio/mpeg' } })).toMatchObject({ again: ['z'], reusable: ['a'] });
      const reading: Step = ['a', 'core.text-to-speech', { provider: 'openai', text: 'hi' }];
      expect(await preview([reading, ['z', target[1], { url: 'https://a.example' }]], [at('a', 'file', 'z', 'body')], { a: { mimeType: 'audio/mpeg' } })).toMatchObject({ again: ['a', 'z'] });
    });

    it('the tools of an agent, whatever they do', async () => {
      expect(
        await preview(
          [
            ['a', 'kineticflux.http_request_tool', { method: 'POST' }],
            ['z', 'kineticflux.agent'],
          ],
          [at('a', 'tools', 'z', 'tools')],
          { a: {} },
        ),
      ).toMatchObject({ again: ['a', 'z'] });
    });

    it('a step that failed, and whose error was handled, runs again, and what comes after it', async () => {
      const chain = makeChain('A', 'B', 'C');
      const steps = chain.nodes.map((n): Step => [n.id, n.data.componentId]);
      expect(await preview(steps, chain.edges, { A: { __error__: { message: 'm' } }, B: { v: 1 } })).toMatchObject({ again: ['A', 'B', 'C'] });
    });

    it('and a step that only runs because of that one gets what it lacks too', async () => {
      const steps: Step[] = [
        ['a', 's3.s3_signed_url'],
        ['b', 'kineticflux.http_request', { url: 'https://a.example' }],
        ['z', 'kineticflux.http_request', { url: 'https://a.example' }],
      ];
      const wires = [at('a', 'signedUrl', 'b', 'url'), at('b', 'body', 'z', 'body')];
      expect(await preview(steps, wires, { a: { expiresAt: 'x' }, b: { body: '***' } }, [{ vertexId: 'b', mayRepeat: true }])).toMatchObject({ again: ['a', 'b', 'z'] });
      expect(await preview(steps, wires, { a: { expiresAt: 'x' }, b: { body: 'x' } })).toMatchObject({ again: ['z'], reusable: ['a', 'b'] });
    });
  });

  it('takes no output that was made from an older version of a step above it (svc-097-02)', async () => {
    const data = makeChain('A', 'B', 'C');
    const now = computeHashesFor(data);
    flowVersionReadRepo.findOne.mockResolvedValue(buildVersion({ data }));
    const run = (flowRunId: string, vertexConfigHashes: object, outputs: object) => ({ flowRunId, status: RunStatusENUM.SUCCEEDED, result: { outputs }, vertexConfigHashes, enqueuedAt: new Date() }) as unknown as FlowRun;
    // A was changed after the full run, and then run on its own.
    const onlyA = run('fr-2', { A: now.A }, { A: { v: 'new' } });
    recentRunsGetMany.mockResolvedValue([onlyA, run('fr-1', { ...now, A: 'before' }, { A: { v: 'old' }, B: { v: 'from the old A' } })]);
    const preview = () => service.previewReuse({ organizationId: 'org-1', flowId: 'flow-1', targetVertexId: 'C' });
    expect(await preview()).toMatchObject({ reusable: ['A'], mustReExecute: expect.arrayContaining(['B', 'C']) as string[], seedOutputs: { A: { v: 'new' } } });
    // An older run that had both as they are now will do.
    recentRunsGetMany.mockResolvedValue([onlyA, run('fr-0', now, { A: { v: 'x' }, B: { v: 'b' } })]);
    expect((await preview()).reusable.sort()).toEqual(['A', 'B']);
  });

  describe('the ways through the reuse that no test held (svc-1015-08)', () => {
    const run = (flowRunId: string, data: ReturnType<typeof makeChain>, result: object) => ({ flowRunId, status: RunStatusENUM.SUCCEEDED, result, vertexConfigHashes: computeHashesFor(data), enqueuedAt: new Date() }) as unknown as FlowRun;

    it('a step that failed in the last run is not taken from an older one', async () => {
      const data = makeChain('A', 'B');
      flowVersionReadRepo.findOne.mockResolvedValue(buildVersion({ data }));
      recentRunsGetMany.mockResolvedValue([run('new', data, { outputs: { A: { __error__: { message: 'm' } } } }), run('old', data, { outputs: { A: { v: 'old' } } })]);
      expect(await service.previewReuse({ organizationId: 'org-1', flowId: 'flow-1', targetVertexId: 'B' })).toMatchObject({ reusable: [], mustReExecute: expect.arrayContaining(['A', 'B']) as string[] });
    });

    it('a masked output is needed by a step that runs again only in the end, and is named once', async () => {
      const step = (id: string, componentId: string) => ({ id, type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId, ...(componentId === 'kineticflux.http_request' ? { url: 'https://a.example' } : {}) } });
      const wire = (source: string, sourceHandle: string, target: string, targetHandle: string) => ({ id: `${source}-${target}`, source, target, sourceHandle, targetHandle });
      // An id counts as used where the text of a step holds it, hence the #. b runs again, for its output is masked. So a runs again, whose link was not saved. And a needs the masked one of k.
      const data = {
        nodes: [step('#j', 'kineticflux.http_request'), step('#k', 'kineticflux.http_request'), step('#a', 's3.s3_signed_url'), step('#b', 'kineticflux.http_request'), step('#z', 'kineticflux.http_request')],
        edges: [wire('#k', 'body', '#a', 'key'), wire('#a', 'signedUrl', '#b', 'url'), wire('#b', 'body', '#z', 'body'), wire('#j', 'body', '#z', 'headers')],
        viewport: { x: 0, y: 0, zoom: 1 },
      };
      flowVersionReadRepo.findOne.mockResolvedValue(buildVersion({ data }));
      recentRunsGetMany.mockResolvedValue([
        run('r', data, {
          outputs: { '#j': { body: '***' }, '#k': { body: '***' }, '#a': { expiresAt: 'x' }, '#b': { body: '***' } },
          maskedOutputs: [
            { vertexId: '#j', mayRepeat: false },
            { vertexId: '#k', mayRepeat: false },
            { vertexId: '#b', mayRepeat: true },
          ],
        }),
      ]);
      const { mustReExecute, needsMaskedOutputs } = await service.previewReuse({ organizationId: 'org-1', flowId: 'flow-1', targetVertexId: '#z' });
      expect(mustReExecute.sort()).toEqual(['#a', '#b', '#z']);
      expect(needsMaskedOutputs?.sort()).toEqual(['#j', '#k']);
    });
  });

  describe('masked outputs (runner-003-03)', () => {
    const preview = (graphData: ReturnType<typeof makeChain>, maskedOutputs: object[], target = 'D') => {
      flowVersionReadRepo.findOne.mockResolvedValue(buildVersion({ data: graphData }));
      recentRunsGetMany.mockResolvedValue([
        {
          flowRunId: 'fr-1',
          status: RunStatusENUM.SUCCEEDED,
          result: { outputs: { A: { v: 'a' }, B: { v: 'b' }, C: { v: 'c' } }, maskedOutputs },
          vertexConfigHashes: computeHashesFor(graphData),
          enqueuedAt: new Date(),
        } as unknown as FlowRun,
      ]);
      return service.previewReuse({ organizationId: 'org-1', flowId: 'flow-1', targetVertexId: target });
    };

    it('names the step whose masked output would be needed, and does not run it again', async () => {
      const result = await preview(makeChain('A', 'B', 'C', 'D'), [{ vertexId: 'C', mayRepeat: false }]);
      expect(result.needsMaskedOutputs).toEqual(['C']);
      expect(result.mustReExecute).toEqual(['D']);
    });

    it('seeds one that no step needs, and says that it is masked', async () => {
      const result = await preview(makeChain('A', 'B', 'C', 'D'), [{ vertexId: 'A', mayRepeat: false }]);
      expect(result.needsMaskedOutputs).toBeUndefined();
      expect(result.mustReExecute).toEqual(['D']);
      expect(result.seedOutputs).toEqual({ A: { v: 'a', __masked: true }, B: { v: 'b' }, C: { v: 'c' } });
    });

    it('runs again only what may be repeated, not what comes before or beside it', async () => {
      const result = await preview(makeChain('A', 'B', 'C', 'D'), [{ vertexId: 'C', mayRepeat: true }]);
      expect(result.needsMaskedOutputs).toBeUndefined();
      expect(result.mustReExecute.sort()).toEqual(['C', 'D']);
      expect(result.seedOutputs).toEqual({ A: { v: 'a' }, B: { v: 'b' } });
    });

    it('asks again for what a repeated step needs itself', async () => {
      const result = await preview(makeChain('A', 'B', 'C', 'D'), [
        { vertexId: 'B', mayRepeat: false },
        { vertexId: 'C', mayRepeat: true },
      ]);
      expect(result.needsMaskedOutputs).toEqual(['B']);
    });

    it('sees a step that takes the output by an expression', async () => {
      const graphData = makeChain('A', 'B', 'C', 'D');
      (graphData.nodes[3].data as Record<string, unknown>).reason = 'Key: {{A.v}}';
      expect((await preview(graphData, [{ vertexId: 'A', mayRepeat: false }])).needsMaskedOutputs).toEqual(['A']);
    });

    it('refuses the run before it starts, with the name of the step', async () => {
      const graphData = makeChain('A', 'B');
      (graphData.nodes[0].data as Record<string, unknown>).label = 'Create key';
      orgReadRepo.findOne.mockResolvedValue({ organizationId: 'org-1', runsPriorityTier: RunPriorityTierENUM.DEFAULT } as Organization);
      await preview(graphData, [{ vertexId: 'A', mayRepeat: false }], 'B');
      await expect(service.enqueuePartial({ organizationId: 'org-1', flowId: 'flow-1', targetVertexId: 'B', reuseStrategy: 'REUSE' })).rejects.toMatchObject({
        response: { code: 'PARTIAL_RUN_NEEDS_MASKED_OUTPUT', vertexIds: ['A'], message: expect.stringMatching(/Create key.*Start at this step or run the whole flow\./) as string },
      });
      expect(runsRepo.save).not.toHaveBeenCalled();
    });
  });

  describe('sessionId / principalId threading', () => {
    it('persists sessionId and principalId onto the FlowRun row when provided', async () => {
      const sessionId = 'session-abc-123';
      const principalId = 'U0123456789';

      await service.enqueue({
        organizationId: 'org-1',
        flowId: 'flow-1',
        triggeredBy: RunTriggerENUM.WEBHOOK,
        sessionId,
        principalId,
      });

      const saved = savedFlowRun();
      expect(saved.sessionId).toBe(sessionId);
      expect(saved.principalId).toBe(principalId);
    });

    it('defaults sessionId and principalId to null when omitted', async () => {
      await service.enqueue({
        organizationId: 'org-1',
        flowId: 'flow-1',
        triggeredBy: RunTriggerENUM.MANUAL_UI,
      });

      const saved = savedFlowRun();
      expect(saved.sessionId).toBeNull();
      expect(saved.principalId).toBeNull();
    });

    it('does NOT set conversationId on the FlowRun row (runtime sets it lazily)', async () => {
      await service.enqueue({
        organizationId: 'org-1',
        flowId: 'flow-1',
        triggeredBy: RunTriggerENUM.WEBHOOK,
        sessionId: 'session-xyz',
        principalId: 'U999',
      });

      const saved = savedFlowRun();
      // conversationId must NOT be set at enqueue time — the runner sets it lazily
      expect(saved).not.toHaveProperty('conversationId');
    });
  });

  describe('triggerId threading', () => {
    it('persists the optional triggerId onto the FlowRun row', async () => {
      const triggerId = '019e1c26-0259-7f5e-95ea-a9e0f60960bc';
      const run = await service.enqueue({
        organizationId: 'org-1',
        flowId: 'flow-1',
        triggeredBy: RunTriggerENUM.WEBHOOK,
        triggerId,
      });
      const saved = savedFlowRun();
      expect(saved.triggerId).toBe(triggerId);
      expect(run.flowRunId).toBe('fr-1');
    });

    it('defaults triggerId to null when omitted', async () => {
      await service.enqueue({
        organizationId: 'org-1',
        flowId: 'flow-1',
        triggeredBy: RunTriggerENUM.MANUAL_UI,
      });
      const saved = savedFlowRun();
      expect(saved.triggerId).toBeNull();
    });
  });

  describe('versionSource override (rerun-ux Task 2)', () => {
    const ORIG_VERSION_ID = 'v-orig';
    const ORIG_GRAPH = { nodes: [{ id: 'orig-node', type: 'echo', position: { x: 0, y: 0 }, data: {} }], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };

    it('persists the versionSource snapshot + flowVersionId verbatim, skipping publishedVersion resolution', async () => {
      // flowVersionReadRepo is still queried once — for the ORIGINAL version row
      // (to resolve flowInterface) — but never for flow.publishedVersionId/draftVersionId.
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ flowVersionId: ORIG_VERSION_ID, data: ORIG_GRAPH }));

      await service.enqueue({
        organizationId: 'org-1',
        flowId: 'flow-1',
        triggeredBy: RunTriggerENUM.MANUAL_RERUN,
        versionSource: { flowVersionId: ORIG_VERSION_ID, snapshot: ORIG_GRAPH },
      });

      const saved = savedFlowRun();
      expect(saved.flowSnapshot).toEqual(ORIG_GRAPH);
      expect(saved.flowVersionId).toBe(ORIG_VERSION_ID);
      expect(flowVersionReadRepo.findOne).toHaveBeenCalledTimes(1);
      expect(flowVersionReadRepo.findOne).toHaveBeenCalledWith({
        where: { flowVersionId: ORIG_VERSION_ID, organizationId: 'org-1' },
      });
      expect(flowVersionReadRepo.findOne).not.toHaveBeenCalledWith({
        where: { flowVersionId: PUB_VERSION_ID, organizationId: 'org-1' },
      });
    });

    it('does not throw FLOW_NOT_PUBLISHED when versionSource is provided and the flow has no publishedVersionId', async () => {
      flowReadRepo.findOne.mockResolvedValueOnce(buildFlow({ publishedVersionId: null }));
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ flowVersionId: ORIG_VERSION_ID, data: ORIG_GRAPH }));

      const run = await service.enqueue({
        organizationId: 'org-1',
        flowId: 'flow-1',
        triggeredBy: RunTriggerENUM.MANUAL_RERUN,
        versionSource: { flowVersionId: ORIG_VERSION_ID, snapshot: ORIG_GRAPH },
      });

      expect(run.flowRunId).toBe('fr-1');
    });

    it('loads flowInterface from the original FlowVersion row when it still exists (validates inputs against it)', async () => {
      flowVersionReadRepo.findOne.mockResolvedValueOnce(
        buildCallableVersion({
          flowVersionId: ORIG_VERSION_ID,
          data: ORIG_GRAPH,
        }),
      );

      // A bad input against the original version's flowInterface must still 422.
      await expect(
        service.enqueue({
          organizationId: 'org-1',
          flowId: 'flow-1',
          triggeredBy: RunTriggerENUM.MANUAL_RERUN,
          versionSource: { flowVersionId: ORIG_VERSION_ID, snapshot: ORIG_GRAPH },
          inputs: { count: 'not-a-number' },
        }),
      ).rejects.toMatchObject({ status: 422, response: { code: 'FLOW_INPUT_VALIDATION_FAILED' } });
    });

    it('proceeds with flowInterface: null when the original FlowVersion row is gone (no crash, run still created)', async () => {
      flowVersionReadRepo.findOne.mockResolvedValueOnce(null);

      const run = await service.enqueue({
        organizationId: 'org-1',
        flowId: 'flow-1',
        triggeredBy: RunTriggerENUM.MANUAL_RERUN,
        versionSource: { flowVersionId: ORIG_VERSION_ID, snapshot: ORIG_GRAPH },
      });

      expect(run.flowRunId).toBe('fr-1');
      const saved = savedFlowRun();
      expect(saved.flowSnapshot).toEqual(ORIG_GRAPH);
      expect(saved.flowVersionId).toBe(ORIG_VERSION_ID);
    });

    it("run.enqueued event's flowVersionId reflects the versionSource id, not the flow's publishedVersionId", async () => {
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ flowVersionId: ORIG_VERSION_ID, data: ORIG_GRAPH }));

      await service.enqueue({
        organizationId: 'org-1',
        flowId: 'flow-1',
        triggeredBy: RunTriggerENUM.MANUAL_RERUN,
        versionSource: { flowVersionId: ORIG_VERSION_ID, snapshot: ORIG_GRAPH },
      });

      expect(events.sendMessage).toHaveBeenCalledWith('run.enqueued', expect.objectContaining({ flowVersionId: ORIG_VERSION_ID }));
    });

    it('still runs every other guard (budget, KF-tier, artifact validation) on the versionSource snapshot', async () => {
      const KF_TIER_GRAPH = {
        nodes: [{ id: 'n-llm', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.llm', modelSource: 'KF_TIER' } }],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      };
      flowReadRepo.findOne.mockResolvedValueOnce(buildFlow({ executionTargetAgentId: 'agent-1' }));
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ flowVersionId: ORIG_VERSION_ID, data: KF_TIER_GRAPH }));

      await expect(
        service.enqueue({
          organizationId: 'org-1',
          flowId: 'flow-1',
          triggeredBy: RunTriggerENUM.MANUAL_RERUN,
          versionSource: { flowVersionId: ORIG_VERSION_ID, snapshot: KF_TIER_GRAPH },
        }),
      ).rejects.toMatchObject({ status: 400 });
    });

    it('default path (no versionSource) still resolves publishedVersionId exactly as before', async () => {
      await service.enqueue({
        organizationId: 'org-1',
        flowId: 'flow-1',
        triggeredBy: RunTriggerENUM.API,
      });

      expect(flowVersionReadRepo.findOne).toHaveBeenCalledWith({
        where: { flowVersionId: PUB_VERSION_ID, organizationId: 'org-1' },
      });
      const saved = savedFlowRun();
      expect(saved.flowVersionId).toBe(PUB_VERSION_ID);
    });
  });

  describe('rootFlowRunId / autoRetry / knob carry (rerun-ux Task 2)', () => {
    it('persists rootFlowRunId, autoRetry, timeoutSeconds, maxRetries, and priorityTier from enqueue()', async () => {
      await service.enqueue({
        organizationId: 'org-1',
        flowId: 'flow-1',
        triggeredBy: RunTriggerENUM.MANUAL_RERUN,
        rootFlowRunId: 'root-1',
        autoRetry: false,
        timeoutSeconds: 99,
        maxRetries: 5,
        priorityTier: RunPriorityTierENUM.HIGH,
      });

      const saved = savedFlowRun();
      expect(saved.rootFlowRunId).toBe('root-1');
      expect(saved.autoRetry).toBe(false);
      expect(saved.timeoutSeconds).toBe(99);
      expect(saved.maxRetries).toBe(5);
      expect(saved.priorityTier).toBe(RunPriorityTierENUM.HIGH);
    });

    it.each([
      [1_000_000, 10],
      [10, 10],
      [undefined, 3],
    ])('of %s attempts that are asked for, %s are stored (svc-995-03)', async (maxRetries, stored) => {
      await service.enqueue({ organizationId: 'org-1', flowId: 'flow-1', triggeredBy: RunTriggerENUM.MANUAL_RERUN, maxRetries });
      expect(savedFlowRun().maxRetries).toBe(stored);
    });

    it('creates no second rerun of a run when it is to be rerun once, and any number otherwise (web-916-01)', async () => {
      const rerun = { organizationId: 'org-1', flowId: 'flow-1', triggeredBy: RunTriggerENUM.MANUAL_RERUN, parentFlowRunId: 'run-0', inputs: {} };
      (mockTransactionEm.query as jest.Mock).mockImplementation((sql: string) => Promise.resolve(sql.includes('"rerunFlowRunId"') ? [{ flowRunId: 'run-0', rerunFlowRunId: 'run-1' }] : [{}]));
      await expect(service.enqueue({ ...rerun, rerunOnce: true })).rejects.toBeInstanceOf(RunAlreadyRerunError);
      expect(mockTransactionEm.save).not.toHaveBeenCalled();
      expect(queues['runs-default'].add).not.toHaveBeenCalled();
      const lock = () => (mockTransactionEm.query as jest.Mock).mock.calls.filter(([, params]) => (params as unknown[] | undefined)?.[0] === 'rerun:run-0').length;
      expect(lock()).toBe(1);
      await service.enqueue(rerun);
      expect(savedFlowRun().parentFlowRunId).toBe('run-0');
      // It takes the lock too, so a bulk rerun at the same moment sees it (svc-967-02).
      expect(lock()).toBe(2);
      // And that of the whole chain when it is a rerun of a rerun (svc-094-05).
      await service.enqueue({ ...rerun, parentFlowRunId: 'run-5', rootFlowRunId: 'run-0' });
      expect(lock()).toBe(3);
    });

    it('defaults rootFlowRunId to null and autoRetry to true when omitted', async () => {
      await service.enqueue({
        organizationId: 'org-1',
        flowId: 'flow-1',
        triggeredBy: RunTriggerENUM.API,
      });

      const saved = savedFlowRun();
      expect(saved.rootFlowRunId).toBeNull();
      expect(saved.autoRetry).toBe(true);
    });

    it.each([
      [{}, false],
      [{ maxRetries: 2 }, true],
      [{ autoRetry: true }, true],
    ])('a test run with %j has autoRetry %s: whoever tests a flow waits for the result', async (asked, autoRetry) => {
      await service.enqueue({ organizationId: 'org-1', flowId: 'flow-1', triggeredBy: RunTriggerENUM.MANUAL_UI, mode: 'test', ...asked });
      expect(savedFlowRun().autoRetry).toBe(autoRetry);
    });
  });

  describe('kickoffWithinTransaction', () => {
    it('returns a run + queueDescriptor without touching any queue', async () => {
      // Arrange: em that proxies save() to our mock runsRepo
      const saveMock = jest.fn((_entity: unknown, data: unknown) => Promise.resolve({ ...(data as object), flowRunId: 'fr-tx-1' }));
      const mockEm = {
        save: saveMock,
        create: jest.fn((_entity: unknown, data: unknown) => data),
        ...usableTier,
        query: jest.fn().mockResolvedValue([{}]), // runRefusal: nothing forbids the run
      } as unknown as EntityManager;

      // Act
      const result = await service.kickoffWithinTransaction(mockEm, {
        organizationId: 'org-1',
        flowId: 'flow-1',
        triggeredBy: RunTriggerENUM.API,
        flowSnapshot: SAMPLE_FLOW_DATA,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        maxRetries: 3,
      });

      // Assert: run was persisted via em, not via runsRepo directly
      expect(saveMock).toHaveBeenCalledTimes(1);
      expect(runsRepo.save).not.toHaveBeenCalled();
      expect(result.run.flowRunId).toBe('fr-tx-1');

      // Assert: queueDescriptor carries enough info to enqueue post-commit
      expect(result.queueDescriptor).toMatchObject({
        flowRunId: 'fr-tx-1',
        tier: RunPriorityTierENUM.DEFAULT,
      });

      // Assert: no queue.add was called (that's post-commit concern)
      expect(queues['runs-default'].add).not.toHaveBeenCalled();
      expect(queues['runs-high'].add).not.toHaveBeenCalled();
      expect(queues['runs-low'].add).not.toHaveBeenCalled();

      // Assert: no event was emitted yet (also post-commit)
      expect(events.sendMessage).not.toHaveBeenCalled();
    });

    // The schedule poller and the template tests come here without enqueue()'s early check.
    it.each([
      ['ORG_NOT_FOUND', { missing: true, suspended: false, needsLockedVault: false }],
      ['ORG_SUSPENDED', { suspended: true, needsLockedVault: false }],
      ['VAULT_LOCKED', { suspended: false, needsLockedVault: true }],
    ])('refuses with %s before anything is written, and asks the primary inside the transaction', async (code, state) => {
      const save = jest.fn();
      const query = jest.fn().mockResolvedValue([state]);
      const mockEm = { save, query, create: jest.fn((_entity: unknown, data: unknown) => data) } as unknown as EntityManager;
      payloadOffloadMock.maybeOffload.mockClear();
      const node = 'aaaaaaaa-0000-4000-8000-000000000001';

      const kickoff = service.kickoffWithinTransaction(mockEm, {
        organizationId: 'org-1',
        flowId: 'flow-1',
        flowRunId: 'fr-refused',
        triggeredBy: RunTriggerENUM.SCHEDULE,
        flowSnapshot: { ...SAMPLE_FLOW_DATA, nodes: [{ id: 'v1', data: { connectorInstanceId: node } }] },
        priorityTier: RunPriorityTierENUM.DEFAULT,
        maxRetries: 3,
      });

      await expect(kickoff).rejects.toBeInstanceOf(ConflictException);
      await expect(kickoff).rejects.toMatchObject({ response: { code } });
      expect(query).toHaveBeenCalledTimes(1); // the refusal only, not the lock on the run id
      expect(query).toHaveBeenCalledWith(expect.stringContaining('organization_vaults'), ['org-1', [node]]);
      expect(payloadOffloadMock.maybeOffload).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
    });

    it('persists rootFlowRunId and autoRetry when passed directly (bypassing enqueue())', async () => {
      const saveMock = jest.fn((_entity: unknown, data: unknown) => Promise.resolve({ ...(data as object), flowRunId: 'fr-tx-2' }));
      const mockEm = {
        save: saveMock,
        create: jest.fn((_entity: unknown, data: unknown) => data),
        ...usableTier,
        query: jest.fn().mockResolvedValue([{}]), // runRefusal: nothing forbids the run
      } as unknown as EntityManager;

      await service.kickoffWithinTransaction(mockEm, {
        organizationId: 'org-1',
        flowId: 'flow-1',
        triggeredBy: RunTriggerENUM.MANUAL_RERUN,
        flowSnapshot: SAMPLE_FLOW_DATA,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        maxRetries: 3,
        rootFlowRunId: 'root-tx-1',
        autoRetry: false,
      });

      const persisted = saveMock.mock.calls[0][1] as { rootFlowRunId?: string | null; autoRetry?: boolean };
      expect(persisted.rootFlowRunId).toBe('root-tx-1');
      expect(persisted.autoRetry).toBe(false);
    });

    it('defaults rootFlowRunId to null and autoRetry to true when omitted from kickoffWithinTransaction input', async () => {
      const saveMock = jest.fn((_entity: unknown, data: unknown) => Promise.resolve({ ...(data as object), flowRunId: 'fr-tx-3' }));
      const mockEm = {
        save: saveMock,
        create: jest.fn((_entity: unknown, data: unknown) => data),
        ...usableTier,
        query: jest.fn().mockResolvedValue([{}]), // runRefusal: nothing forbids the run
      } as unknown as EntityManager;

      await service.kickoffWithinTransaction(mockEm, {
        organizationId: 'org-1',
        flowId: 'flow-1',
        triggeredBy: RunTriggerENUM.API,
        flowSnapshot: SAMPLE_FLOW_DATA,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        maxRetries: 3,
      });

      const persisted = saveMock.mock.calls[0][1] as { rootFlowRunId?: string | null; autoRetry?: boolean };
      expect(persisted.rootFlowRunId).toBeNull();
      expect(persisted.autoRetry).toBe(true);
    });

    it('enqueueRun calls queue.add with correct jobId', async () => {
      await service.enqueueRun({
        flowRunId: 'fr-enqueue-1',
        tier: RunPriorityTierENUM.DEFAULT,
        enqueueNonce: 'nonce-enqueue-1',
      });

      // The job payload threads the replay-defense enqueueNonce alongside the
      // flowRunId (see QueueDescriptor / b683afd); assert both reach the queue.
      expect(queues['runs-default'].add).toHaveBeenCalledWith('run', { flowRunId: 'fr-enqueue-1', enqueueNonce: 'nonce-enqueue-1' }, expect.objectContaining({ jobId: 'fr-enqueue-1' }));
    });

    it('enqueueRun routes HIGH tier to runs-high queue', async () => {
      await service.enqueueRun({
        flowRunId: 'fr-high-1',
        tier: RunPriorityTierENUM.HIGH,
        enqueueNonce: 'nonce-high-1',
      });

      expect(queues['runs-high'].add).toHaveBeenCalledTimes(1);
      expect(queues['runs-default'].add).not.toHaveBeenCalled();
    });

    it('enqueueRun dispatches an on-prem-agent run via pg_notify and NOT BullMQ (roulette F3)', async () => {
      // Security-relevant path: a run pinned to a specific on-prem agent is
      // routed by NOTIFY on the `agent_run_pending` channel that the agent's SSE
      // listener consumes, never added to a BullMQ queue a cloud worker would
      // pick up. Pin (a) the exact payload the listener parses — `${agentId}:${flowRunId}`
      // — and (b) that every queue is bypassed on this branch.
      mockDataSource.query.mockClear();

      await service.enqueueRun({
        flowRunId: 'fr-agent-1',
        tier: RunPriorityTierENUM.DEFAULT,
        enqueueNonce: 'nonce-agent-1',
        executionTargetAgentId: 'agent-42',
      });

      expect(mockDataSource.query).toHaveBeenCalledTimes(1);
      expect(mockDataSource.query).toHaveBeenCalledWith(expect.stringContaining('agent_run_pending'), ['agent-42:fr-agent-1']);
      expect(queues['runs-default'].add).not.toHaveBeenCalled();
      expect(queues['runs-high'].add).not.toHaveBeenCalled();
      expect(queues['runs-low'].add).not.toHaveBeenCalled();
    });

    it('existing enqueue() still saves run and enqueues (regression)', async () => {
      const run = await service.enqueue({
        organizationId: 'org-1',
        flowId: 'flow-1',
        triggeredBy: RunTriggerENUM.API,
      });

      expect(run.flowRunId).toBe('fr-1');
      expect(queues['runs-default'].add).toHaveBeenCalledTimes(1);
      expect(events.sendMessage).toHaveBeenCalledWith('run.enqueued', expect.objectContaining({ flowRunId: 'fr-1', actorUserId: null }));
    });
  });

  describe('BudgetGate integration', () => {
    // A flow with a cost-incurring LLM node — gate MUST fire.
    // 'kineticflux.llm' carries costContract in ALL_MANIFESTS.
    const LLM_FLOW_DATA = {
      nodes: [{ id: 'n-llm', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.llm' } }],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    // A flow with a non-cost component — gate must NOT fire.
    // 'core.halt' has no costContract in ALL_MANIFESTS.
    const NON_COST_FLOW_DATA = {
      nodes: [{ id: 'n-halt', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'core.halt' } }],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };

    it('enqueue passes through when gate resolves (happy path)', async () => {
      budgetGateMock.assertCreditsAvailable.mockResolvedValueOnce(undefined);
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: LLM_FLOW_DATA }));

      const run = await service.enqueue({
        organizationId: 'org-1',
        flowId: 'flow-1',
        triggeredBy: RunTriggerENUM.API,
      });

      expect(budgetGateMock.assertCreditsAvailable).toHaveBeenCalledWith('org-1', 'deny');
      expect(run.flowRunId).toBe('fr-1');
    });

    it('enqueue propagates BudgetExceededException and creates no FlowRun row', async () => {
      const exception = new BudgetExceededException({
        code: 'BUDGET_EXCEEDED',
        blockedBy: TokenBudgetBlockerENUM.CREDITS,
        remaining: { day: null, week: null, month: null, year: '0' },
        cap: { day: null, week: null, month: null, year: '0' },
        currency: 'CREDITS',
        message: 'Credit balance exhausted',
      });
      budgetGateMock.assertCreditsAvailable.mockRejectedValueOnce(exception);
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: LLM_FLOW_DATA }));

      await expect(service.enqueue({ organizationId: 'org-1', flowId: 'flow-1', triggeredBy: RunTriggerENUM.API })).rejects.toThrow(BudgetExceededException);

      // No FlowRun row should be created
      expect(mockDataSource.transaction).not.toHaveBeenCalled();
    });

    // FLUX-UX-1 C3 inverted this pair. The retired cents gate SKIPPED an LLM-free
    // flow, because a graph with no cost-incurring component could not touch the
    // org's USD cap. The credit gate does not skip: flow-compute is billable
    // (bryced ruling 2026-08-01 #3), so a pure-integration flow is gated too —
    // otherwise a zero-balance org runs them free forever. These two tests are
    // the regression guard for that inversion.
    it('gates an LLM-FREE flow too — flow-compute is billable (enqueue)', async () => {
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: NON_COST_FLOW_DATA }));

      await service.enqueue({
        organizationId: 'org-1',
        flowId: 'flow-1',
        triggeredBy: RunTriggerENUM.API,
      });

      expect(budgetGateMock.assertCreditsAvailable).toHaveBeenCalledWith('org-1', 'deny');
    });

    it('gates a flow containing an LLM component (enqueue)', async () => {
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: LLM_FLOW_DATA }));

      await service.enqueue({
        organizationId: 'org-1',
        flowId: 'flow-1',
        triggeredBy: RunTriggerENUM.API,
      });

      expect(budgetGateMock.assertCreditsAvailable).toHaveBeenCalledWith('org-1', 'deny');
    });

    it('gates an LLM-FREE enqueuePartial too — a single-vertex test run still burns compute', async () => {
      const graphData = {
        nodes: [{ id: 'v-halt', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'core.halt' } }],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      };
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: graphData }));

      await service.enqueuePartial({
        organizationId: 'org-1',
        flowId: 'flow-1',
        targetVertexId: 'v-halt',
      });

      expect(budgetGateMock.assertCreditsAvailable).toHaveBeenCalledWith('org-1', 'deny');
    });

    it('gates an enqueuePartial flow containing an LLM component', async () => {
      const graphData = {
        nodes: [{ id: 'v-llm', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.llm' } }],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      };
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: graphData }));

      await service.enqueuePartial({
        organizationId: 'org-1',
        flowId: 'flow-1',
        targetVertexId: 'v-llm',
      });

      expect(budgetGateMock.assertCreditsAvailable).toHaveBeenCalledWith('org-1', 'deny');
    });
  });

  describe('KF-tier on-prem guardrail', () => {
    // KF-tier LLM vertex — must be rejected when the flow targets an on-prem agent.
    const KF_TIER_LLM_FLOW_DATA = {
      nodes: [{ id: 'n-llm', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.llm', modelSource: 'KF_TIER' } }],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    // BYO LLM vertex — same componentId, but no cloud-only credential involved.
    const BYO_LLM_FLOW_DATA = {
      nodes: [{ id: 'n-llm', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.llm', modelSource: 'BYO' } }],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };

    it('rejects enqueue() with 400 when a KF-tier LLM vertex targets an on-prem agent', async () => {
      flowReadRepo.findOne.mockResolvedValueOnce(buildFlow({ executionTargetAgentId: 'agent-1' }));
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: KF_TIER_LLM_FLOW_DATA }));

      await expect(service.enqueue({ organizationId: 'org-1', flowId: 'flow-1', triggeredBy: RunTriggerENUM.API })).rejects.toThrow(/KF capability tier.*cloud only/);
      expect(mockDataSource.transaction).not.toHaveBeenCalled();
      // Ordering (F2): the local KF-tier guard rejects before the network budget
      // gate is ever reached.
      expect(budgetGateMock.assertCreditsAvailable).not.toHaveBeenCalled();
    });

    it('allows enqueue() when the LLM vertex is BYO even though the flow targets an on-prem agent (happy path)', async () => {
      flowReadRepo.findOne.mockResolvedValueOnce(buildFlow({ executionTargetAgentId: 'agent-1' }));
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: BYO_LLM_FLOW_DATA }));

      const run = await service.enqueue({ organizationId: 'org-1', flowId: 'flow-1', triggeredBy: RunTriggerENUM.API });

      expect(run.flowRunId).toBe('fr-1');
    });

    it('allows enqueue() with a KF-tier LLM vertex when the flow has no on-prem target (cloud run)', async () => {
      flowReadRepo.findOne.mockResolvedValueOnce(buildFlow({ executionTargetAgentId: null }));
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: KF_TIER_LLM_FLOW_DATA }));

      const run = await service.enqueue({ organizationId: 'org-1', flowId: 'flow-1', triggeredBy: RunTriggerENUM.API });

      expect(run.flowRunId).toBe('fr-1');
    });

    it('rejects enqueuePartial() with 400 when a KF-tier LLM vertex targets an on-prem agent', async () => {
      flowReadRepo.findOne.mockResolvedValueOnce(buildFlow({ executionTargetAgentId: 'agent-1' }));
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: KF_TIER_LLM_FLOW_DATA }));

      await expect(service.enqueuePartial({ organizationId: 'org-1', flowId: 'flow-1', targetVertexId: 'n-llm' })).rejects.toThrow(/KF capability tier.*cloud only/);
      expect(mockDataSource.transaction).not.toHaveBeenCalled();
      // Ordering (F2): the local KF-tier guard rejects before the budget gate.
      expect(budgetGateMock.assertCreditsAvailable).not.toHaveBeenCalled();
    });

    it('allows enqueuePartial() when the LLM vertex is BYO even though the flow targets an on-prem agent (happy path)', async () => {
      flowReadRepo.findOne.mockResolvedValueOnce(buildFlow({ executionTargetAgentId: 'agent-1' }));
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: BYO_LLM_FLOW_DATA }));

      const run = await service.enqueuePartial({ organizationId: 'org-1', flowId: 'flow-1', targetVertexId: 'n-llm' });

      expect(run.flowRunId).toBe('fr-1');
    });

    describe('a Memory step (runner-003-08, D77)', () => {
      const data = { ...BYO_LLM_FLOW_DATA, nodes: [{ id: 'n-memory', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.memory' } }] };
      const flow = { organizationId: 'org-1', flowId: 'flow-1' };
      const ways: Array<[string, (executionTargetAgentId: string | null) => Promise<unknown>]> = [
        ['enqueue', () => service.enqueue({ ...flow, triggeredBy: RunTriggerENUM.API })],
        ['enqueuePartial', () => service.enqueuePartial({ ...flow, targetVertexId: 'n-memory' })],
        ['enqueueSingleVertex', () => service.enqueueSingleVertex({ ...flow, vertexId: 'n-memory' })],
        [
          'kickoffWithinTransaction',
          (executionTargetAgentId) =>
            service.kickoffWithinTransaction(mockTransactionEm as unknown as EntityManager, { ...flow, triggeredBy: RunTriggerENUM.TEMPLATE_TEST, priorityTier: RunPriorityTierENUM.DEFAULT, maxRetries: 0, flowSnapshot: data, executionTargetAgentId }),
        ],
      ];
      const start = async (way: (agent: string | null) => Promise<unknown>, agent: string | null) => {
        flowReadRepo.findOne.mockResolvedValueOnce(buildFlow({ executionTargetAgentId: agent }));
        flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data }));
        return way(agent);
      };

      it.each(ways)('%s refuses it on an agent and names the step', async (_name, way) => {
        await expect(start(way, 'agent-1')).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/Memory step "n-memory" works in the cloud only/) as string });
        expect(mockTransactionEm.save).not.toHaveBeenCalled();
      });

      it.each(ways)('%s starts it in the cloud', async (_name, way) => {
        await expect(start(way, null)).resolves.toBeDefined();
      });
    });

    describe('kickoffWithinTransaction backstop (bypass-path regression)', () => {
      // enqueue()/enqueuePartial() reject BEFORE opening a transaction (asserted
      // above via `mockDataSource.transaction` not being called), but
      // TemplateTestRunService.kickoff() and SchedulePollerService's
      // claimAndFire() both call kickoffWithinTransaction directly — bypassing
      // those pre-transaction checks entirely. The guard must also live at this
      // single choke point every run-creation path funnels through, so a
      // KF-tier LLM vertex can never execute against an on-prem agent target no
      // matter which caller reaches it.
      it('rejects a direct kickoffWithinTransaction call (the TemplateTestRunService/scheduler bypass shape) carrying a KF-tier LLM vertex + an on-prem executionTargetAgentId, before any row is written', async () => {
        await expect(
          service.kickoffWithinTransaction(mockTransactionEm as unknown as EntityManager, {
            organizationId: 'org-1',
            flowId: 'flow-1',
            triggeredBy: RunTriggerENUM.TEMPLATE_TEST,
            priorityTier: RunPriorityTierENUM.DEFAULT,
            maxRetries: 0,
            flowSnapshot: KF_TIER_LLM_FLOW_DATA,
            executionTargetAgentId: 'agent-1',
          }),
        ).rejects.toThrow(/KF capability tier.*cloud only/);

        expect(mockTransactionEm.save).not.toHaveBeenCalled();
      });

      it('still allows a direct kickoffWithinTransaction call for a BYO LLM vertex targeting an on-prem agent', async () => {
        const { run } = await service.kickoffWithinTransaction(mockTransactionEm as unknown as EntityManager, {
          organizationId: 'org-1',
          flowId: 'flow-1',
          triggeredBy: RunTriggerENUM.TEMPLATE_TEST,
          priorityTier: RunPriorityTierENUM.DEFAULT,
          maxRetries: 0,
          flowSnapshot: BYO_LLM_FLOW_DATA,
          executionTargetAgentId: 'agent-1',
        });

        expect(run.flowRunId).toBe('fr-1');
      });

      // F1: artifact-destination validation was NOT backstopped at this
      // chokepoint, so TemplateTestRunService.kickoff() (which reaches here
      // directly) skipped it entirely — a template graph with a destination the
      // target runner can't service would enqueue and fail at the worker instead
      // of being rejected at enqueue. The backstop must throw here so the
      // template-test HTTP caller gets a 409, no row written.
      it('rejects a direct kickoffWithinTransaction call (the template-test bypass shape) whose graph fails artifact validation, before any row is written (F1 backstop)', async () => {
        // Construct the failure directly — in Phase 1 the DTO layer would block a
        // LOCAL_FS destination, so drive the validator to the error it will return
        // in Phase 3 to prove the backstop wiring itself works.
        artifactValidationMock.validateForEnqueue.mockResolvedValueOnce({
          errors: [{ type: 'destination_capability_missing', vertexId: 'n1', kind: 'LOCAL_FS' }],
        });

        await expect(
          service.kickoffWithinTransaction(mockTransactionEm as unknown as EntityManager, {
            organizationId: 'org-1',
            flowId: 'flow-1',
            triggeredBy: RunTriggerENUM.TEMPLATE_TEST,
            priorityTier: RunPriorityTierENUM.DEFAULT,
            maxRetries: 0,
            flowSnapshot: SAMPLE_FLOW_DATA,
            executionTargetAgentId: null,
          }),
        ).rejects.toMatchObject({ response: { code: 'destination_capability_missing' } });

        expect(mockTransactionEm.save).not.toHaveBeenCalled();
      });
    });
  });

  // runsenq-4: a partial run executes only the target + its upstream cone (the
  // worker slices upstream from the target), so a KF-tier / artifact-violating
  // vertex DOWNSTREAM of the target never runs and must not block the partial run.
  // enqueuePartial's pre-transaction guard AND kickoffWithinTransaction's backstop
  // are both scoped to that cone (gated on kind===PARTIAL); the whole graph is still
  // persisted as flowSnapshot. Both cone-scopings are load-bearing: the happy-path
  // run flows through both, so reverting EITHER to a whole-graph check turns it RED.
  describe('enqueuePartial cone-scoped guards (runsenq-4)', () => {
    // Target 'up' (non-llm) with a KF-tier LLM vertex 'down-llm' DOWNSTREAM of it.
    const DOWNSTREAM_KF_TIER_GRAPH = {
      nodes: [
        { id: 'up', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'core.halt' } },
        { id: 'down-llm', type: COMPONENT_NODE_TYPE, position: { x: 200, y: 0 }, data: { componentId: 'kineticflux.llm', modelSource: 'KF_TIER' } },
      ],
      edges: [{ id: 'e1', source: 'up', target: 'down-llm', sourceHandle: 'out', targetHandle: 'in' }],
      viewport: { x: 0, y: 0, zoom: 1 },
    };

    it('ALLOWS a partial run whose target is UPSTREAM of a KF-tier LLM vertex, even on an on-prem agent (the downstream vertex never executes)', async () => {
      flowReadRepo.findOne.mockResolvedValueOnce(buildFlow({ executionTargetAgentId: 'agent-1' }));
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: DOWNSTREAM_KF_TIER_GRAPH }));

      const run = await service.enqueuePartial({ organizationId: 'org-1', flowId: 'flow-1', targetVertexId: 'up' });

      expect(run.flowRunId).toBe('fr-1');
    });

    it('STILL rejects when the KF-tier vertex is inside the target’s upstream cone (target = the KF-tier vertex itself)', async () => {
      flowReadRepo.findOne.mockResolvedValueOnce(buildFlow({ executionTargetAgentId: 'agent-1' }));
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: DOWNSTREAM_KF_TIER_GRAPH }));

      await expect(service.enqueuePartial({ organizationId: 'org-1', flowId: 'flow-1', targetVertexId: 'down-llm' })).rejects.toThrow(/KF capability tier.*cloud only/);
      expect(mockDataSource.transaction).not.toHaveBeenCalled();
    });
  });

  describe('enqueuePartial with reuseStrategy=REUSE', () => {
    it('populates seedOutputs and parentFlowRunId when reusable vertices exist', async () => {
      const graphData = makeChain('A', 'B', 'C');
      const hashes = computeHashesFor(graphData);
      const priorRunId = 'fr-prior-reuse';

      flowVersionReadRepo.findOne.mockResolvedValue(buildVersion({ data: graphData }));

      recentRunsGetMany.mockResolvedValueOnce([
        {
          flowRunId: priorRunId,
          status: RunStatusENUM.SUCCEEDED,
          result: { outputs: { A: { value: 1 }, B: { value: 2 } } },
          vertexConfigHashes: hashes,
          enqueuedAt: new Date('2026-05-04T00:00:00Z'),
        } as unknown as FlowRun,
      ]);

      await service.enqueuePartial({
        organizationId: 'org-1',
        flowId: 'flow-1',
        targetVertexId: 'C',
        reuseStrategy: 'REUSE',
      });

      const saved = savedFlowRun();
      expect(saved.seedOutputs).toMatchObject({ A: { value: 1 }, B: { value: 2 } });
      // Single-source reuse (both outputs from one run) → that run is an honest
      // parent. This is the unchanged case; the multi-source case below is F4.
      expect(saved.parentFlowRunId).toBe(priorRunId);
    });

    it('records NO parent (parentFlowRunId null) when reused outputs span >1 distinct source run (F4 lineage)', async () => {
      const graphData = makeChain('A', 'B', 'C');
      const hashes = computeHashesFor(graphData);

      flowVersionReadRepo.findOne.mockResolvedValue(buildVersion({ data: graphData }));

      // Two prior runs, DESC by enqueuedAt (the query orders that way). The newer
      // run supplies A's output but NOT B's; the older run supplies B's. The
      // per-vertex walk-back therefore seeds A from fr-newer and B from fr-older
      // — reuse legitimately spans two runs, so no single parent is honest.
      recentRunsGetMany.mockResolvedValueOnce([
        {
          flowRunId: 'fr-newer',
          status: RunStatusENUM.SUCCEEDED,
          result: { outputs: { A: { value: 1 } } },
          vertexConfigHashes: hashes,
          enqueuedAt: new Date('2026-05-04T00:00:00Z'),
        } as unknown as FlowRun,
        {
          flowRunId: 'fr-older',
          status: RunStatusENUM.SUCCEEDED,
          result: { outputs: { A: { value: 9 }, B: { value: 2 } } },
          vertexConfigHashes: hashes,
          enqueuedAt: new Date('2026-05-03T00:00:00Z'),
        } as unknown as FlowRun,
      ]);

      await service.enqueuePartial({
        organizationId: 'org-1',
        flowId: 'flow-1',
        targetVertexId: 'C',
        reuseStrategy: 'REUSE',
      });

      const saved = savedFlowRun();
      // Both vertices are seeded — A from fr-newer, B from fr-older…
      expect(saved.seedOutputs).toMatchObject({ A: { value: 1 }, B: { value: 2 } });
      // …but provenance spans >1 run, so parentFlowRunId is null, NOT the
      // arbitrary most-recent contributor (fr-newer).
      expect(saved.parentFlowRunId).toBeNull();
    });

    it('leaves seedOutputs null when reuseStrategy is RERUN_ALL', async () => {
      const graphData = makeChain('A', 'B', 'C');
      flowVersionReadRepo.findOne.mockResolvedValue(buildVersion({ data: graphData }));
      recentRunsGetMany.mockResolvedValueOnce([]);

      await service.enqueuePartial({
        organizationId: 'org-1',
        flowId: 'flow-1',
        targetVertexId: 'C',
        reuseStrategy: 'RERUN_ALL',
      });

      const saved = savedFlowRun();
      expect(saved.seedOutputs).toBeNull();
    });
  });

  describe('guard ordering — local deterministic guards precede the budget gate (roulette F2)', () => {
    // The budget gate is a token-svc network round-trip; the KF-tier and
    // artifact guards are pure in-memory checks. A structurally-invalid flow
    // must be rejected with its accurate 400/409/422 WITHOUT paying that round
    // trip (and without a 503 masking the real reason during a token-svc
    // outage). These tests assert the budget mock is never touched on rejection.
    const KF_TIER_SINGLE_VERTEX_DATA = {
      nodes: [{ id: 'n-llm', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.llm', modelSource: 'KF_TIER' } }],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };

    it('enqueue() rejects a bad-artifact flow with 409 without a budget round-trip', async () => {
      artifactValidationMock.validateForEnqueue.mockResolvedValueOnce({
        errors: [{ type: 'destination_capability_missing', vertexId: 'n1', kind: 'LOCAL_FS' }],
      });

      await expect(service.enqueue({ organizationId: 'org-1', flowId: 'flow-1', triggeredBy: RunTriggerENUM.API })).rejects.toMatchObject({ response: { code: 'destination_capability_missing' } });
      expect(budgetGateMock.assertCreditsAvailable).not.toHaveBeenCalled();
      expect(mockDataSource.transaction).not.toHaveBeenCalled();
    });

    it('enqueueSingleVertex() rejects a bad-artifact vertex with 422 without a budget round-trip', async () => {
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: makeGraphWithVertex('v-1') }));
      artifactValidationMock.validateForEnqueue.mockResolvedValueOnce({
        errors: [{ type: 'destination_capability_missing', vertexId: 'v-1', kind: 'LOCAL_FS' }],
      });

      await expect(service.enqueueSingleVertex({ organizationId: 'org-1', flowId: 'flow-1', vertexId: 'v-1' })).rejects.toMatchObject({ response: { code: 'ARTIFACT_VALIDATION_FAILED' } });
      expect(budgetGateMock.assertCreditsAvailable).not.toHaveBeenCalled();
      expect(mockDataSource.transaction).not.toHaveBeenCalled();
    });

    it('enqueueSingleVertex() rejects a KF-tier vertex on an on-prem agent with 400 without a budget round-trip', async () => {
      flowReadRepo.findOne.mockResolvedValueOnce(buildFlow({ executionTargetAgentId: 'agent-1' }));
      flowVersionReadRepo.findOne.mockResolvedValueOnce(buildVersion({ data: KF_TIER_SINGLE_VERTEX_DATA }));

      await expect(service.enqueueSingleVertex({ organizationId: 'org-1', flowId: 'flow-1', vertexId: 'n-llm' })).rejects.toThrow(/KF capability tier.*cloud only/);
      expect(budgetGateMock.assertCreditsAvailable).not.toHaveBeenCalled();
      expect(mockDataSource.transaction).not.toHaveBeenCalled();
    });
  });

  describe('interface validation', () => {
    const ORG = 'org-1';
    const FLOW_ID = 'flow-1';

    it('coerces + defaults inputs for a callable flow', async () => {
      flowVersionReadRepo.findOne.mockResolvedValue(
        buildVersion({
          flowInterface: { callable: true, inputs: [{ name: 'count', type: FlowIoTypeENUM.NUMBER, required: true }], outputs: [], hash: 'h' },
        }),
      );
      await service.enqueue({ organizationId: ORG, flowId: FLOW_ID, triggeredBy: RunTriggerENUM.API, inputs: { count: '5' } });
      // coerced: count '5' → 5
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
      expect(mockTransactionEm.save).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ inputs: expect.objectContaining({ count: 5 }) }) as unknown);
    });

    it('throws 422 and creates no run on a bad input', async () => {
      flowVersionReadRepo.findOne.mockResolvedValue(
        buildVersion({
          flowInterface: { callable: true, inputs: [{ name: 'count', type: FlowIoTypeENUM.NUMBER, required: true }], outputs: [], hash: 'h' },
        }),
      );
      await expect(service.enqueue({ organizationId: ORG, flowId: FLOW_ID, triggeredBy: RunTriggerENUM.API, inputs: { count: 'abc' } })).rejects.toMatchObject({ status: 422, response: { code: 'FLOW_INPUT_VALIDATION_FAILED' } });
      expect(mockTransactionEm.save).not.toHaveBeenCalled();
    });

    it('skips validation for a non-callable flow (back-compat)', async () => {
      flowVersionReadRepo.findOne.mockResolvedValue(buildVersion({ flowInterface: null }));
      await service.enqueue({ organizationId: ORG, flowId: FLOW_ID, triggeredBy: RunTriggerENUM.WEBHOOK, inputs: { anything: true } });
      expect(mockTransactionEm.save).toHaveBeenCalled();
    });

    it('throws 422 FLOW_INTERFACE_SCHEMA_ERROR and creates no run when flowInterfaceInputsToZod throws (malformed ENUM with empty enumValues)', async () => {
      // An ENUM field that reaches flowInterfaceInputsToZod with empty enumValues causes it to throw.
      // The service must catch that synchronous throw and surface it as a 422.
      flowVersionReadRepo.findOne.mockResolvedValue(
        buildVersion({
          flowInterface: {
            callable: true,
            inputs: [{ name: 'e', type: FlowIoTypeENUM.ENUM, required: true, enumValues: [] }],
            outputs: [],
            hash: 'test-hash-schema-error',
          },
        }),
      );
      await expect(service.enqueue({ organizationId: ORG, flowId: FLOW_ID, triggeredBy: RunTriggerENUM.API, inputs: {} })).rejects.toMatchObject({ status: 422, response: { code: 'FLOW_INTERFACE_SCHEMA_ERROR' } });
      expect(mockTransactionEm.save).not.toHaveBeenCalled();
    });

    // Reader-side regression for run 019f7c9b: a LEGACY FlowVersion whose interface was
    // stamped with a lowercase declared type ('string') BEFORE stamp-time normalization
    // existed. flowInterfaceInputsToZod must normalize that legacy type to z.string() so a
    // malformed (double-wrapped) input is rejected — the old z.unknown() fallthrough let it
    // slip through and stored garbage. No republish: the stored interface is exercised as-is.
    it('rejects a double-wrapped object against an already-stamped lowercase interface (FLOW_INPUT_VALIDATION_FAILED)', async () => {
      flowVersionReadRepo.findOne.mockResolvedValue(
        buildVersion({
          flowInterface: { callable: true, inputs: [{ name: 'associateOid', type: 'string' as unknown as FlowIoTypeENUM, required: true }], outputs: [], hash: 'legacy-lowercase-string' },
        }),
      );
      await expect(service.enqueue({ organizationId: ORG, flowId: FLOW_ID, triggeredBy: RunTriggerENUM.API, inputs: { associateOid: { associateOid: 'G3ABC' } } })).rejects.toMatchObject({ status: 422, response: { code: 'FLOW_INPUT_VALIDATION_FAILED' } });
      expect(mockTransactionEm.save).not.toHaveBeenCalled();
    });

    it('accepts a valid string against an already-stamped lowercase interface (normalization, not rejection)', async () => {
      flowVersionReadRepo.findOne.mockResolvedValue(
        buildVersion({
          flowInterface: { callable: true, inputs: [{ name: 'associateOid', type: 'string' as unknown as FlowIoTypeENUM, required: true }], outputs: [], hash: 'legacy-lowercase-string' },
        }),
      );
      await service.enqueue({ organizationId: ORG, flowId: FLOW_ID, triggeredBy: RunTriggerENUM.API, inputs: { associateOid: 'G3ABC' } });
      expect(mockTransactionEm.save).toHaveBeenCalled();
    });
  });
});
