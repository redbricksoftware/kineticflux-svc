import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { HttpStatus } from '@nestjs/common';
import { FlowRun, RunPriorityTierENUM, RunStatusENUM } from '@kineticflux/shared-dto';

// Mock @kineticflux/runner to avoid ESM transitive resolution issues
jest.mock('@kineticflux/runner', () => ({ ALL_MANIFESTS: [], augmentAllManifestsWithErrorPort: (m: ReadonlyArray<unknown>) => m }));

import { RunsBulkRerunService } from './runsBulkRerun.service.js';
import { RunsEnqueueService } from './runsEnqueue.service.js';
import { PayloadOffloadService } from '../../payloadOffload/services/payloadOffload.service.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';
import { ORG_RUN_RATE_LIMIT_PER_MIN } from '../guards/org-run-rate-limit.util.js';

describe('RunsBulkRerunService', () => {
  let service: RunsBulkRerunService;
  const mockEnqueue = { enqueue: jest.fn() };
  const mockPayloadOffload = { rehydrate: jest.fn() };
  const mockRepo = {
    find: jest.fn(),
    createQueryBuilder: jest.fn(),
  };
  const mockRedis = { eval: jest.fn() };

  beforeEach(async () => {
    jest.resetAllMocks();
    // Default: rehydrate is a pass-through (inputs were not offloaded).
    mockPayloadOffload.rehydrate.mockImplementation((_org: string, v: unknown) => Promise.resolve(v));
    // Default: under the cap, whatever weight is debited.
    mockRedis.eval.mockResolvedValue(1);
    const module = await Test.createTestingModule({
      providers: [
        RunsBulkRerunService,
        { provide: RunsEnqueueService, useValue: mockEnqueue },
        { provide: getRepositoryToken(FlowRun, 'read'), useValue: mockRepo },
        { provide: PayloadOffloadService, useValue: mockPayloadOffload },
        { provide: IB_REDIS_CLIENT, useValue: mockRedis },
      ],
    }).compile();
    service = module.get(RunsBulkRerunService);
  });

  describe('SVC-SEC-049/208 — per-org rate limit weighted by the resolved run count', () => {
    it('debits the unique requested id count as tokens BEFORE doing any DB lookup', async () => {
      mockRepo.find.mockResolvedValue([]);
      await service.rerunBulk('org-1', ['run-1', 'run-2', 'run-3'], 'user-1');
      expect(mockRedis.eval).toHaveBeenCalledWith(expect.any(String), 1, 'kf:run:org:org-1:rl', '60', '3');
      // The debit call happened before the DB find — invocation-order check via mock.invocationCallOrder.
      const evalOrder = mockRedis.eval.mock.invocationCallOrder[0];
      const findOrder = mockRepo.find.mock.invocationCallOrder[0];
      expect(evalOrder).toBeLessThan(findOrder);
    });

    it('de-duplicates ids before weighting the debit', async () => {
      mockRepo.find.mockResolvedValue([]);
      await service.rerunBulk('org-1', ['run-1', 'run-1', 'run-1'], 'user-1');
      expect(mockRedis.eval).toHaveBeenCalledWith(expect.any(String), 1, 'kf:run:org:org-1:rl', '60', '1');
    });

    it('is a no-op debit (no Redis call, no rejection) for an empty id list — rerunFailed resolving zero matching rows costs nothing', async () => {
      mockRepo.find.mockResolvedValue([]);
      const result = await service.rerunBulk('org-1', [], 'user-1');
      expect(mockRedis.eval).not.toHaveBeenCalled();
      expect(result).toEqual({ accepted: [], rejected: [] });
    });

    it('throws 429 ORG_RUN_RATE_LIMIT_EXCEEDED and never touches the DB when the weighted debit exceeds the cap', async () => {
      mockRedis.eval.mockResolvedValueOnce(ORG_RUN_RATE_LIMIT_PER_MIN + 1);
      await expect(service.rerunBulk('org-1', ['run-1'], 'user-1')).rejects.toMatchObject({
        status: HttpStatus.TOO_MANY_REQUESTS,
        response: { code: 'ORG_RUN_RATE_LIMIT_EXCEEDED' },
      });
      expect(mockRepo.find).not.toHaveBeenCalled();
    });

    it('fails CLOSED (429) on a Redis error, same as the single-run guard', async () => {
      mockRedis.eval.mockRejectedValueOnce(new Error('redis: ECONNREFUSED'));
      await expect(service.rerunBulk('org-1', ['run-1'], 'user-1')).rejects.toMatchObject({ status: HttpStatus.TOO_MANY_REQUESTS });
      expect(mockRepo.find).not.toHaveBeenCalled();
    });

    it('rerunFailed funnels through the SAME weighted debit — a 500-row window costs 500 tokens in one call, not 500 separate 1-token debits', async () => {
      const qb = {
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        select: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue(Array.from({ length: 500 }, (_, i) => ({ flowRunId: `run-${i}`, flowId: 'flow-1', inputs: {}, status: RunStatusENUM.FAILED }))),
      };
      mockRepo.createQueryBuilder.mockReturnValue(qb);
      mockRepo.find.mockResolvedValue(Array.from({ length: 500 }, (_, i) => ({ flowRunId: `run-${i}`, flowId: 'flow-1', inputs: {}, status: RunStatusENUM.FAILED })));
      mockEnqueue.enqueue.mockResolvedValue({ flowRunId: 'new-run' });

      await service.rerunFailed('org-1', 'flow-1', new Date('2026-01-01'), new Date('2026-01-02'), 'user-1');

      expect(mockRedis.eval).toHaveBeenCalledTimes(1);
      expect(mockRedis.eval).toHaveBeenCalledWith(expect.any(String), 1, 'kf:run:org:org-1:rl', '60', '500');
    });
  });

  it('rejects IDs that do not exist in the org', async () => {
    mockRepo.find.mockResolvedValue([]);
    const result = await service.rerunBulk('org-1', ['nonexistent'], 'user-1');
    expect(result.accepted).toHaveLength(0);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0].reason).toContain('not found');
  });

  it('re-enqueues valid runs and returns new IDs', async () => {
    const fakeRun = { flowRunId: 'run-1', flowId: 'flow-1', inputs: {}, organizationId: 'org-1', status: RunStatusENUM.FAILED };
    mockRepo.find.mockResolvedValue([fakeRun]);
    mockEnqueue.enqueue.mockResolvedValue({ flowRunId: 'new-run-1' });
    const result = await service.rerunBulk('org-1', ['run-1'], 'user-1');
    expect(result.accepted).toEqual(['new-run-1']);
    expect(result.rejected).toHaveLength(0);
  });

  it('rejects runs that are not in a terminal status', async () => {
    const fakeRun = { flowRunId: 'run-1', flowId: 'flow-1', inputs: {}, organizationId: 'org-1', status: RunStatusENUM.RUNNING };
    mockRepo.find.mockResolvedValue([fakeRun]);
    const result = await service.rerunBulk('org-1', ['run-1'], 'user-1');
    expect(result.accepted).toHaveLength(0);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0].reason).toContain('cannot rerun');
  });

  it('rehydrates offloaded inputs (a $ref marker) before re-enqueue (SVC-BUG-015)', async () => {
    const offloaded = { $ref: 's3://bucket/payloads/org-1/nonce-9/inputs.json.gz', sizeBytes: 999_999 };
    const fakeRun = { flowRunId: 'run-1', flowId: 'flow-1', inputs: offloaded, organizationId: 'org-1', status: RunStatusENUM.FAILED };
    mockRepo.find.mockResolvedValue([fakeRun]);
    mockPayloadOffload.rehydrate.mockResolvedValueOnce({ big: 'payload' });
    mockEnqueue.enqueue.mockResolvedValue({ flowRunId: 'new-run-1' });

    const result = await service.rerunBulk('org-1', ['run-1'], 'user-1');

    expect(mockPayloadOffload.rehydrate).toHaveBeenCalledWith('org-1', offloaded);
    expect(mockEnqueue.enqueue).toHaveBeenCalledWith(expect.objectContaining({ inputs: { big: 'payload' } }));
    expect(result.accepted).toEqual(['new-run-1']);
  });

  it('selects rootFlowRunId + rerun knobs so they can be carried to the new run', async () => {
    mockRepo.find.mockResolvedValue([]);
    await service.rerunBulk('org-1', [], 'user-1');
    expect(mockRepo.find).toHaveBeenCalledWith(
      expect.objectContaining({
        select: {
          flowRunId: true,
          flowId: true,
          inputs: true,
          status: true,
          rootFlowRunId: true,
          timeoutSeconds: true,
          priorityTier: true,
          autoRetry: true,
          maxRetries: true,
        },
      }),
    );
  });

  it('stamps rootFlowRunId (falling back to the run itself) and carries timeoutSeconds/priorityTier/autoRetry/maxRetries into the new enqueue', async () => {
    const fakeRun = {
      flowRunId: 'run-1',
      flowId: 'flow-1',
      inputs: {},
      organizationId: 'org-1',
      status: RunStatusENUM.FAILED,
      rootFlowRunId: null,
      timeoutSeconds: 120,
      priorityTier: RunPriorityTierENUM.HIGH,
      autoRetry: true,
      maxRetries: 3,
    };
    mockRepo.find.mockResolvedValue([fakeRun]);
    mockEnqueue.enqueue.mockResolvedValue({ flowRunId: 'new-run-1' });

    await service.rerunBulk('org-1', ['run-1'], 'user-1');

    expect(mockEnqueue.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        rootFlowRunId: 'run-1',
        timeoutSeconds: 120,
        priorityTier: RunPriorityTierENUM.HIGH,
        autoRetry: true,
        maxRetries: 3,
      }),
    );
  });

  it('stamps rootFlowRunId from an already-chained run (existing root wins over self) and maps a null timeoutSeconds to undefined', async () => {
    const fakeRun = {
      flowRunId: 'run-2',
      flowId: 'flow-1',
      inputs: {},
      organizationId: 'org-1',
      status: RunStatusENUM.FAILED,
      rootFlowRunId: 'run-root',
      timeoutSeconds: null,
      priorityTier: RunPriorityTierENUM.DEFAULT,
      autoRetry: false,
      maxRetries: 0,
    };
    mockRepo.find.mockResolvedValue([fakeRun]);
    mockEnqueue.enqueue.mockResolvedValue({ flowRunId: 'new-run-2' });

    await service.rerunBulk('org-1', ['run-2'], 'user-1');

    expect(mockEnqueue.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        rootFlowRunId: 'run-root',
        timeoutSeconds: undefined,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        autoRetry: false,
        maxRetries: 0,
      }),
    );
  });

  it('handles a mix of valid and invalid runs', async () => {
    const failedRun = { flowRunId: 'run-1', flowId: 'flow-1', inputs: {}, organizationId: 'org-1', status: RunStatusENUM.FAILED };
    const runningRun = { flowRunId: 'run-2', flowId: 'flow-1', inputs: {}, organizationId: 'org-1', status: RunStatusENUM.RUNNING };
    mockRepo.find.mockResolvedValue([failedRun, runningRun]);
    mockEnqueue.enqueue.mockResolvedValue({ flowRunId: 'new-run-1' });
    const result = await service.rerunBulk('org-1', ['run-1', 'run-2', 'run-3'], 'user-1');
    expect(result.accepted).toEqual(['new-run-1']);
    expect(result.rejected).toHaveLength(2);
    expect(result.rejected.find((r) => r.flowRunId === 'run-2')!.reason).toContain('cannot rerun');
    expect(result.rejected.find((r) => r.flowRunId === 'run-3')!.reason).toContain('not found');
  });
});
