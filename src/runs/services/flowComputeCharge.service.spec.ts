import { BadGatewayException, BadRequestException, UnprocessableEntityException, Logger } from '@nestjs/common';
import type { Repository } from 'typeorm';
import { RunStatusENUM } from '@kineticflux/shared-dto/enums/flowRun.enum';
import type { FlowRun } from '@kineticflux/shared-dto/runs/flowRun.entity';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';
import type { ComputeAttempt } from '../billableCompute.js';
import { FlowComputeChargeService } from './flowComputeCharge.service.js';

const ORG_ID = '00000000-0000-4000-8000-000000000000';
const RUN_ID = '11111111-1111-4111-8111-111111111111';

const STARTED = new Date('2026-08-01T00:00:00.000Z');
const FINISHED = new Date('2026-08-01T00:15:00.000Z'); // 15 min

type Run = Partial<FlowRun> & { computeAttempts?: ComputeAttempt[] };

function makeRun(overrides: Run = {}): Run {
  return { flowRunId: RUN_ID, flowId: 'flow-1', organizationId: ORG_ID, status: RunStatusENUM.SUCCEEDED, startedAt: STARTED, finishedAt: FINISHED, computeChargedAt: null, ...overrides };
}

function harness(run: Run | null) {
  const query = jest.fn().mockResolvedValue(run ? [run] : []);
  const update = jest.fn().mockResolvedValue({ affected: 1 });
  const recordFlowComputeAdmin = jest.fn().mockResolvedValue({ id: 'fc-1', creditsChargedMicro: '3000000', replayed: false });
  const sendMessage = jest.fn().mockResolvedValue(undefined);

  const svc = new FlowComputeChargeService({ update } as unknown as Repository<FlowRun>, { query } as unknown as Repository<FlowRun>, { recordFlowComputeAdmin } as unknown as TokenSvcClientService, { sendMessage } as unknown as KFEventEmitterV2);
  return { svc, query, update, recordFlowComputeAdmin, sendMessage };
}

/** First argument of a mock's first call, typed at the call site. */
function firstArg<T>(mock: jest.Mock): T {
  return (mock.mock.calls[0] as [T])[0];
}

describe('FlowComputeChargeService.chargeForRun', () => {
  it('charges a finished run: posts the duration, stamps the marker, emits run.compute_charged', async () => {
    const h = harness(makeRun());

    await expect(h.svc.chargeForRun(RUN_ID, ORG_ID)).resolves.toBe('charged');

    expect(h.recordFlowComputeAdmin).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: ORG_ID,
        flowRunId: RUN_ID,
        durationMs: '900000',
        occurredAt: FINISHED.toISOString(),
        // The flowRunId IS the idempotency key — that is what lets the listener
        // and the sweep both post the same run without double charging.
        idempotencyKey: RUN_ID,
      }),
    );
    expect(h.update).toHaveBeenCalledWith({ flowRunId: RUN_ID, organizationId: ORG_ID }, expect.objectContaining({ computeChargedAt: expect.any(Date) as Date }));
    expect(h.sendMessage).toHaveBeenCalledWith('run.compute_charged', expect.objectContaining({ flowRunId: RUN_ID, organizationId: ORG_ID, creditsChargedMicro: '3000000' }));
  });

  /**
   * Every query in this service is org-scoped — svc's dev-time org-filter guard
   * throws on a bare PK lookup, and more importantly a cross-org read here would
   * bill the wrong tenant for someone else's compute.
   */
  it('scopes the lookup by organizationId, not just the run id', async () => {
    const h = harness(makeRun());
    await h.svc.chargeForRun(RUN_ID, ORG_ID);
    expect(h.query).toHaveBeenCalledWith(expect.stringMatching(/WHERE "flowRunId" = \$1 AND "organizationId" = \$2$/), [RUN_ID, ORG_ID]);
  });

  it('never loads flowSnapshot — the explicit select keeps the graph blob off this hot path', async () => {
    const h = harness(makeRun());
    await h.svc.chargeForRun(RUN_ID, ORG_ID);
    expect(firstArg<string>(h.query)).not.toMatch(/\*|flowSnapshot/);
  });

  it('skips a run that never started — a queued-then-cancelled run is free', async () => {
    const h = harness(makeRun({ status: RunStatusENUM.CANCELLED, startedAt: null }));
    await expect(h.svc.chargeForRun(RUN_ID, ORG_ID)).resolves.toBe('skipped_not_started');
    expect(h.recordFlowComputeAdmin).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it('charges one amount for all attempts, and tells token-svc of each (svc-986-03)', async () => {
    const computeAttempts = [10_000, 60_000, 5_000].map((ms, i) => ({ attempt: i + 1, ms }));
    const h = harness(makeRun({ status: RunStatusENUM.FAILED, computeAttempts }));
    await expect(h.svc.chargeForRun(RUN_ID, ORG_ID)).resolves.toBe('charged');
    expect(h.recordFlowComputeAdmin).toHaveBeenCalledTimes(1);
    expect(firstArg(h.recordFlowComputeAdmin)).toMatchObject({ durationMs: '60000', idempotencyKey: RUN_ID, metadata: { attempts: computeAttempts } });
  });

  it('charges a run that was cancelled while it waited for its second attempt', async () => {
    const h = harness(makeRun({ status: RunStatusENUM.CANCELLED, startedAt: null, computeAttempts: [{ attempt: 1, ms: 10_000 }] }));
    await expect(h.svc.chargeForRun(RUN_ID, ORG_ID)).resolves.toBe('charged');
    expect(firstArg(h.recordFlowComputeAdmin)).toMatchObject({ durationMs: '10000' });
  });

  it('charges nothing when the platform lost every attempt, not even the smallest amount, and is done with the run', async () => {
    const h = harness(makeRun({ status: RunStatusENUM.FAILED, computeAttempts: [{ attempt: 1, ms: 10_000, lost: true, free: true }] }));
    await expect(h.svc.chargeForRun(RUN_ID, ORG_ID)).resolves.toBe('free_platform_fault');
    expect(h.recordFlowComputeAdmin).not.toHaveBeenCalled();
    expect(h.update).toHaveBeenCalledWith({ flowRunId: RUN_ID, organizationId: ORG_ID }, { computeChargedAt: expect.any(Date) as Date });
  });

  it('skips a run already marked charged', async () => {
    const h = harness(makeRun({ computeChargedAt: new Date() }));
    await expect(h.svc.chargeForRun(RUN_ID, ORG_ID)).resolves.toBe('skipped_already_charged');
    expect(h.recordFlowComputeAdmin).not.toHaveBeenCalled();
  });

  it.each([RunStatusENUM.QUEUED, RunStatusENUM.RUNNING])('skips a non-terminal run (%s)', async (status) => {
    const h = harness(makeRun({ status }));
    await expect(h.svc.chargeForRun(RUN_ID, ORG_ID)).resolves.toBe('skipped_not_terminal');
    expect(h.recordFlowComputeAdmin).not.toHaveBeenCalled();
  });

  it('skips (without throwing) when the run is not visible to this org', async () => {
    const h = harness(null);
    await expect(h.svc.chargeForRun(RUN_ID, ORG_ID)).resolves.toBe('skipped_not_found');
    expect(h.recordFlowComputeAdmin).not.toHaveBeenCalled();
  });

  // Ruling #2: failed / timed-out / cancelled-mid-run runs consumed compute and ARE charged.
  it.each([RunStatusENUM.FAILED, RunStatusENUM.TIMED_OUT, RunStatusENUM.CANCELLED])('charges a %s run that had started', async (status) => {
    const h = harness(makeRun({ status }));
    await expect(h.svc.chargeForRun(RUN_ID, ORG_ID)).resolves.toBe('charged');
  });

  it('falls back to now() for a terminal run with a null finishedAt, and never posts a negative duration', async () => {
    const h = harness(makeRun({ finishedAt: null, startedAt: new Date(Date.now() - 60_000) }));
    await expect(h.svc.chargeForRun(RUN_ID, ORG_ID)).resolves.toBe('charged');
    const body = firstArg<{ durationMs: string }>(h.recordFlowComputeAdmin);
    expect(Number(body.durationMs)).toBeGreaterThanOrEqual(60_000);
    expect(body.durationMs).not.toMatch(/-/);
  });

  it('clamps a clock-skewed finishedAt < startedAt to zero rather than posting a negative duration', async () => {
    const h = harness(makeRun({ startedAt: FINISHED, finishedAt: STARTED }));
    await expect(h.svc.chargeForRun(RUN_ID, ORG_ID)).resolves.toBe('charged');
    expect(firstArg(h.recordFlowComputeAdmin)).toMatchObject({ durationMs: '0' });
  });

  it('reports replayed charges as charged and still stamps the marker (the crash-between-POST-and-stamp heal)', async () => {
    const h = harness(makeRun());
    h.recordFlowComputeAdmin.mockResolvedValue({ id: 'fc-1', creditsChargedMicro: '3000000', replayed: true });

    await expect(h.svc.chargeForRun(RUN_ID, ORG_ID)).resolves.toBe('charged');
    expect(h.update).toHaveBeenCalled();
  });

  /**
   * A 4xx is our own defect (malformed body, bad uuid). Retrying it forever
   * would burn a sweep slot every 5 minutes for a POST that can never succeed —
   * so it must NOT stamp the marker (the run stays visibly uncharged) and must
   * log loudly enough to be found.
   *
   * It reports `failed_permanent` rather than a bare `failed` so the sweep can
   * step over it: batches are ordered oldest-first, so a poison run treated as
   * "token-svc is down" would sit at the head of every future batch and starve
   * every run behind it.
   */
  it('says when token-svc does not know the organization, which goes for all its runs', async () => {
    const h = harness(makeRun());
    h.recordFlowComputeAdmin.mockRejectedValue(new UnprocessableEntityException({ code: 'ORG_NOT_PROVISIONED', message: 'x', upstreamStatus: 422 }));
    const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    await expect(h.svc.chargeForRun(RUN_ID, ORG_ID)).resolves.toBe('failed_unknown_org');
    errorSpy.mockRestore();
    expect(h.update).not.toHaveBeenCalled();
  });

  it('leaves the run uncharged and logs at ERROR on a permanent 4xx', async () => {
    const h = harness(makeRun());
    h.recordFlowComputeAdmin.mockRejectedValue(new BadRequestException({ message: 'durationMs must be a number string' }));
    const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    try {
      await expect(h.svc.chargeForRun(RUN_ID, ORG_ID)).resolves.toBe('failed_permanent');
      expect(h.update).not.toHaveBeenCalled();
      expect(h.sendMessage).not.toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it('leaves the run uncharged on a 5xx and logs at WARN, not ERROR — the sweep will retry it', async () => {
    const h = harness(makeRun());
    h.recordFlowComputeAdmin.mockRejectedValue(new BadGatewayException('token-svc down'));
    const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    try {
      await expect(h.svc.chargeForRun(RUN_ID, ORG_ID)).resolves.toBe('failed_transient');
      expect(h.update).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it('never throws out of chargeForRun — callers are fire-and-forget', async () => {
    const h = harness(makeRun());
    h.recordFlowComputeAdmin.mockRejectedValue(new Error('socket hang up'));
    await expect(h.svc.chargeForRun(RUN_ID, ORG_ID)).resolves.toBe('failed_transient');
  });

  /**
   * If the DB read itself fails we must still not throw: this runs off a
   * synchronous event bus, where an unhandled rejection would surface as a
   * process-level warning far from the cause.
   */
  it('reports failed rather than throwing when the run lookup itself errors', async () => {
    const h = harness(makeRun());
    h.query.mockRejectedValue(new Error('read replica unavailable'));
    await expect(h.svc.chargeForRun(RUN_ID, ORG_ID)).resolves.toBe('failed_transient');
  });
});
