import { NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import {
  FlowRun,
  RunPriorityTierENUM,
  RunStatusENUM,
  RunTriggerENUM,
} from '@integrationbuilder/shared-dto';
import { Repository } from 'typeorm';
import { RunsEnqueueService } from './runsEnqueue.service';
import { RunsRerunService } from './runsRerun.service';

describe('RunsRerunService', () => {
  let service: RunsRerunService;
  let runsReadRepo: jest.Mocked<Pick<Repository<FlowRun>, 'findOne'>>;
  const enqueue = { enqueue: jest.fn() };

  beforeEach(async () => {
    enqueue.enqueue.mockReset();
    runsReadRepo = { findOne: jest.fn() };

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        RunsRerunService,
        {
          provide: getRepositoryToken(FlowRun, 'read'),
          useValue: runsReadRepo,
        },
        { provide: RunsEnqueueService, useValue: enqueue },
      ],
    }).compile();

    service = moduleRef.get(RunsRerunService);
  });

  const original: FlowRun = {
    flowRunId: 'fr-orig',
    organizationId: 'org-1',
    flowId: 'flow-1',
    inputs: { hello: 'world' },
    status: RunStatusENUM.FAILED,
    triggeredBy: RunTriggerENUM.API,
    priorityTier: RunPriorityTierENUM.DEFAULT,
    attempt: 3,
    maxRetries: 3,
    autoRetry: true,
    actorUserId: null,
    parentFlowRunId: null,
    result: null,
    error: { type: 'Boom', message: 'kaboom' },
    timeoutSeconds: null,
    workerId: null,
    startedAt: null,
    finishedAt: null,
    heartbeatAt: null,
  };

  it('creates a new FlowRun with parentFlowRunId + MANUAL_RERUN, inputs copied from parent', async () => {
    runsReadRepo.findOne.mockResolvedValueOnce(original);
    enqueue.enqueue.mockResolvedValueOnce({ flowRunId: 'fr-new' });

    const out = await service.rerun('org-1', 'fr-orig', {});

    expect(enqueue.enqueue).toHaveBeenCalledWith({
      organizationId: 'org-1',
      flowId: 'flow-1',
      actorUserId: undefined,
      inputs: { hello: 'world' },
      triggeredBy: RunTriggerENUM.MANUAL_RERUN,
      parentFlowRunId: 'fr-orig',
    });
    expect(out.flowRunId).toBe('fr-new');
  });

  it('overrides inputs when caller provides them', async () => {
    runsReadRepo.findOne.mockResolvedValueOnce(original);
    enqueue.enqueue.mockResolvedValueOnce({ flowRunId: 'fr-new2' });

    await service.rerun(
      'org-1',
      'fr-orig',
      { inputs: { override: true } },
      'user-7',
    );

    expect(enqueue.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        inputs: { override: true },
        actorUserId: 'user-7',
        triggeredBy: RunTriggerENUM.MANUAL_RERUN,
        parentFlowRunId: 'fr-orig',
      }),
    );
  });

  it('throws NotFoundException when original run is in a different org', async () => {
    runsReadRepo.findOne.mockResolvedValueOnce(null);
    await expect(service.rerun('org-2', 'fr-orig', {})).rejects.toThrow(
      NotFoundException,
    );
    expect(enqueue.enqueue).not.toHaveBeenCalled();
  });
});
