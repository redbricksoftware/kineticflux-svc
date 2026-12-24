import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ConflictException, HttpStatus } from '@nestjs/common';
import { FlowRun, FlowRunKindENUM, RunPriorityTierENUM, RunStatusENUM } from '@kineticflux/shared-dto';

// Mock @kineticflux/runner to avoid ESM transitive resolution issues
jest.mock('@kineticflux/runner', () => ({ ALL_MANIFESTS: [], augmentAllManifestsWithErrorPort: (m: ReadonlyArray<unknown>) => m }));

import { rerunsPerRequest, RunsBulkRerunService } from './runsBulkRerun.service.js';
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
  const mockPayloadOffload = { inputsOf: jest.fn() };
  const mockRepo = {
    find: jest.fn(),
    query: jest.fn(),
  };
  const mockRedis = { eval: jest.fn() };
  /** The runs of each organization in this minute. */
  let buckets: Map<string, number>;
  const KEY = 'kf:run:org:org-1:rl';

  beforeEach(async () => {
    jest.resetAllMocks();
    // Default: inputsOf is a pass-through (inputs were not offloaded).
    mockPayloadOffload.inputsOf.mockImplementation((run: { inputs: unknown }) => Promise.resolve(run.inputs));
    buckets = new Map();
    // As the two scripts do it: all or nothing, or as many as fit.
    mockRedis.eval.mockImplementation((lua: string, _numKeys: number, key: string, _win: string, weightArg: string, limitArg: string) => {
      const current = buckets.get(key) ?? 0;
      if (lua.includes('math.min')) {
        const taken = Math.max(0, Math.min(Number(weightArg), Number(limitArg) - current));
        buckets.set(key, current + taken);
        return Promise.resolve(taken);
      }
      if (current + Number(weightArg) > Number(limitArg)) return Promise.resolve([0, current]);
      buckets.set(key, current + Number(weightArg));
      return Promise.resolve([1, current + Number(weightArg)]);
    });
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
      expect(result).toEqual({ accepted: [], rejected: [], deferred: [] });
    });

    it('throws 429 ORG_RUN_RATE_LIMIT_EXCEEDED and never touches the DB when no run is left in this minute', async () => {
      buckets.set(KEY, ORG_RUN_RATE_LIMIT_PER_MIN);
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
    const foundFailed = (rows: Array<{ flowRunId: string }>) => mockRepo.query.mockImplementation((_sql: string, params: unknown[]) => Promise.resolve(rows.slice(0, params[6] as number).map((r, i) => ({ flowRunId: r.flowRunId, at: timeOf(i) }))));
    const timeOf = (i: number) => `2026-01-01T10:00:00.${String(i).padStart(6, '0')}Z`;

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
        const rows = Array.from({ length: 50 }, (_, i) => ({ flowRunId: `run-${i}`, flowId: 'flow-1', inputs: {}, status: RunStatusENUM.FAILED }));
        foundFailed(rows);
        mockRepo.find.mockResolvedValue(rows);
        mockEnqueue.enqueue.mockResolvedValue({ flowRunId: 'new-run' });

        await service.rerunFailed('org-1', 'flow-1', new Date('2026-01-01'), new Date('2026-01-02'), 'user-1');

        expect(mockRedis.eval).toHaveBeenCalledTimes(2);
        expect(mockRedis.eval).toHaveBeenNthCalledWith(1, expect.any(String), 1, 'kf:run:org:org-1:rl', '60', '1', LIMIT);
        expect(mockRedis.eval).toHaveBeenNthCalledWith(2, expect.any(String), 1, 'kf:run:org:org-1:rl', '60', '49', LIMIT);
        // 1 + 49 = 50 = N. Not 51.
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

    /** svc-094-02, svc-095-03, svc-971-01 (D88): with more than the limit nothing was started at all, as often as it was tried. */
    describe('more runs than are left in this minute', () => {
      const ids = (n: number) => Array.from({ length: n }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
      const rowsOf = (list: string[]) => list.map((flowRunId) => ({ flowRunId, flowId: 'flow-1', inputs: {}, status: RunStatusENUM.FAILED, kind: FlowRunKindENUM.FULL }));
      const [since, until] = [new Date('2026-01-01'), new Date('2026-01-02')];
      const failed = (after?: string) => service.rerunFailed('org-1', 'flow-1', since, until, 'user-1', after);
      const askedFor = () => (mockRepo.query.mock.calls.at(-1) as [string, unknown[]])[1];
      beforeEach(() => {
        mockRepo.find.mockImplementation(({ where }: { where: { flowRunId: { value: string[] } } }) => Promise.resolve(rowsOf(where.flowRunId.value)));
        mockEnqueue.enqueue.mockImplementation(({ parentFlowRunId }: { parentFlowRunId: string }) => Promise.resolve({ flowRunId: `new-${parentFlowRunId}` }));
      });

      it('rerun-bulk starts as many as are left, and names the others', async () => {
        buckets.set(KEY, 10);
        const all = ids(100);
        const left = ORG_RUN_RATE_LIMIT_PER_MIN - 10;
        const answer = await service.rerunBulk('org-1', all, 'user-1');
        expect(answer).toEqual({ accepted: all.slice(0, left).map((id) => `new-${id}`), rejected: [], deferred: all.slice(left) });
        expect(buckets.get(KEY)).toBe(ORG_RUN_RATE_LIMIT_PER_MIN);
      });

      it('rerun-failed says where to go on, and goes on there with the end of the first request', async () => {
        const all = ids(500);
        foundFailed(rowsOf(all));
        const first = await failed();
        expect(first.accepted).toHaveLength(ORG_RUN_RATE_LIMIT_PER_MIN);
        expect(first.next).toEqual(expect.any(String));

        buckets.clear();
        foundFailed(rowsOf(all.slice(0, 1)));
        const last = ORG_RUN_RATE_LIMIT_PER_MIN - 1;
        expect(await service.rerunFailed('org-1', 'flow-1', since, new Date('2026-06-01'), 'user-1', first.next!)).toMatchObject({ accepted: [`new-${all[0]}`], next: null });
        expect(askedFor()).toEqual(expect.arrayContaining([until.toISOString(), timeOf(last), all[last]]));
      });

      it('one request starts at most 500, however many the installation allows', () => {
        expect([60, 500, 100_000].map(rerunsPerRequest)).toEqual([60, 500, 500]);
      });

      it('rerun-failed goes on where it stopped, though 24 hours ago is later by then', async () => {
        foundFailed(rowsOf(ids(500)));
        const { next } = await failed();
        buckets.clear();
        foundFailed([]);
        await service.rerunFailed('org-1', 'flow-1', new Date('2026-01-01T12:00:00Z'), until, 'user-1', next!);
        const [, , , , asked] = askedFor();
        expect(new Date(asked as string).getTime()).toBeLessThanOrEqual(new Date(timeOf(ORG_RUN_RATE_LIMIT_PER_MIN - 1)).getTime());
      });

      it('replays what each run got, in its conversation (svc-095-05)', async () => {
        const [run] = rowsOf(ids(1));
        const talk = { inputs: { hook: { body: 1 } }, sessionId: 's-1', principalId: 'p-1' };
        mockRepo.find.mockResolvedValue([{ ...run, ...talk }]);
        await service.rerunBulk('org-1', [run.flowRunId], 'user-1');
        expect(mockEnqueue.enqueue).toHaveBeenCalledWith(expect.objectContaining({ ...talk, replay: true }));
        expect(mockRepo.find).toHaveBeenCalledWith(expect.objectContaining({ select: expect.objectContaining({ sessionId: true, principalId: true }) as object }));
      });

      it('rerun-failed goes on behind runs that were refused (svc-971-01)', async () => {
        foundFailed(rowsOf(ids(500)));
        mockEnqueue.enqueue.mockRejectedValue(new Error('no'));
        const { rejected, next } = await failed();
        expect(rejected).toHaveLength(ORG_RUN_RATE_LIMIT_PER_MIN);
        expect(next).toEqual(expect.any(String));
      });

      it('rerun-failed starts one when only one is left', async () => {
        buckets.set(KEY, ORG_RUN_RATE_LIMIT_PER_MIN - 1);
        foundFailed(rowsOf(ids(3)));
        expect(await failed()).toMatchObject({ accepted: [`new-${ids(1)[0]}`], next: expect.any(String) as string });
      });

      it.each(['x', Buffer.from('[]').toString('base64url'), Buffer.from(JSON.stringify(['2026-02-30T10:00:00.000000Z', ids(1)[0], '2026-01-02T00:00:00.000Z'])).toString('base64url')])('refuses an `after` that is not ours: %s', async (after) => {
        await expect(failed(after)).rejects.toMatchObject({ status: HttpStatus.BAD_REQUEST, response: { code: 'INVALID_CURSOR' } });
        expect(mockRepo.query).not.toHaveBeenCalled();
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
    mockPayloadOffload.inputsOf.mockResolvedValueOnce({ big: 'payload' });
    mockEnqueue.enqueue.mockResolvedValue({ flowRunId: 'new-run-1' });

    const result = await service.rerunBulk('org-1', ['run-1'], 'user-1');

    expect(mockPayloadOffload.inputsOf).toHaveBeenCalledWith(fakeRun);
    expect(mockRepo.find).toHaveBeenCalledWith(expect.objectContaining({ select: expect.objectContaining({ organizationId: true, enqueueNonce: true, inputs: true, offloadedInputsKey: true }) as unknown }));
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
          organizationId: true,
          enqueueNonce: true,
          flowId: true,
          inputs: true,
          offloadedInputsKey: true,
          status: true,
          kind: true,
          rootFlowRunId: true,
          timeoutSeconds: true,
          priorityTier: true,
          autoRetry: true,
          maxRetries: true,
          sessionId: true,
          principalId: true,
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
    expect(await service.rerunBulk('org-1', ['run-1'], 'user-1')).toEqual({ accepted: ['new-1'], rejected: [], deferred: [] });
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
