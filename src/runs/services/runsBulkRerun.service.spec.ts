import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ConflictException, HttpStatus } from '@nestjs/common';
import { FlowRun, FlowRunKindENUM, RunPriorityTierENUM, RunStatusENUM } from '@kineticflux/shared-dto';

// Mock @kineticflux/runner to avoid ESM transitive resolution issues
jest.mock('@kineticflux/runner', () => ({ ALL_MANIFESTS: [], augmentAllManifestsWithErrorPort: (m: ReadonlyArray<unknown>) => m }));

import { RunsBulkRerunService } from './runsBulkRerun.service.js';
import { PostCommitEnqueueError } from '../exceptions/postCommitEnqueue.exception.js';
import { RunAlreadyRerunError } from './rerunOnce.js';
import { RunsEnqueueService } from './runsEnqueue.service.js';
import { PayloadOffloadService } from '../../payloadOffload/services/payloadOffload.service.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';
import { ORG_RUN_RATE_LIMIT_PER_MIN } from '../guards/org-run-rate-limit.util.js';

/** The cap is now passed INTO the Lua reserve, so every eval assertion carries it. */
const LIMIT = String(ORG_RUN_RATE_LIMIT_PER_MIN);

describe('RunsBulkRerunService', () => {
  let service: RunsBulkRerunService;
  const mockEnqueue = { enqueue: jest.fn() };
  const mockPayloadOffload = { rehydrate: jest.fn() };
  const mockRepo = {
    find: jest.fn(),
    query: jest.fn(),
  };
  const mockRedis = { eval: jest.fn() };

  beforeEach(async () => {
    jest.resetAllMocks();
    // Default: rehydrate is a pass-through (inputs were not offloaded).
    mockPayloadOffload.rehydrate.mockImplementation((_org: string, v: unknown) => Promise.resolve(v));
    // Default: under the cap, whatever weight is debited.
    mockRedis.eval.mockResolvedValue([1, 1]);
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
      expect(mockRedis.eval).toHaveBeenCalledWith(expect.any(String), 1, 'kf:run:org:org-1:rl', '60', '3', LIMIT);
      // The debit call happened before the DB find — invocation-order check via mock.invocationCallOrder.
      const evalOrder = mockRedis.eval.mock.invocationCallOrder[0];
      const findOrder = mockRepo.find.mock.invocationCallOrder[0];
      expect(evalOrder).toBeLessThan(findOrder);
    });

    it('de-duplicates ids before weighting the debit', async () => {
      mockRepo.find.mockResolvedValue([]);
      await service.rerunBulk('org-1', ['run-1', 'run-1', 'run-1'], 'user-1');
      expect(mockRedis.eval).toHaveBeenCalledWith(expect.any(String), 1, 'kf:run:org:org-1:rl', '60', '1', LIMIT);
    });

    it('is a no-op debit (no Redis call, no rejection) for an empty id list — rerunFailed resolving zero matching rows costs nothing', async () => {
      mockRepo.find.mockResolvedValue([]);
      const result = await service.rerunBulk('org-1', [], 'user-1');
      expect(mockRedis.eval).not.toHaveBeenCalled();
      expect(result).toEqual({ accepted: [], rejected: [] });
    });

    it('throws 429 ORG_RUN_RATE_LIMIT_EXCEEDED and never touches the DB when the weighted debit exceeds the cap', async () => {
      mockRedis.eval.mockResolvedValueOnce([0, ORG_RUN_RATE_LIMIT_PER_MIN]);
      await expect(service.rerunBulk('org-1', ['run-1'], 'user-1')).rejects.toMatchObject({
        status: HttpStatus.TOO_MANY_REQUESTS,
        response: { code: 'ORG_RUN_RATE_LIMIT_EXCEEDED' },
      });
      expect(mockRepo.find).not.toHaveBeenCalled();
    });

    it('fails CLOSED (503) on a Redis error, same as the single-run guard', async () => {
      mockRedis.eval.mockRejectedValueOnce(new Error('redis: ECONNREFUSED'));
      await expect(service.rerunBulk('org-1', ['run-1'], 'user-1')).rejects.toMatchObject({ status: HttpStatus.SERVICE_UNAVAILABLE });
      expect(mockRepo.find).not.toHaveBeenCalled();
    });

    /** What the search for failed runs finds. */
    const foundFailed = (rows: Array<{ flowRunId: string }>) => mockRepo.query.mockResolvedValue(rows);

    describe('rerunFailed — floor debit closes the free-replay gap (fix round 2)', () => {
      it('debits a FLOOR of 1 token BEFORE running the resolution query — a zero-match call still costs 1, not 0', async () => {
        foundFailed([]);
        mockRepo.find.mockResolvedValue([]);

        await service.rerunFailed('org-1', 'flow-1', new Date('2026-01-01'), new Date('2026-01-02'), 'user-1');

        // Exactly one eval call: the floor (weight=1). The post-resolution
        // debitOrgRunRateLimit(0) call is itself a no-op (weight<=0 short-
        // circuits before touching Redis — see orgTokenBucket.spec.ts), so a
        // truly zero-match call makes exactly one Redis round-trip.
        expect(mockRedis.eval).toHaveBeenCalledTimes(1);
        expect(mockRedis.eval).toHaveBeenCalledWith(expect.any(String), 1, 'kf:run:org:org-1:rl', '60', '1', LIMIT);
        // The floor debit happened BEFORE the (now non-free) resolution query.
        const evalOrder = mockRedis.eval.mock.invocationCallOrder[0];
        const queryOrder = mockRepo.query.mock.invocationCallOrder[0];
        expect(evalOrder).toBeLessThan(queryOrder);
      });

      it('throws 429 on the floor debit alone and NEVER runs the resolution query — closes the "replay the SELECT for free at the IP-throttle rate" gap', async () => {
        mockRedis.eval.mockResolvedValueOnce([0, ORG_RUN_RATE_LIMIT_PER_MIN]);
        foundFailed([]);

        await expect(service.rerunFailed('org-1', 'flow-1', new Date('2026-01-01'), new Date('2026-01-02'), 'user-1')).rejects.toMatchObject({
          status: HttpStatus.TOO_MANY_REQUESTS,
          response: { code: 'ORG_RUN_RATE_LIMIT_EXCEEDED' },
        });
        expect(mockRepo.query).not.toHaveBeenCalled();
        expect(mockRepo.find).not.toHaveBeenCalled();
      });

      it('a successful N-row call debits exactly N total (floor 1 + remainder N-1), not N+1', async () => {
        const rows = Array.from({ length: 500 }, (_, i) => ({ flowRunId: `run-${i}`, flowId: 'flow-1', inputs: {}, status: RunStatusENUM.FAILED }));
        foundFailed(rows);
        mockRepo.find.mockResolvedValue(rows);
        mockEnqueue.enqueue.mockResolvedValue({ flowRunId: 'new-run' });

        await service.rerunFailed('org-1', 'flow-1', new Date('2026-01-01'), new Date('2026-01-02'), 'user-1');

        expect(mockRedis.eval).toHaveBeenCalledTimes(2);
        expect(mockRedis.eval).toHaveBeenNthCalledWith(1, expect.any(String), 1, 'kf:run:org:org-1:rl', '60', '1', LIMIT);
        expect(mockRedis.eval).toHaveBeenNthCalledWith(2, expect.any(String), 1, 'kf:run:org:org-1:rl', '60', '499', LIMIT);
        // 1 + 499 = 500 = N. Not 501.
      });

      it('a single-row match still costs exactly 1 total (floor covers it; the N-1=0 remainder call is a no-op)', async () => {
        const rows = [{ flowRunId: 'run-1', flowId: 'flow-1', inputs: {}, status: RunStatusENUM.FAILED }];
        foundFailed(rows);
        mockRepo.find.mockResolvedValue(rows);
        mockEnqueue.enqueue.mockResolvedValue({ flowRunId: 'new-run' });

        await service.rerunFailed('org-1', 'flow-1', new Date('2026-01-01'), new Date('2026-01-02'), 'user-1');

        expect(mockRedis.eval).toHaveBeenCalledTimes(1);
        expect(mockRedis.eval).toHaveBeenCalledWith(expect.any(String), 1, 'kf:run:org:org-1:rl', '60', '1', LIMIT);
      });

      it('the direct rerun-bulk route path is unaffected — still a single debit of uniqueFlowRunIds.length, no floor pre-charge', async () => {
        mockRepo.find.mockResolvedValue([]);
        await service.rerunBulk('org-1', ['run-1', 'run-2'], 'user-1');
        expect(mockRedis.eval).toHaveBeenCalledTimes(1);
        expect(mockRedis.eval).toHaveBeenCalledWith(expect.any(String), 1, 'kf:run:org:org-1:rl', '60', '2', LIMIT);
      });
    });

    // The tests above pin the CALL shape with a stateless mock. These pin the
    // bucket-level invariant a rejected call must preserve, which needs the
    // counter to actually persist between calls — so `eval` is backed by an
    // in-memory bucket implementing the same reserve semantics as the Lua
    // (only debit if the weight fits; reject without touching the counter).
    describe('a rejected oversized bulk rerun must not poison the org bucket', () => {
      /** Bucket level per key, surviving across debits within the test. */
      let buckets: Map<string, number>;

      beforeEach(() => {
        buckets = new Map();
        mockRedis.eval.mockImplementation((_lua: string, _numKeys: number, key: string, _win: string, weightArg: string, limitArg: string) => {
          const weight = Number(weightArg);
          const current = buckets.get(key) ?? 0;
          if (current + weight > Number(limitArg)) return Promise.resolve([0, current]);
          buckets.set(key, current + weight);
          return Promise.resolve([1, current + weight]);
        });
      });

      it('leaves the bucket at zero after a rerun-bulk far larger than the cap, so single-run creation still succeeds', async () => {
        const oversized = Array.from({ length: 500 }, (_, i) => `run-${i}`);

        await expect(service.rerunBulk('org-1', oversized, 'user-1')).rejects.toMatchObject({ status: HttpStatus.TOO_MANY_REQUESTS });

        // Nothing was rerun, so nothing may have been charged. Before the
        // reserve fix the bucket sat at 500 against a 60/min cap and every
        // subsequent run creation for the org 429'd for the rest of the window.
        expect(buckets.get('kf:run:org:org-1:rl') ?? 0).toBe(0);
      });

      it('leaves only the SVC-SEC-208 floor charged after an oversized rerun-failed, so single-run creation still succeeds', async () => {
        const rows = Array.from({ length: 500 }, (_, i) => ({ flowRunId: `run-${i}`, flowId: 'flow-1', inputs: {}, status: RunStatusENUM.FAILED }));
        foundFailed(rows);

        await expect(service.rerunFailed('org-1', 'flow-1', new Date('2026-01-01'), new Date('2026-01-02'), 'user-1')).rejects.toMatchObject({ status: HttpStatus.TOO_MANY_REQUESTS });

        // The floor of 1 is deliberately KEPT — the resolution query really ran,
        // and charging for it is what stops a free-replay probe. The 499-token
        // remainder, which bought nothing, is not charged.
        expect(buckets.get('kf:run:org:org-1:rl')).toBe(1);
        expect(mockEnqueue.enqueue).not.toHaveBeenCalled();
      });

      it('an org whose bucket a rejected bulk call just bounced can still create single runs up to the cap', async () => {
        await expect(
          service.rerunBulk(
            'org-1',
            Array.from({ length: 500 }, (_, i) => `run-${i}`),
            'user-1',
          ),
        ).rejects.toMatchObject({ status: HttpStatus.TOO_MANY_REQUESTS });

        // A plain POST .../runs debits weight 1 through the same bucket via
        // OrgRunRateLimitGuard. Every one of the cap's tokens is still available.
        mockRepo.find.mockResolvedValue([]);
        for (let i = 0; i < ORG_RUN_RATE_LIMIT_PER_MIN; i++) {
          await expect(service.rerunBulk('org-1', [`single-${i}`], 'user-1')).resolves.toBeDefined();
        }
        expect(buckets.get('kf:run:org:org-1:rl')).toBe(ORG_RUN_RATE_LIMIT_PER_MIN);

        // And the cap itself still bites once genuinely spent.
        await expect(service.rerunBulk('org-1', ['one-too-many'], 'user-1')).rejects.toMatchObject({ status: HttpStatus.TOO_MANY_REQUESTS });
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
    const fakeRun = { flowRunId: 'run-1', flowId: 'flow-1', inputs: {}, organizationId: 'org-1', kind: FlowRunKindENUM.FULL, status: RunStatusENUM.FAILED };
    mockRepo.find.mockResolvedValue([fakeRun]);
    mockEnqueue.enqueue.mockResolvedValue({ flowRunId: 'new-run-1' });
    const result = await service.rerunBulk('org-1', ['run-1'], 'user-1');
    expect(result.accepted).toEqual(['new-run-1']);
    expect(result.rejected).toHaveLength(0);
  });

  it.each([FlowRunKindENUM.PARTIAL, FlowRunKindENUM.SINGLE_VERTEX])('rejects a %s run instead of re-enqueueing it as a whole-graph run', async (kind) => {
    // This path had no kind check at all, so a non-FULL run was re-enqueued via
    // enqueue() — i.e. rerun as a FULL run, discarding the targetVertexId that
    // defined it. Matches the FULL-only allowlist the single-run path enforces.
    // FAILED so the status gate passes and the kind gate is what rejects it
    // (this service's rerunnable set is FAILED/TIMED_OUT/CANCELLED only).
    const fakeRun = { flowRunId: 'run-1', flowId: 'flow-1', inputs: {}, organizationId: 'org-1', kind, status: RunStatusENUM.FAILED };
    mockRepo.find.mockResolvedValue([fakeRun]);

    const result = await service.rerunBulk('org-1', ['run-1'], 'user-1');

    expect(result.accepted).toHaveLength(0);
    expect(result.rejected[0].reason).toBe(`cannot rerun kind=${kind}`);
    expect(mockEnqueue.enqueue).not.toHaveBeenCalled();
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
    const fakeRun = { flowRunId: 'run-1', flowId: 'flow-1', inputs: offloaded, organizationId: 'org-1', kind: FlowRunKindENUM.FULL, status: RunStatusENUM.FAILED };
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
          kind: true,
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
      kind: FlowRunKindENUM.FULL,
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
      kind: FlowRunKindENUM.FULL,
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

  it('refuses runs that were rerun already, and says of each run why (web-916-01)', async () => {
    const run = (flowRunId: string) => ({ flowRunId, flowId: 'flow-1', inputs: {}, organizationId: 'org-1', kind: FlowRunKindENUM.FULL, status: RunStatusENUM.FAILED });
    mockRepo.find.mockResolvedValue([run('run-1'), run('run-2')]);
    mockEnqueue.enqueue.mockRejectedValueOnce(new RunAlreadyRerunError('run-1', 'newer')).mockRejectedValueOnce(new ConflictException({ code: 'FLOW_NOT_PUBLISHED', message: 'm' }));
    const result = await service.rerunBulk('org-1', ['run-1', 'run-2', 'run-3'], 'user-1');
    expect(mockEnqueue.enqueue).toHaveBeenCalledWith(expect.objectContaining({ parentFlowRunId: 'run-1', rerunOnce: true }));
    expect(result.accepted).toEqual([]);
    expect(result.rejected.map((r) => [r.flowRunId, r.code])).toEqual([
      ['run-3', 'NOT_FOUND'],
      ['run-1', 'ALREADY_RERUN'],
      ['run-2', 'FLOW_NOT_PUBLISHED'],
    ]);
  });

  it('names the newer run, and does not say of a succeeded run that it has not finished (svc-967-03)', async () => {
    mockRepo.find.mockResolvedValue([
      { flowRunId: 'again', flowId: 'f', status: RunStatusENUM.FAILED, kind: FlowRunKindENUM.FULL },
      { flowRunId: 'good', flowId: 'f', status: RunStatusENUM.SUCCEEDED, kind: FlowRunKindENUM.FULL },
      { flowRunId: 'busy', flowId: 'f', status: RunStatusENUM.RUNNING, kind: FlowRunKindENUM.FULL },
    ]);
    mockEnqueue.enqueue.mockRejectedValueOnce(new RunAlreadyRerunError('again', 'newer'));
    const { rejected } = await service.rerunBulk('org-1', ['again', 'good', 'busy']);
    expect(rejected).toEqual([
      expect.objectContaining({ flowRunId: 'again', code: 'ALREADY_RERUN', rerunFlowRunId: 'newer' }),
      expect.objectContaining({ flowRunId: 'good', code: 'RUN_SUCCEEDED' }),
      expect.objectContaining({ flowRunId: 'busy', code: 'RUN_NOT_TERMINAL' }),
    ]);
  });

  it('counts a run that is created but not in the queue yet as accepted: it will run', async () => {
    mockRepo.find.mockResolvedValue([{ flowRunId: 'run-1', flowId: 'flow-1', inputs: {}, organizationId: 'org-1', kind: FlowRunKindENUM.FULL, status: RunStatusENUM.FAILED }]);
    mockEnqueue.enqueue.mockRejectedValue(new PostCommitEnqueueError('new-1', new Error('redis')));
    expect(await service.rerunBulk('org-1', ['run-1'], 'user-1')).toEqual({ accepted: ['new-1'], rejected: [] });
  });

  it('handles a mix of valid and invalid runs', async () => {
    const failedRun = { flowRunId: 'run-1', flowId: 'flow-1', inputs: {}, organizationId: 'org-1', kind: FlowRunKindENUM.FULL, status: RunStatusENUM.FAILED };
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
