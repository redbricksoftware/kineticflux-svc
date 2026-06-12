import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { FlowRun, RunStatusENUM } from '@kineticflux/shared-dto';
import { InternalRunTerminalController } from './internalRunTerminal.controller.js';
import { InternalRunnerGuard } from '../../artifacts/guards/internal-runner.guard.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SHARED_REDIS_CLIENT } from '../../shared/shared.constants.js';

describe('InternalRunTerminalController', () => {
  let controller: InternalRunTerminalController;
  let emitter: { sendMessage: jest.Mock };
  let runsRepo: { findOne: jest.Mock<Promise<unknown>, [{ where?: Record<string, unknown>; relations?: Record<string, unknown> }]> };
  let redis: { set: jest.Mock };

  beforeEach(async () => {
    emitter = { sendMessage: jest.fn().mockResolvedValue(undefined) };
    runsRepo = { findOne: jest.fn<Promise<unknown>, [{ where?: Record<string, unknown>; relations?: Record<string, unknown> }]>() };
    // Default: SET NX returns 'OK' (marker newly set — proceed with emit)
    redis = { set: jest.fn().mockResolvedValue('OK') };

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
    runsRepo.findOne.mockResolvedValueOnce(row());
    await controller.postTerminal(flowRunId, body('FAILED'));
    expect(emitter.sendMessage).toHaveBeenCalledWith('run.failed', {
      organizationId,
      flowId,
      flowName: 'My Flow',
      flowRunId,
      errorType: 'COMPONENT_ERROR',
      errorMessage: 'boom',
    });
  });

  it('emits run.completed for status SUCCEEDED', async () => {
    runsRepo.findOne.mockResolvedValueOnce(row());
    await controller.postTerminal(flowRunId, body('SUCCEEDED'));
    expect(emitter.sendMessage).toHaveBeenCalledWith('run.completed', expect.any(Object));
  });

  it('emits run.timed_out for status TIMED_OUT', async () => {
    runsRepo.findOne.mockResolvedValueOnce(row());
    await controller.postTerminal(flowRunId, body('TIMED_OUT'));
    expect(emitter.sendMessage).toHaveBeenCalledWith('run.timed_out', expect.any(Object));
  });

  it('emits run.cancelled for status CANCELLED', async () => {
    runsRepo.findOne.mockResolvedValueOnce(row());
    await controller.postTerminal(flowRunId, body('CANCELLED'));
    expect(emitter.sendMessage).toHaveBeenCalledWith('run.cancelled', expect.any(Object));
  });

  it('returns 404 when the FlowRun does not exist', async () => {
    runsRepo.findOne.mockResolvedValueOnce(null);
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
    runsRepo.findOne.mockResolvedValueOnce(row()); // returns the row (different org)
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
    runsRepo.findOne.mockResolvedValueOnce(row());
    await controller.postTerminal(flowRunId, body('FAILED'));
    expect(emitter.sendMessage).toHaveBeenCalledWith('run.failed', expect.any(Object));
  });

  it('forwards optional fields as null when omitted', async () => {
    runsRepo.findOne.mockResolvedValueOnce(row({ flow: { flowId, name: null } as unknown as FlowRun['flow'] }));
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
    });
  });

  it('ignores body.flowId / body.flowName and uses DB row values (audit svc-Vuln-3)', async () => {
    // A compromised runner / leaked SVC_INTERNAL_TOKEN must not be able to
    // forge attacker-controlled flowName values into the event payload. The
    // controller MUST resolve flowId and flowName from the DB row.
    const realFlowId = '22222222-2222-2222-2222-222222222222';
    const realFlowName = 'Real Customer Flow';
    runsRepo.findOne.mockResolvedValueOnce(row({ flowId: realFlowId, flow: { flowId: realFlowId, name: realFlowName } as FlowRun['flow'] }));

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
    });
  });

  it('uses relations: { flow: true } so flowName joins from Flow.name (audit svc-Vuln-3)', async () => {
    runsRepo.findOne.mockResolvedValueOnce(row());
    await controller.postTerminal(flowRunId, body('FAILED'));
    const findOneArg = runsRepo.findOne.mock.calls[0][0];
    // XC-org-scoping-F2: lookup is by flowRunId ONLY (not organizationId predicate).
    expect(findOneArg.where).toMatchObject({ flowRunId });
    expect((findOneArg.where as Record<string, unknown>)['organizationId']).toBeUndefined();
    expect(findOneArg.relations).toMatchObject({ flow: true });
  });

  it('reads the terminal row from the PRIMARY writer so a lagging replica does not 404 (M10)', async () => {
    // The repo is bound to the default (writer) token, not 'read'. The runner
    // writes the terminal row then immediately POSTs here; reading from the
    // writer guarantees the just-written row is visible and the event fires.
    runsRepo.findOne.mockResolvedValueOnce(row());
    await expect(controller.postTerminal(flowRunId, body('FAILED'))).resolves.toBeUndefined();
    expect(emitter.sendMessage).toHaveBeenCalledWith('run.failed', expect.any(Object));
  });

  // ---------------------------------------------------------------------------
  // Emit-once idempotency (PATTERN-IDEMPOTENT)
  // ---------------------------------------------------------------------------

  describe('emit-once idempotency marker', () => {
    it('calls redis.set with the correct marker key and NX semantics', async () => {
      runsRepo.findOne.mockResolvedValueOnce(row());
      await controller.postTerminal(flowRunId, body('FAILED'));

      expect(redis.set).toHaveBeenCalledWith(`kf:run-terminal-emitted:${flowRunId}:FAILED`, '1', 'PX', expect.any(Number), 'NX');
    });

    it('emits the event when redis.set returns OK (marker newly acquired)', async () => {
      redis.set.mockResolvedValueOnce('OK');
      runsRepo.findOne.mockResolvedValueOnce(row());

      await controller.postTerminal(flowRunId, body('FAILED'));

      expect(emitter.sendMessage).toHaveBeenCalledTimes(1);
    });

    it('does NOT re-emit when redis.set returns null (marker already present — runner retry)', async () => {
      // SET NX on an existing key returns null (not 'OK').
      redis.set.mockResolvedValueOnce(null);
      runsRepo.findOne.mockResolvedValueOnce(row());

      await controller.postTerminal(flowRunId, body('FAILED'));

      expect(emitter.sendMessage).not.toHaveBeenCalled();
    });

    it('returns 204 (resolves undefined) even on a duplicate POST', async () => {
      redis.set.mockResolvedValueOnce(null);
      runsRepo.findOne.mockResolvedValueOnce(row());

      await expect(controller.postTerminal(flowRunId, body('FAILED'))).resolves.toBeUndefined();
    });

    it('still reads the DB row before checking the marker (404 takes priority over idempotency skip)', async () => {
      // Row not found → should throw 404 before ever touching Redis
      runsRepo.findOne.mockResolvedValueOnce(null);

      await expect(controller.postTerminal(flowRunId, body('FAILED'))).rejects.toMatchObject({ status: 404 });
      // redis.set must NOT have been called — the 404 path exits before the marker
      expect(redis.set).not.toHaveBeenCalled();
    });

    it('FAIL-OPEN: emits the event when redis.set throws (Redis outage) — a lost event is worse than a duplicate', async () => {
      // Redis down → SET throws. Must NOT 500; must STILL emit so in-process
      // consumers don't miss a run-completed/failed notification.
      redis.set.mockRejectedValueOnce(new Error('Redis connection refused'));
      runsRepo.findOne.mockResolvedValueOnce(row());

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
      runsRepo.findOne.mockResolvedValue(row());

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
      runsRepo.findOne.mockResolvedValue(row());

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
