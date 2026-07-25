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

    function mockQueryBuilder(rows: Array<{ flowRunId: string; flowId: string; inputs: object; status: RunStatusENUM }>) {
      const qb = {
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        select: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue(rows),
      };
      mockRepo.createQueryBuilder.mockReturnValue(qb);
      return qb;
    }

    describe('rerunFailed — floor debit closes the free-replay gap (fix round 2)', () => {
      it('debits a FLOOR of 1 token BEFORE running the resolution query — a zero-match call still costs 1, not 0', async () => {
        mockQueryBuilder([]);
        mockRepo.find.mockResolvedValue([]);

        await service.rerunFailed('org-1', 'flow-1', new Date('2026-01-01'), new Date('2026-01-02'), 'user-1');

        // Exactly one eval call: the floor (weight=1). The post-resolution
        // debitOrgRunRateLimit(0) call is itself a no-op (weight<=0 short-
        // circuits before touching Redis — see orgTokenBucket.spec.ts), so a
        // truly zero-match call makes exactly one Redis round-trip.
        expect(mockRedis.eval).toHaveBeenCalledTimes(1);
        expect(mockRedis.eval).toHaveBeenCalledWith(expect.any(String), 1, 'kf:run:org:org-1:rl', '60', '1');
        // The floor debit happened BEFORE the (now non-free) resolution query.
        const evalOrder = mockRedis.eval.mock.invocationCallOrder[0];
        const queryOrder = mockRepo.createQueryBuilder.mock.invocationCallOrder[0];
        expect(evalOrder).toBeLessThan(queryOrder);
      });

      it('throws 429 on the floor debit alone and NEVER runs the resolution query — closes the "replay the SELECT for free at the IP-throttle rate" gap', async () => {
        mockRedis.eval.mockResolvedValueOnce(ORG_RUN_RATE_LIMIT_PER_MIN + 1);
        const qb = mockQueryBuilder([]);

        await expect(service.rerunFailed('org-1', 'flow-1', new Date('2026-01-01'), new Date('2026-01-02'), 'user-1')).rejects.toMatchObject({
          status: HttpStatus.TOO_MANY_REQUESTS,
          response: { code: 'ORG_RUN_RATE_LIMIT_EXCEEDED' },
        });
        expect(mockRepo.createQueryBuilder).not.toHaveBeenCalled();
        expect(qb.getMany).not.toHaveBeenCalled();
        expect(mockRepo.find).not.toHaveBeenCalled();
      });

      it('a successful N-row call debits exactly N total (floor 1 + remainder N-1), not N+1', async () => {
        const rows = Array.from({ length: 500 }, (_, i) => ({ flowRunId: `run-${i}`, flowId: 'flow-1', inputs: {}, status: RunStatusENUM.FAILED }));
        mockQueryBuilder(rows);
        mockRepo.find.mockResolvedValue(rows);
        mockEnqueue.enqueue.mockResolvedValue({ flowRunId: 'new-run' });

        await service.rerunFailed('org-1', 'flow-1', new Date('2026-01-01'), new Date('2026-01-02'), 'user-1');

        expect(mockRedis.eval).toHaveBeenCalledTimes(2);
        expect(mockRedis.eval).toHaveBeenNthCalledWith(1, expect.any(String), 1, 'kf:run:org:org-1:rl', '60', '1');
        expect(mockRedis.eval).toHaveBeenNthCalledWith(2, expect.any(String), 1, 'kf:run:org:org-1:rl', '60', '499');
        // 1 + 499 = 500 = N. Not 501.
      });

      it('a single-row match still costs exactly 1 total (floor covers it; the N-1=0 remainder call is a no-op)', async () => {
        const rows = [{ flowRunId: 'run-1', flowId: 'flow-1', inputs: {}, status: RunStatusENUM.FAILED }];
        mockQueryBuilder(rows);
        mockRepo.find.mockResolvedValue(rows);
        mockEnqueue.enqueue.mockResolvedValue({ flowRunId: 'new-run' });

        await service.rerunFailed('org-1', 'flow-1', new Date('2026-01-01'), new Date('2026-01-02'), 'user-1');

        expect(mockRedis.eval).toHaveBeenCalledTimes(1);
        expect(mockRedis.eval).toHaveBeenCalledWith(expect.any(String), 1, 'kf:run:org:org-1:rl', '60', '1');
      });

      it('the direct rerun-bulk route path is unaffected — still a single debit of uniqueFlowRunIds.length, no floor pre-charge', async () => {
        mockRepo.find.mockResolvedValue([]);
        await service.rerunBulk('org-1', ['run-1', 'run-2'], 'user-1');
        expect(mockRedis.eval).toHaveBeenCalledTimes(1);
        expect(mockRedis.eval).toHaveBeenCalledWith(expect.any(String), 1, 'kf:run:org:org-1:rl', '60', '2');
      });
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
