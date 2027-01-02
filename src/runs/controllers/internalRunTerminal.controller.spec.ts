import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { FlowRun, RunStatusENUM } from '@kineticflux/shared-dto';
import { InternalRunTerminalController } from './internalRunTerminal.controller.js';
import { InternalRunnerGuard } from '../../artifacts/guards/internal-runner.guard.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SHARED_REDIS_CLIENT } from '../../shared/shared.constants.js';
import { requestRunCancel } from '../../shared/runCancelRequest.js';
import { getImpersonationContext, withImpersonationContext } from '../../platform/helpers/impersonationContext.als.js';

describe('InternalRunTerminalController', () => {
  let controller: InternalRunTerminalController;
  let emitter: { sendMessage: jest.Mock };
  let runsRepo: { createQueryBuilder: jest.Mock };
  let qb: { comment: jest.Mock; leftJoinAndSelect: jest.Mock; where: jest.Mock; getOne: jest.Mock };
  let redis: { get: jest.Mock; set: jest.Mock; del: jest.Mock };

  beforeEach(async () => {
    emitter = { sendMessage: jest.fn().mockResolvedValue(undefined) };
    // Chained QueryBuilder mock (createQueryBuilder().comment().leftJoinAndSelect().where().getOne()) —
    // mirrors the shape TypeORM's real QueryBuilder exposes and the convention used by
    // run-artifacts-internal.controller.spec.ts for the same @cross-org PK-lookup pattern.
    qb = {
      comment: jest.fn().mockReturnThis(),
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      getOne: jest.fn(),
    };
    runsRepo = { createQueryBuilder: jest.fn().mockReturnValue(qb) };
    // Default: SET NX returns 'OK' (marker newly set — proceed with emit)
    redis = { get: jest.fn().mockResolvedValue(null), set: jest.fn().mockResolvedValue('OK'), del: jest.fn().mockResolvedValue(1) };

    const moduleRef: TestingModule = await Test.createTestingModule({
      controllers: [InternalRunTerminalController],
      providers: [
        { provide: KFEventEmitterV2, useValue: emitter },
        // M10: bound to the PRIMARY writer (default token), not the 'read' replica.
        { provide: getRepositoryToken(FlowRun), useValue: runsRepo },
        { provide: SHARED_REDIS_CLIENT, useValue: redis },
      ],
    })
      .overrideGuard(InternalRunnerGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = moduleRef.get(InternalRunTerminalController);
  });

  it('InternalRunnerGuard is applied via @UseGuards', () => {
    const guards: unknown = Reflect.getMetadata('__guards__', InternalRunTerminalController) ?? [];
    expect(guards).toContain(InternalRunnerGuard);
  });

  const flowRunId = '33333333-3333-3333-3333-333333333333';
  const organizationId = '11111111-1111-1111-1111-111111111111';
  const flowId = '22222222-2222-2222-2222-222222222222';

  function row(overrides: Partial<FlowRun> = {}): FlowRun {
    return {
      flowRunId,
      organizationId,
      flowId,
      status: RunStatusENUM.FAILED,
      flow: { flowId, name: 'My Flow' } as FlowRun['flow'],
      ...overrides,
    } as FlowRun;
  }

  function body(status: string = 'FAILED') {
    return {
      organizationId,
      flowId,
      flowName: 'My Flow',
      status: status as 'FAILED' | 'SUCCEEDED' | 'TIMED_OUT' | 'CANCELLED',
      errorType: 'COMPONENT_ERROR',
      errorMessage: 'boom',
      finishedAt: '2026-05-10T12:34:56.000Z',
    };
  }

  it('emits run.failed for status FAILED', async () => {
    qb.getOne.mockResolvedValueOnce(row());
    await controller.postTerminal(flowRunId, body('FAILED'));
    expect(emitter.sendMessage).toHaveBeenCalledWith('run.failed', {
      organizationId,
      flowId,
      flowName: 'My Flow',
      flowRunId,
      errorType: 'COMPONENT_ERROR',
      errorMessage: 'boom',
      runFinishedSent: true,
    });
  });

  it.each([RunStatusENUM.RUNNING, RunStatusENUM.QUEUED, RunStatusENUM.SUCCEEDED])('emits nothing when the run is %s and not FAILED', async (status) => {
    qb.getOne.mockResolvedValueOnce(row({ status }));
    await expect(controller.postTerminal(flowRunId, body('FAILED'))).resolves.toBeUndefined();
    expect(emitter.sendMessage).not.toHaveBeenCalled();
  });

  it('emits run.completed for status SUCCEEDED', async () => {
    qb.getOne.mockResolvedValueOnce(row({ status: RunStatusENUM.SUCCEEDED }));
    await controller.postTerminal(flowRunId, body('SUCCEEDED'));
    expect(emitter.sendMessage).toHaveBeenCalledWith('run.completed', expect.any(Object));
  });

  it.each(['worker_lost', 'enqueue_lost', 'AgentExecutionMisroute', 'OrganizationNotFound'])('leaves run-finished to svc when the runner ended the run with %s', async (errorType) => {
    qb.getOne.mockResolvedValueOnce(row());
    await controller.postTerminal(flowRunId, { ...body('FAILED'), errorType });
    expect(emitter.sendMessage).toHaveBeenCalledTimes(1);
    expect(emitter.sendMessage.mock.calls[0]).toEqual(['run.failed', expect.not.objectContaining({ runFinishedSent: true })]);
  });

  it.each([
    [false, 'LoadOrganizationFailed'],
    [true, 'worker_lost'],
  ])('believes the runner when it says whether it sent run-finished: %s', async (runFinishedSent, errorType) => {
    qb.getOne.mockResolvedValueOnce(row());
    await controller.postTerminal(flowRunId, { ...body('FAILED'), errorType, runFinishedSent });
    const [, payload] = emitter.sendMessage.mock.calls[0] as [string, { runFinishedSent?: boolean }];
    expect(payload.runFinishedSent ?? false).toBe(runFinishedSent);
  });

  it('emits run.timed_out for status TIMED_OUT', async () => {
    qb.getOne.mockResolvedValueOnce(row({ status: RunStatusENUM.TIMED_OUT }));
    await controller.postTerminal(flowRunId, body('TIMED_OUT'));
    expect(emitter.sendMessage).toHaveBeenCalledWith('run.timed_out', expect.any(Object));
  });

  it('emits run.cancelled for status CANCELLED', async () => {
    qb.getOne.mockResolvedValueOnce(row({ status: RunStatusENUM.CANCELLED }));
    await controller.postTerminal(flowRunId, body('CANCELLED'));
    expect(emitter.sendMessage).toHaveBeenCalledWith('run.cancelled', expect.objectContaining({ actorUserId: null }));
  });

  it('says who cancelled the run, if somebody did (svc-083-01)', async () => {
    const userId = '99999999-9999-4999-8999-999999999999';
    qb.getOne.mockResolvedValueOnce(row({ status: RunStatusENUM.CANCELLED }));
    redis.get.mockResolvedValueOnce(userId);
    await controller.postTerminal(flowRunId, body('CANCELLED'));
    expect(redis.get).toHaveBeenCalledWith(`kf:run:cancel-requested:${flowRunId}`);
    expect(emitter.sendMessage).toHaveBeenCalledWith('run.cancelled', expect.objectContaining({ actorUserId: userId }));
  });

  it('says in which impersonation staff cancelled the run (svc-969-04)', async () => {
    const impersonation = { sessionId: '55555555-5555-4555-8555-555555555555', adminUserId: '99999999-9999-4999-8999-999999999999', effectiveUserId: 'u', effectiveOrgId: 'o' };
    await withImpersonationContext(impersonation, () => requestRunCancel(redis as never, flowRunId, impersonation.adminUserId));
    const [, stored] = redis.set.mock.lastCall as [string, string];
    qb.getOne.mockResolvedValueOnce(row({ status: RunStatusENUM.CANCELLED }));
    redis.get.mockResolvedValueOnce(stored);
    emitter.sendMessage.mockImplementationOnce(() => {
      expect(getImpersonationContext()).toEqual(impersonation); // where the audit finds it
      return Promise.resolve();
    });
    await controller.postTerminal(flowRunId, body('CANCELLED'));
    expect(emitter.sendMessage).toHaveBeenCalledWith('run.cancelled', expect.objectContaining({ actorUserId: impersonation.adminUserId }));
  });

  it('returns 404 when the FlowRun does not exist', async () => {
    qb.getOne.mockResolvedValueOnce(null);
    await expect(controller.postTerminal(flowRunId, body())).rejects.toMatchObject({
      status: 404,
    });
    expect(emitter.sendMessage).not.toHaveBeenCalled();
  });

  it('returns 404 when body.organizationId does not match the row org (XC-org-scoping-F2)', async () => {
    // XC-org-scoping-F2: the controller now looks up the row by flowRunId ALONE,
    // then cross-checks body.organizationId against row.organizationId.
    // A mismatch surfaces as 404 so a compromised runner cannot use a wrong
    // body org to affect which run is found (previously body org was the predicate).
    const wrongOrgId = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
    qb.getOne.mockResolvedValueOnce(row()); // returns the row (different org)
    await expect(
      controller.postTerminal(flowRunId, {
        ...body(),
        organizationId: wrongOrgId,
      }),
    ).rejects.toMatchObject({ status: 404 });
    expect(emitter.sendMessage).not.toHaveBeenCalled();
  });

  it('proceeds normally when body.organizationId matches the row org', async () => {
    // The correct org → lookup succeeds, event fires.
    qb.getOne.mockResolvedValueOnce(row());
    await controller.postTerminal(flowRunId, body('FAILED'));
    expect(emitter.sendMessage).toHaveBeenCalledWith('run.failed', expect.any(Object));
  });

  it('forwards optional fields as null when omitted', async () => {
    qb.getOne.mockResolvedValueOnce(row({ flow: { flowId, name: null } as unknown as FlowRun['flow'] }));
    await controller.postTerminal(flowRunId, {
      organizationId,
      flowId,
      status: 'FAILED',
      finishedAt: '2026-05-10T12:34:56.000Z',
    });
    expect(emitter.sendMessage).toHaveBeenCalledWith('run.failed', {
      organizationId,
      flowId,
      flowName: null,
      flowRunId,
      errorType: null,
      errorMessage: null,
      runFinishedSent: true,
    });
  });

  it('ignores body.flowId / body.flowName and uses DB row values (audit svc-Vuln-3)', async () => {
    // A compromised runner / leaked SVC_INTERNAL_TOKEN must not be able to
    // forge attacker-controlled flowName values into the event payload. The
    // controller MUST resolve flowId and flowName from the DB row.
    const realFlowId = '22222222-2222-2222-2222-222222222222';
    const realFlowName = 'Real Customer Flow';
    qb.getOne.mockResolvedValueOnce(row({ flowId: realFlowId, flow: { flowId: realFlowId, name: realFlowName } as FlowRun['flow'] }));

    await controller.postTerminal(flowRunId, {
      organizationId,
      flowId: '99999999-9999-9999-9999-999999999999', // attacker-supplied
      flowName: '<script>alert(1)</script>', // attacker-supplied
      status: 'FAILED',
      finishedAt: '2026-05-10T12:34:56.000Z',
    });

    expect(emitter.sendMessage).toHaveBeenCalledWith('run.failed', {
      organizationId,
      flowId: realFlowId,
      flowName: realFlowName,
      flowRunId,
      errorType: null,
      errorMessage: null,
      runFinishedSent: true,
    });
  });

  it('leftJoinAndSelects run.flow so flowName joins from Flow.name (audit svc-Vuln-3)', async () => {
    qb.getOne.mockResolvedValueOnce(row());
    await controller.postTerminal(flowRunId, body('FAILED'));
    // XC-org-scoping-F2: lookup is by flowRunId ONLY (not organizationId predicate).
    expect(qb.where).toHaveBeenCalledWith('run.flowRunId = :flowRunId', { flowRunId });
    const [whereClause] = qb.where.mock.calls[0] as [string, Record<string, unknown>];
    expect(whereClause).not.toContain('organizationId');
    expect(qb.leftJoinAndSelect).toHaveBeenCalledWith('run.flow', 'flow');
  });

  it('carries the @cross-org marker so the query passes the dev/CI MissingOrgFilterGuard', async () => {
    // installMissingOrgFilterGuard (missing-org-filter.guard.ts) throws
    // MissingOrgFilterError for any SELECT on flow_runs/flows lacking either an
    // organizationId predicate or this marker. This is the by-design escape
    // hatch — regression-proved for real by internalRunTerminal.int-spec.ts.
    qb.getOne.mockResolvedValueOnce(row());
    await controller.postTerminal(flowRunId, body('FAILED'));
    expect(qb.comment).toHaveBeenCalledWith(expect.stringContaining('@cross-org:'));
  });

  it('reads the terminal row from the PRIMARY writer so a lagging replica does not 404 (M10)', async () => {
    // The repo is bound to the default (writer) token, not 'read'. The runner
    // writes the terminal row then immediately POSTs here; reading from the
    // writer guarantees the just-written row is visible and the event fires.
    qb.getOne.mockResolvedValueOnce(row());
    await expect(controller.postTerminal(flowRunId, body('FAILED'))).resolves.toBeUndefined();
    expect(emitter.sendMessage).toHaveBeenCalledWith('run.failed', expect.any(Object));
  });

  // ---------------------------------------------------------------------------
  // Emit-once idempotency (PATTERN-IDEMPOTENT)
  // ---------------------------------------------------------------------------

  describe('emit-once idempotency marker', () => {
    it('calls redis.set with the correct marker key and NX semantics', async () => {
      qb.getOne.mockResolvedValueOnce(row());
      await controller.postTerminal(flowRunId, body('FAILED'));

      expect(redis.set).toHaveBeenCalledWith(`kf:run-terminal-emitted:${flowRunId}:FAILED`, '1', 'PX', expect.any(Number), 'NX');
    });

    it('emits the event when redis.set returns OK (marker newly acquired)', async () => {
      redis.set.mockResolvedValueOnce('OK');
      qb.getOne.mockResolvedValueOnce(row());

      await controller.postTerminal(flowRunId, body('FAILED'));

      expect(emitter.sendMessage).toHaveBeenCalledTimes(1);
    });

    it('does NOT re-emit when redis.set returns null (marker already present — runner retry)', async () => {
      // SET NX on an existing key returns null (not 'OK').
      redis.set.mockResolvedValueOnce(null);
      qb.getOne.mockResolvedValueOnce(row());

      await controller.postTerminal(flowRunId, body('FAILED'));

      expect(emitter.sendMessage).not.toHaveBeenCalled();
    });

    /**
     * RES-SVC-12: the marker is claimed BEFORE the emit, so an emit that threw
     * (or a pod that died mid-emit) left the marker standing for its full TTL —
     * the runner's retry then got a 204 and NO event was ever emitted. That is
     * exactly the loss the fail-open-to-emit design claims to prevent, arriving
     * by the other door.
     */
    it('releases the emit-once marker when the emit fails, so the runner retry is not swallowed', async () => {
      qb.getOne.mockResolvedValueOnce(row());
      emitter.sendMessage.mockRejectedValueOnce(new Error('event bus down'));

      await expect(controller.postTerminal(flowRunId, body('FAILED'))).rejects.toThrow('event bus down');

      expect(redis.del).toHaveBeenCalledWith(`kf:run-terminal-emitted:${flowRunId}:FAILED`);
    });

    it('does not mask the original emit error when the marker release also fails', async () => {
      qb.getOne.mockResolvedValueOnce(row());
      emitter.sendMessage.mockRejectedValueOnce(new Error('event bus down'));
      redis.del.mockRejectedValueOnce(new Error('redis down'));

      await expect(controller.postTerminal(flowRunId, body('FAILED'))).rejects.toThrow('event bus down');
    });

    it('does NOT release the marker on a successful emit — that is the whole point of it', async () => {
      qb.getOne.mockResolvedValueOnce(row());

      await controller.postTerminal(flowRunId, body('FAILED'));

      expect(emitter.sendMessage).toHaveBeenCalledTimes(1);
      expect(redis.del).not.toHaveBeenCalled();
    });

    it('returns 204 (resolves undefined) even on a duplicate POST', async () => {
      redis.set.mockResolvedValueOnce(null);
      qb.getOne.mockResolvedValueOnce(row());

      await expect(controller.postTerminal(flowRunId, body('FAILED'))).resolves.toBeUndefined();
    });

    it('still reads the DB row before checking the marker (404 takes priority over idempotency skip)', async () => {
      // Row not found → should throw 404 before ever touching Redis
      qb.getOne.mockResolvedValueOnce(null);

      await expect(controller.postTerminal(flowRunId, body('FAILED'))).rejects.toMatchObject({ status: 404 });
      // redis.set must NOT have been called — the 404 path exits before the marker
      expect(redis.set).not.toHaveBeenCalled();
    });

    it('FAIL-OPEN: emits the event when redis.set throws (Redis outage) — a lost event is worse than a duplicate', async () => {
      // Redis down → SET throws. Must NOT 500; must STILL emit so in-process
      // consumers don't miss a run-completed/failed notification.
      redis.set.mockRejectedValueOnce(new Error('Redis connection refused'));
      qb.getOne.mockResolvedValueOnce(row());

      // Should not throw (not a 500)
      await expect(controller.postTerminal(flowRunId, body('FAILED'))).resolves.toBeUndefined();
      // Must still emit
      expect(emitter.sendMessage).toHaveBeenCalledWith('run.failed', expect.objectContaining({ flowRunId }));
    });
  });

  // ---------------------------------------------------------------------------
  // Double-emit consumer-idempotency contract (svc-flows-runs-8)
  // ---------------------------------------------------------------------------
  describe('double-emit terminal POST → exactly one event (svc-flows-runs-8)', () => {
    /**
     * Stateful SET NX simulation: the FIRST set for a given key returns 'OK'
     * (marker acquired); every subsequent set for that key returns null (already
     * present). Models the real Redis SET NX semantics a runner retry would hit.
     */
    function statefulSetNx(): jest.Mock {
      const keys = new Set<string>();
      return jest.fn((key: string) => {
        if (keys.has(key)) return Promise.resolve(null);
        keys.add(key);
        return Promise.resolve('OK');
      });
    }

    it('two identical (flowRunId, status) terminal POSTs emit the event exactly ONCE', async () => {
      redis.set = statefulSetNx();
      qb.getOne.mockResolvedValue(row());

      // Simulate the runner retrying the SAME terminal POST twice.
      await controller.postTerminal(flowRunId, body('FAILED'));
      await controller.postTerminal(flowRunId, body('FAILED'));

      // The emit-once marker collapses the retry: exactly one event reaches the
      // bus, so every downstream consumer (outbound-webhook dispatch, template-test)
      // fires at most once. This is the contract the fail-open marker depends on.
      expect(emitter.sendMessage).toHaveBeenCalledTimes(1);
      expect(emitter.sendMessage).toHaveBeenCalledWith('run.failed', expect.objectContaining({ flowRunId }));
    });

    it('a genuinely different terminal status for the same run is NOT suppressed (distinct marker key)', async () => {
      redis.set = statefulSetNx();
      qb.getOne.mockResolvedValueOnce(row()).mockResolvedValueOnce(row({ status: RunStatusENUM.SUCCEEDED }));

      // run-recovered flow: a FAILED terminal already emitted, then a later
      // SUCCEEDED terminal for the same run id must STILL emit (different key).
      await controller.postTerminal(flowRunId, body('FAILED'));
      await controller.postTerminal(flowRunId, body('SUCCEEDED'));

      expect(emitter.sendMessage).toHaveBeenCalledTimes(2);
      expect(emitter.sendMessage).toHaveBeenCalledWith('run.failed', expect.objectContaining({ flowRunId }));
      expect(emitter.sendMessage).toHaveBeenCalledWith('run.completed', expect.objectContaining({ flowRunId }));
    });
  });
});
