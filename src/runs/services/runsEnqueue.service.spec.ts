import { getQueueToken } from '@nestjs/bullmq';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { COMPONENT_NODE_TYPE, Flow, FlowRun, FlowRunKindENUM, Organization, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM, computeVertexConfigHash } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/ibEventEmitterV2.service';
import { RunsEnqueueService } from './runsEnqueue.service';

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

// ---------------------------------------------------------------------------
// Helpers for previewReuse tests
// ---------------------------------------------------------------------------

import { ALL_MANIFESTS as RUNNER_MANIFESTS } from '@kineticflux/runner';
import type { ComponentManifestDTO } from '@kineticflux/shared-dto';

const TEST_MANIFEST_BY_ID = new Map<string, ComponentManifestDTO>(
  (RUNNER_MANIFESTS as ReadonlyArray<ComponentManifestDTO>).map((m) => [m.componentId, m] as const),
);
// Use a real componentId so production's manifest registry returns a hit.
const TEST_COMPONENT_ID = 'core.halt';

/**
 * Builds a linear chain flow graph: A → B → C …
 * Each node uses TEST_COMPONENT_ID so the hash function finds a manifest.
 * Distinct hashes still result from distinct incoming edges per node.
 */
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

/**
 * Computes hashes via the same algorithm + manifest registry the production
 * code uses. If the production code drifts (e.g., switches version source),
 * this helper must drift with it — otherwise tests pass while the real
 * cache lookup misses every time.
 */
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
    hashes[node.id] = computeVertexConfigHash(
      { componentId, manifestVersion: String(manifest.version), data },
      incoming,
    );
  }
  return hashes;
}

// ---------------------------------------------------------------------------

describe('RunsEnqueueService', () => {
  let service: RunsEnqueueService;
  let runsRepo: jest.Mocked<Pick<Repository<FlowRun>, 'create' | 'save'>>;
  let runsReadRepo: jest.Mocked<Pick<Repository<FlowRun>, 'find'>>;
  let orgReadRepo: jest.Mocked<Pick<Repository<Organization>, 'findOne'>>;
  let flowReadRepo: jest.Mocked<Pick<Repository<Flow>, 'findOne'>>;
  const queues = {
    'runs-default': { add: jest.fn() },
    'runs-high': { add: jest.fn() },
    'runs-low': { add: jest.fn() },
  };
  const events = { sendMessage: jest.fn() };

  beforeEach(async () => {
    queues['runs-default'].add.mockReset();
    queues['runs-high'].add.mockReset();
    queues['runs-low'].add.mockReset();
    events.sendMessage.mockReset();

    runsRepo = {
      create: jest.fn((x) => x as FlowRun),
      save: jest.fn(async (x) => ({ ...x, flowRunId: 'fr-1' }) as FlowRun),
    };
    runsReadRepo = {
      find: jest.fn(async () => [] as FlowRun[]),
    };
    orgReadRepo = {
      findOne: jest.fn(
        async () =>
          ({
            organizationId: 'org-1',
            runsPriorityTier: RunPriorityTierENUM.DEFAULT,
            runsMaxConcurrent: 5,
          }) as Organization,
      ),
    };
    flowReadRepo = {
      findOne: jest.fn(
        async () =>
          ({
            flowId: 'flow-1',
            organizationId: 'org-1',
            isActive: true,
            data: SAMPLE_FLOW_DATA,
          }) as unknown as Flow,
      ),
    };

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        RunsEnqueueService,
        { provide: getRepositoryToken(FlowRun), useValue: runsRepo },
        { provide: getRepositoryToken(FlowRun, 'read'), useValue: runsReadRepo },
        {
          provide: getRepositoryToken(Organization, 'read'),
          useValue: orgReadRepo,
        },
        { provide: getRepositoryToken(Flow, 'read'), useValue: flowReadRepo },
        {
          provide: getQueueToken('runs-default'),
          useValue: queues['runs-default'],
        },
        { provide: getQueueToken('runs-high'), useValue: queues['runs-high'] },
        { provide: getQueueToken('runs-low'), useValue: queues['runs-low'] },
        { provide: KFEventEmitterV2, useValue: events },
      ],
    }).compile();

    service = moduleRef.get(RunsEnqueueService);
  });

  it('snapshots org priority tier onto the FlowRun and adds to runs-default', async () => {
    const run = await service.enqueue({
      organizationId: 'org-1',
      flowId: 'flow-1',
      triggeredBy: RunTriggerENUM.API,
    });

    expect(runsRepo.save).toHaveBeenCalledTimes(1);
    const saved = runsRepo.save.mock.calls[0][0] as Partial<FlowRun>;
    expect(saved.priorityTier).toBe(RunPriorityTierENUM.DEFAULT);
    expect(saved.status).toBe(RunStatusENUM.QUEUED);
    expect(saved.attempt).toBe(1);
    expect(saved.triggeredBy).toBe(RunTriggerENUM.API);
    expect(saved.flowSnapshot).toBe(SAMPLE_FLOW_DATA); // spec § 9.1 — frozen at enqueue
    expect(flowReadRepo.findOne).toHaveBeenCalledWith({
      where: { flowId: 'flow-1', organizationId: 'org-1' },
    });
    expect(run.flowRunId).toBe('fr-1');

    expect(queues['runs-default'].add).toHaveBeenCalledTimes(1);
    expect(queues['runs-default'].add).toHaveBeenCalledWith(
      'run',
      { flowRunId: 'fr-1' },
      expect.objectContaining({
        removeOnComplete: { age: 3600 },
        removeOnFail: { age: 86400 },
        attempts: 1,
      }),
    );
    expect(queues['runs-high'].add).not.toHaveBeenCalled();
    expect(queues['runs-low'].add).not.toHaveBeenCalled();

    expect(events.sendMessage).toHaveBeenCalledWith('run.enqueued', {
      flowRunId: 'fr-1',
      organizationId: 'org-1',
    });
  });

  it('routes HIGH-tier orgs to runs-high', async () => {
    orgReadRepo.findOne.mockResolvedValueOnce({
      organizationId: 'org-2',
      runsPriorityTier: RunPriorityTierENUM.HIGH,
      runsMaxConcurrent: 5,
    } as Organization);

    await service.enqueue({
      organizationId: 'org-2',
      flowId: 'flow-1',
      triggeredBy: RunTriggerENUM.MANUAL_UI,
    });

    expect(queues['runs-high'].add).toHaveBeenCalledTimes(1);
    expect(queues['runs-default'].add).not.toHaveBeenCalled();
    const saved = runsRepo.save.mock.calls[0][0] as Partial<FlowRun>;
    expect(saved.priorityTier).toBe(RunPriorityTierENUM.HIGH);
  });

  it('respects an explicit priorityTier override on the input', async () => {
    await service.enqueue({
      organizationId: 'org-1',
      flowId: 'flow-1',
      triggeredBy: RunTriggerENUM.API,
      priorityTier: RunPriorityTierENUM.LOW,
    });
    expect(queues['runs-low'].add).toHaveBeenCalledTimes(1);
    const saved = runsRepo.save.mock.calls[0][0] as Partial<FlowRun>;
    expect(saved.priorityTier).toBe(RunPriorityTierENUM.LOW);
  });

  it('throws NotFoundException when the org does not exist', async () => {
    orgReadRepo.findOne.mockResolvedValueOnce(null);
    await expect(
      service.enqueue({
        organizationId: 'org-x',
        flowId: 'flow-1',
        triggeredBy: RunTriggerENUM.API,
      }),
    ).rejects.toThrow(/Organization/);
  });

  it('throws NotFoundException when the flow does not exist (or belongs to another org)', async () => {
    flowReadRepo.findOne.mockResolvedValueOnce(null);
    await expect(
      service.enqueue({
        organizationId: 'org-1',
        flowId: 'flow-x',
        triggeredBy: RunTriggerENUM.API,
      }),
    ).rejects.toThrow(/Flow/);
    expect(runsRepo.save).not.toHaveBeenCalled();
    expect(queues['runs-default'].add).not.toHaveBeenCalled();
  });

  it('rejects enqueue with 409 FLOW_DISABLED when flow.isActive is false', async () => {
    flowReadRepo.findOne.mockResolvedValueOnce({
      flowId: 'flow-1',
      organizationId: 'org-1',
      isActive: false,
      data: SAMPLE_FLOW_DATA,
    } as unknown as Flow);

    await expect(
      service.enqueue({
        organizationId: 'org-1',
        flowId: 'flow-1',
        triggeredBy: RunTriggerENUM.API,
      }),
    ).rejects.toMatchObject({
      status: 409,
      response: { code: 'FLOW_DISABLED' },
    });
    expect(runsRepo.save).not.toHaveBeenCalled();
    expect(queues['runs-default'].add).not.toHaveBeenCalled();
  });

  describe('enqueuePartial', () => {
    it('inserts a FlowRun with kind=PARTIAL, sets targetVertexId, snapshots full flow', async () => {
      const graphData = makeGraphWithVertex('vertex-A');
      flowReadRepo.findOne.mockResolvedValueOnce({
        flowId: 'flow-1',
        organizationId: 'org-1',
        isActive: true,
        data: graphData,
      } as unknown as Flow);

      const run = await service.enqueuePartial({
        organizationId: 'org-1',
        flowId: 'flow-1',
        targetVertexId: 'vertex-A',
        actorUserId: 'user-1',
      });

      expect(run.kind).toBe(FlowRunKindENUM.PARTIAL);
      expect(run.targetVertexId).toBe('vertex-A');
      expect(run.flowSnapshot).toEqual(graphData);

      expect(events.sendMessage).toHaveBeenCalledWith(
        'run.partial.enqueued',
        expect.objectContaining({ flowRunId: run.flowRunId }),
      );
      expect(queues['runs-default'].add).toHaveBeenCalledWith(
        'run',
        { flowRunId: run.flowRunId },
        expect.anything(),
      );
    });

    it('throws NotFound when targetVertexId is not in flow.data.nodes', async () => {
      const graphData = makeGraphWithVertex('vertex-A');
      flowReadRepo.findOne.mockResolvedValueOnce({
        flowId: 'flow-1',
        organizationId: 'org-1',
        isActive: true,
        data: graphData,
      } as unknown as Flow);

      await expect(
        service.enqueuePartial({
          organizationId: 'org-1',
          flowId: 'flow-1',
          targetVertexId: 'vertex-NOPE',
        }),
      ).rejects.toMatchObject({ response: { code: 'INVALID_PARTIAL_TARGET' } });

      expect(runsRepo.save).not.toHaveBeenCalled();
      expect(queues['runs-default'].add).not.toHaveBeenCalled();
    });

    it('throws BadRequest when targetVertexId references a non-component node', async () => {
      const graphData = makeGraphWithTriggerVertex('trigger-A');
      flowReadRepo.findOne.mockResolvedValueOnce({
        flowId: 'flow-1',
        organizationId: 'org-1',
        isActive: true,
        data: graphData,
      } as unknown as Flow);

      await expect(
        service.enqueuePartial({
          organizationId: 'org-1',
          flowId: 'flow-1',
          targetVertexId: 'trigger-A',
        }),
      ).rejects.toMatchObject({ response: { code: 'INVALID_PARTIAL_TARGET' } });

      expect(runsRepo.save).not.toHaveBeenCalled();
      expect(queues['runs-default'].add).not.toHaveBeenCalled();
    });

    it('throws Conflict when flow is disabled', async () => {
      const graphData = makeGraphWithVertex('vertex-A');
      flowReadRepo.findOne.mockResolvedValueOnce({
        flowId: 'flow-1',
        organizationId: 'org-1',
        isActive: false,
        data: graphData,
      } as unknown as Flow);

      await expect(
        service.enqueuePartial({
          organizationId: 'org-1',
          flowId: 'flow-1',
          targetVertexId: 'vertex-A',
        }),
      ).rejects.toMatchObject({ response: { code: 'FLOW_DISABLED' } });

      expect(runsRepo.save).not.toHaveBeenCalled();
      expect(queues['runs-default'].add).not.toHaveBeenCalled();
    });
  });

  describe('previewReuse', () => {
    it('returns reusable=[] when there are no prior successful runs', async () => {
      const graphData = makeChain('A', 'B', 'C');
      flowReadRepo.findOne.mockResolvedValueOnce({
        flowId: 'flow-1',
        organizationId: 'org-1',
        isActive: true,
        data: graphData,
      } as unknown as Flow);
      runsReadRepo.find.mockResolvedValueOnce([]);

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
      flowReadRepo.findOne.mockResolvedValueOnce({
        flowId: 'flow-1',
        organizationId: 'org-1',
        isActive: true,
        data: graphData,
      } as unknown as Flow);
      const now = new Date();
      runsReadRepo.find.mockResolvedValueOnce([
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
      expect(result.lastRunAt).toBeInstanceOf(Date);
      expect(result.primarySourceRunId).toBe('fr-prior-1');
      expect(result.seedOutputs).toMatchObject({ A: { value: 1 }, B: { value: 2 } });
    });

    it('applies transitive invalidation: ancestor with hash mismatch invalidates descendants', async () => {
      const graphData = makeChain('A', 'B', 'C');
      const hashes = computeHashesFor(graphData);
      flowReadRepo.findOne.mockResolvedValueOnce({
        flowId: 'flow-1',
        organizationId: 'org-1',
        isActive: true,
        data: graphData,
      } as unknown as Flow);
      runsReadRepo.find.mockResolvedValueOnce([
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

      // A has stale hash → not reusable. B depends on A → also not reusable.
      expect(result.reusable).toEqual([]);
      expect(result.mustReExecute.sort()).toEqual(['A', 'B', 'C']);
    });

    it('walks back across the most recent N runs per-vertex to find matching outputs', async () => {
      const graphData = makeChain('A', 'B', 'C');
      const hashes = computeHashesFor(graphData);
      flowReadRepo.findOne.mockResolvedValueOnce({
        flowId: 'flow-1',
        organizationId: 'org-1',
        isActive: true,
        data: graphData,
      } as unknown as Flow);
      // Two separate runs: one has A's output, one has B's output
      const olderRun = {
        flowRunId: 'fr-older',
        status: RunStatusENUM.SUCCEEDED,
        result: { outputs: { A: { value: 1 } } },
        vertexConfigHashes: { A: hashes.A },
        enqueuedAt: new Date(Date.now() - 60_000),
      } as unknown as FlowRun;
      const newerRun = {
        flowRunId: 'fr-newer',
        status: RunStatusENUM.SUCCEEDED,
        result: { outputs: { B: { value: 2 } } },
        vertexConfigHashes: { B: hashes.B },
        enqueuedAt: new Date(Date.now() - 30_000),
      } as unknown as FlowRun;
      // Sorted DESC by enqueuedAt, so newer first
      runsReadRepo.find.mockResolvedValueOnce([newerRun, olderRun]);

      const result = await service.previewReuse({
        organizationId: 'org-1',
        flowId: 'flow-1',
        targetVertexId: 'C',
      });

      expect(result.reusable.sort()).toEqual(['A', 'B']);
      expect(result.mustReExecute).toEqual(['C']);
    });
  });

  describe('enqueuePartial with reuseStrategy=REUSE', () => {
    it('populates seedOutputs and parentFlowRunId when reusable vertices exist', async () => {
      const graphData = makeChain('A', 'B', 'C');
      const hashes = computeHashesFor(graphData);
      const priorRunId = 'fr-prior-reuse';
      const priorRunAt = new Date('2026-05-04T00:00:00Z');

      flowReadRepo.findOne.mockResolvedValue({
        flowId: 'flow-1',
        organizationId: 'org-1',
        isActive: true,
        data: graphData,
      } as unknown as Flow);

      runsReadRepo.find.mockResolvedValueOnce([
        {
          flowRunId: priorRunId,
          status: RunStatusENUM.SUCCEEDED,
          result: { outputs: { A: { value: 1 }, B: { value: 2 } } },
          vertexConfigHashes: hashes,
          enqueuedAt: priorRunAt,
        } as unknown as FlowRun,
      ]);

      await service.enqueuePartial({
        organizationId: 'org-1',
        flowId: 'flow-1',
        targetVertexId: 'C',
        reuseStrategy: 'REUSE',
      });

      const saved = runsRepo.save.mock.calls[0][0] as Partial<FlowRun>;
      expect(saved.seedOutputs).toMatchObject({ A: { value: 1 }, B: { value: 2 } });
      expect(saved.parentFlowRunId).toBe(priorRunId);
    });

    it('does NOT populate seedOutputs when reuseStrategy is RERUN_ALL', async () => {
      const graphData = makeChain('A', 'B', 'C');
      const hashes = computeHashesFor(graphData);

      flowReadRepo.findOne.mockResolvedValue({
        flowId: 'flow-1',
        organizationId: 'org-1',
        isActive: true,
        data: graphData,
      } as unknown as Flow);

      runsReadRepo.find.mockResolvedValueOnce([
        {
          flowRunId: 'fr-prior',
          status: RunStatusENUM.SUCCEEDED,
          result: { outputs: { A: { value: 1 } } },
          vertexConfigHashes: hashes,
          enqueuedAt: new Date(),
        } as unknown as FlowRun,
      ]);

      await service.enqueuePartial({
        organizationId: 'org-1',
        flowId: 'flow-1',
        targetVertexId: 'C',
        reuseStrategy: 'RERUN_ALL',
      });

      const saved = runsRepo.save.mock.calls[0][0] as Partial<FlowRun>;
      expect(saved.seedOutputs).toBeNull();
      expect(saved.parentFlowRunId).toBeNull();
    });

    it('leaves seedOutputs null and parentFlowRunId null when no reusable vertices found', async () => {
      const graphData = makeChain('A', 'B', 'C');

      flowReadRepo.findOne.mockResolvedValue({
        flowId: 'flow-1',
        organizationId: 'org-1',
        isActive: true,
        data: graphData,
      } as unknown as Flow);

      // No prior runs → previewReuse returns seedOutputs=undefined
      runsReadRepo.find.mockResolvedValueOnce([]);

      await service.enqueuePartial({
        organizationId: 'org-1',
        flowId: 'flow-1',
        targetVertexId: 'C',
        reuseStrategy: 'REUSE',
      });

      const saved = runsRepo.save.mock.calls[0][0] as Partial<FlowRun>;
      expect(saved.seedOutputs).toBeNull();
      expect(saved.parentFlowRunId).toBeNull();
    });
  });
});
