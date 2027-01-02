import { BadGatewayException, BadRequestException, ForbiddenException, HttpException, Logger, NotFoundException, UnauthorizedException } from '@nestjs/common';
import type { Repository } from 'typeorm';
import { RunStatusENUM } from '@kineticflux/shared-dto/enums/flowRun.enum';
import type { FlowRun } from '@kineticflux/shared-dto/runs/flowRun.entity';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { UsageMetersService } from '../../token-svc/services/usageMeters.service.js';
import type { RefusedFlowCompute } from '../entities/refusedFlowCompute.entity.js';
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
  const recordFlowCompute = jest.fn().mockResolvedValue({ blocks: 3, event: { id: 'fc-1', replayed: false } });
  const noteRefusal = jest.fn().mockResolvedValue([{ refusals: 1, nextAttemptAt: new Date() }]);
  const forgetRefusal = jest.fn().mockResolvedValue({ affected: 0 });
  const sendMessage = jest.fn().mockResolvedValue(undefined);

  const svc = new FlowComputeChargeService(
    { update } as unknown as Repository<FlowRun>,
    { query } as unknown as Repository<FlowRun>,
    { recordFlowCompute } as unknown as UsageMetersService,
    { sendMessage } as unknown as KFEventEmitterV2,
    { query: noteRefusal, delete: forgetRefusal } as unknown as Repository<RefusedFlowCompute>,
  );
  return { svc, noteRefusal, forgetRefusal, query, update, recordFlowCompute, sendMessage };
}

/** First argument of a mock's first call, typed at the call site. */
function firstArg<T>(mock: jest.Mock): T {
  return (mock.mock.calls[0] as [T])[0];
}

describe('FlowComputeChargeService.chargeForRun', () => {
  it('charges a finished run: posts the duration, stamps the marker, emits run.compute_charged', async () => {
    const h = harness(makeRun());

    await expect(h.svc.chargeForRun(RUN_ID, ORG_ID)).resolves.toBe('charged');

    // The key of the event is the flowRunId (`UsageMetersService`), so the listener and the
    // sweep can both send the same run.
    expect(h.recordFlowCompute).toHaveBeenCalledWith({ orgId: ORG_ID, flowRunId: RUN_ID, durationMs: 900_000, occurredAt: FINISHED.toISOString(), dimensions: { flowId: 'flow-1', status: RunStatusENUM.SUCCEEDED, attempts: 1 } });
    expect(h.update).toHaveBeenCalledWith({ flowRunId: RUN_ID, organizationId: ORG_ID }, expect.objectContaining({ computeChargedAt: expect.any(Date) as Date }));
    expect(h.sendMessage).toHaveBeenCalledWith('run.compute_charged', { flowRunId: RUN_ID, organizationId: ORG_ID, meterEventId: 'fc-1', blocks: 3, durationMs: '900000', replayed: false });
  });

  it('bills nothing without token-svc, and does not come back to the run later', async () => {
    const before = process.env.TOKEN_SVC_ENABLED;
    process.env.TOKEN_SVC_ENABLED = 'false';
    try {
      const h = harness(makeRun());
      await expect(h.svc.chargeForRun(RUN_ID, ORG_ID)).resolves.toBe('free_no_billing');
      expect(h.recordFlowCompute).not.toHaveBeenCalled();
      expect(h.update).toHaveBeenCalledWith({ flowRunId: RUN_ID, organizationId: ORG_ID }, expect.objectContaining({ computeChargedAt: expect.any(Date) as Date }));
    } finally {
      if (before === undefined) delete process.env.TOKEN_SVC_ENABLED;
      else process.env.TOKEN_SVC_ENABLED = before;
    }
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
    expect(h.recordFlowCompute).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it('charges one amount for all attempts, and says how many there were (svc-986-03)', async () => {
    const computeAttempts = [10_000, 60_000, 5_000].map((ms, i) => ({ attempt: i + 1, ms }));
    const h = harness(makeRun({ status: RunStatusENUM.FAILED, computeAttempts }));
    await expect(h.svc.chargeForRun(RUN_ID, ORG_ID)).resolves.toBe('charged');
    expect(h.recordFlowCompute).toHaveBeenCalledTimes(1);
    expect(firstArg(h.recordFlowCompute)).toMatchObject({ durationMs: 60_000, dimensions: { attempts: 3 } });
  });

  it('charges a run that was cancelled while it waited for its second attempt', async () => {
    const h = harness(makeRun({ status: RunStatusENUM.CANCELLED, startedAt: null, computeAttempts: [{ attempt: 1, ms: 10_000 }] }));
    await expect(h.svc.chargeForRun(RUN_ID, ORG_ID)).resolves.toBe('charged');
    expect(firstArg(h.recordFlowCompute)).toMatchObject({ durationMs: 10_000 });
  });

  it('charges nothing when the platform lost every attempt, not even the smallest amount, and is done with the run', async () => {
    const h = harness(makeRun({ status: RunStatusENUM.FAILED, computeAttempts: [{ attempt: 1, ms: 10_000, lost: true, free: true }] }));
    await expect(h.svc.chargeForRun(RUN_ID, ORG_ID)).resolves.toBe('free_platform_fault');
    expect(h.recordFlowCompute).not.toHaveBeenCalled();
    expect(h.update).toHaveBeenCalledWith({ flowRunId: RUN_ID, organizationId: ORG_ID }, { computeChargedAt: expect.any(Date) as Date });
  });

  it('skips a run already marked charged', async () => {
    const h = harness(makeRun({ computeChargedAt: new Date() }));
    await expect(h.svc.chargeForRun(RUN_ID, ORG_ID)).resolves.toBe('skipped_already_charged');
    expect(h.recordFlowCompute).not.toHaveBeenCalled();
  });

  it.each([RunStatusENUM.QUEUED, RunStatusENUM.RUNNING])('skips a non-terminal run (%s)', async (status) => {
    const h = harness(makeRun({ status }));
    await expect(h.svc.chargeForRun(RUN_ID, ORG_ID)).resolves.toBe('skipped_not_terminal');
    expect(h.recordFlowCompute).not.toHaveBeenCalled();
  });

  it('skips (without throwing) when the run is not visible to this org', async () => {
    const h = harness(null);
    await expect(h.svc.chargeForRun(RUN_ID, ORG_ID)).resolves.toBe('skipped_not_found');
    expect(h.recordFlowCompute).not.toHaveBeenCalled();
  });

  // Ruling #2: failed / timed-out / cancelled-mid-run runs consumed compute and ARE charged.
  it.each([RunStatusENUM.FAILED, RunStatusENUM.TIMED_OUT, RunStatusENUM.CANCELLED])('charges a %s run that had started', async (status) => {
    const h = harness(makeRun({ status }));
    await expect(h.svc.chargeForRun(RUN_ID, ORG_ID)).resolves.toBe('charged');
  });

  it('falls back to now() for a terminal run with a null finishedAt, and never posts a negative duration', async () => {
    const h = harness(makeRun({ finishedAt: null, startedAt: new Date(Date.now() - 60_000) }));
    await expect(h.svc.chargeForRun(RUN_ID, ORG_ID)).resolves.toBe('charged');
    expect(firstArg<{ durationMs: number }>(h.recordFlowCompute).durationMs).toBeGreaterThanOrEqual(60_000);
  });

  it('clamps a clock-skewed finishedAt < startedAt to zero rather than posting a negative duration', async () => {
    const h = harness(makeRun({ startedAt: FINISHED, finishedAt: STARTED }));
    await expect(h.svc.chargeForRun(RUN_ID, ORG_ID)).resolves.toBe('charged');
    expect(firstArg(h.recordFlowCompute)).toMatchObject({ durationMs: 0 });
  });

  it('reports replayed charges as charged and still stamps the marker (the crash-between-POST-and-stamp heal)', async () => {
    const h = harness(makeRun());
    h.recordFlowCompute.mockResolvedValue({ blocks: 3, event: { id: 'fc-1', replayed: true } });

    await expect(h.svc.chargeForRun(RUN_ID, ORG_ID)).resolves.toBe('charged');
    expect(h.update).toHaveBeenCalled();
  });

  // An answer, so the sweep goes on with other runs and comes back to this one ever later. How
  // often and how late is tested with a database.
  it.each([
    ['an unknown organization', new NotFoundException(), 'refused_organization'],
    ['an inactive organization', new ForbiddenException(), 'refused_organization'],
    ['a meter that is switched off', new BadRequestException(), 'refused_run'],
    ['a hard cap', new HttpException({ code: 'METER_HARD_CAP_EXCEEDED' }, 429), 'refused_run'],
  ])('notes the refusal for %s and leaves the run uncharged', async (_why, error, outcome) => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const h = harness(makeRun());
    h.recordFlowCompute.mockRejectedValue(error);
    await expect(h.svc.chargeForRun(RUN_ID, ORG_ID)).resolves.toBe(outcome);
    expect(h.noteRefusal).toHaveBeenCalledWith(expect.stringContaining('refused_flow_compute'), expect.arrayContaining([RUN_ID, ORG_ID]));
    expect(h.update).not.toHaveBeenCalled();
    expect(h.sendMessage).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('(1 of 10)'));
    warn.mockRestore();
  });

  it('says at ERROR that a run was refused for the last time', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const h = harness(makeRun());
    h.recordFlowCompute.mockRejectedValue(new BadRequestException());
    h.noteRefusal.mockResolvedValue([{ refusals: 10, nextAttemptAt: null }]);
    await expect(h.svc.chargeForRun(RUN_ID, ORG_ID)).resolves.toBe('refused_run');
    expect(error).toHaveBeenCalledWith(expect.stringContaining('stays uncharged'));
    error.mockRestore();
  });

  it.each([new HttpException({ code: 'TOO_MANY_REQUESTS' }, 429), new UnauthorizedException()])('takes %s for no refusal of the run', async (error) => {
    const h = harness(makeRun());
    h.recordFlowCompute.mockRejectedValue(error);
    await expect(h.svc.chargeForRun(RUN_ID, ORG_ID)).resolves.toBe('failed_transient');
    expect(h.noteRefusal).not.toHaveBeenCalled();
  });

  it('leaves the run uncharged on a 5xx and logs at WARN, not ERROR — the sweep will retry it', async () => {
    const h = harness(makeRun());
    h.recordFlowCompute.mockRejectedValue(new BadGatewayException('token-svc down'));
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
    h.recordFlowCompute.mockRejectedValue(new Error('socket hang up'));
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
