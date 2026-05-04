import { getQueueToken } from '@nestjs/bullmq';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { COMPONENT_NODE_TYPE, Flow, FlowRun, FlowRunKindENUM, Organization, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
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

describe('RunsEnqueueService', () => {
  let service: RunsEnqueueService;
  let runsRepo: jest.Mocked<Pick<Repository<FlowRun>, 'create' | 'save'>>;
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
      ).rejects.toMatchObject({ response: { code: 'VERTEX_NOT_FOUND' } });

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
});
