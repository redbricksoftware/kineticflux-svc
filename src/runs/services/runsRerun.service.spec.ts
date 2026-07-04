import { NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { FlowRun, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { RunsEnqueueService } from './runsEnqueue.service.js';
import { RunsRerunService } from './runsRerun.service.js';
import { PayloadOffloadService } from '../../payloadOffload/services/payloadOffload.service.js';

describe('RunsRerunService', () => {
  let service: RunsRerunService;
  let runsReadRepo: jest.Mocked<Pick<Repository<FlowRun>, 'findOne'>>;
  const enqueue = { enqueue: jest.fn() };
  // Default: rehydrate is a pass-through (inputs were not offloaded).
  const payloadOffload = { rehydrate: jest.fn((_org: string, v: unknown) => Promise.resolve(v)) };

  beforeEach(async () => {
    enqueue.enqueue.mockReset();
    payloadOffload.rehydrate.mockReset();
    payloadOffload.rehydrate.mockImplementation((_org: string, v: unknown) => Promise.resolve(v));
    runsReadRepo = { findOne: jest.fn() };

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        RunsRerunService,
        {
          provide: getRepositoryToken(FlowRun, 'read'),
          useValue: runsReadRepo,
        },
        { provide: RunsEnqueueService, useValue: enqueue },
        { provide: PayloadOffloadService, useValue: payloadOffload },
      ],
    }).compile();

    service = moduleRef.get(RunsRerunService);
  });

  const original = {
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
  } as unknown as FlowRun;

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
      triggerId: null,
      parentFlowRunId: 'fr-orig',
    });
    expect(out.flowRunId).toBe('fr-new');
  });

  it('overrides inputs when caller provides them', async () => {
    runsReadRepo.findOne.mockResolvedValueOnce(original);
    enqueue.enqueue.mockResolvedValueOnce({ flowRunId: 'fr-new2' });

    await service.rerun('org-1', 'fr-orig', { inputs: { override: true } }, 'user-7');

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
    await expect(service.rerun('org-2', 'fr-orig', {})).rejects.toThrow(NotFoundException);
    expect(enqueue.enqueue).not.toHaveBeenCalled();
  });

  // ── SVC-BUG-015: rehydrate offloaded inputs before re-enqueue ─────────────
  it('rehydrates offloaded inputs (a $ref marker) before re-enqueue', async () => {
    const offloaded = { $ref: 's3://bucket/payloads/org-1/nonce-9/inputs.json.gz', sizeBytes: 999_999 } as unknown;
    runsReadRepo.findOne.mockResolvedValueOnce({ ...original, inputs: offloaded } as unknown as FlowRun);
    // rehydrate resolves the marker to the real inputs
    payloadOffload.rehydrate.mockResolvedValueOnce({ big: 'payload' });
    enqueue.enqueue.mockResolvedValueOnce({ flowRunId: 'fr-new3' });

    await service.rerun('org-1', 'fr-orig', {});

    expect(payloadOffload.rehydrate).toHaveBeenCalledWith('org-1', offloaded);
    expect(enqueue.enqueue).toHaveBeenCalledWith(expect.objectContaining({ inputs: { big: 'payload' } }));
  });

  it('does not rehydrate when the caller supplies explicit inputs', async () => {
    runsReadRepo.findOne.mockResolvedValueOnce(original);
    enqueue.enqueue.mockResolvedValueOnce({ flowRunId: 'fr-new4' });

    await service.rerun('org-1', 'fr-orig', { inputs: { override: true } });

    expect(payloadOffload.rehydrate).not.toHaveBeenCalled();
    expect(enqueue.enqueue).toHaveBeenCalledWith(expect.objectContaining({ inputs: { override: true } }));
  });
});
