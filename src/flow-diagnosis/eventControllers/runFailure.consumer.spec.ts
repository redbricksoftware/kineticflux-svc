import 'reflect-metadata';
import { EVENT_LISTENER_METADATA } from '@nestjs/event-emitter/dist/constants.js';
import type { FlowDiagnosis } from '@kineticflux/shared-dto';
import type { DiagnosisEligibilityService, DiagnosisLease, EvaluateAndCreateResult } from '../services/diagnosisEligibility.service.js';
import type { DiagnosisJobService } from '../services/diagnosisJob.service.js';
import { RunFailureDiagnosisConsumer } from './runFailure.consumer.js';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const FLOW_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const RUN_ID = 'dddddddd-dddd-dddd-dddd-dddddddddddd';

// Terminal-bridge shape (internalRunTerminal.controller): flowName + errorType/errorMessage.
const bridgePayload = { organizationId: ORG, flowId: FLOW_ID, flowName: 'Slack Welcome', flowRunId: RUN_ID, errorType: 'TIMEOUT', errorMessage: 'boom' };
// Reconciler / agent shape: status + actorUserId, no flowName/errorMessage.
const reconcilerPayload = { flowRunId: RUN_ID, flowId: FLOW_ID, organizationId: ORG, status: 'FAILED', actorUserId: null };

const makeLease = (): DiagnosisLease => ({ slotToken: 'slot-1', budgetReservationId: 'resv-1', creditReservationId: 'cred-1' });

function build(result: EvaluateAndCreateResult = { created: { diagnosisId: 'diag-1', flowId: FLOW_ID, flowRunId: RUN_ID } as FlowDiagnosis, lease: makeLease() }) {
  const evaluateAndCreate = jest.fn(() => Promise.resolve(result));
  const releaseLease = jest.fn(() => Promise.resolve(undefined));
  const run = jest.fn(() => Promise.resolve(undefined));
  const eligibility = { evaluateAndCreate, releaseLease } as unknown as DiagnosisEligibilityService;
  const job = { run } as unknown as DiagnosisJobService;
  const consumer = new RunFailureDiagnosisConsumer(eligibility, job);
  return { consumer, evaluateAndCreate, releaseLease, run };
}

/** Collect every event name any @OnEvent-decorated method on the class subscribes to. */
function subscribedEvents(): string[] {
  const proto = RunFailureDiagnosisConsumer.prototype as unknown as Record<string, unknown>;
  const out: string[] = [];
  for (const name of Object.getOwnPropertyNames(proto)) {
    const fn = proto[name];
    if (typeof fn !== 'function') continue;
    const meta = Reflect.getMetadata(EVENT_LISTENER_METADATA, fn) as Array<{ event: string | string[] }> | undefined;
    if (!meta) continue;
    for (const m of meta) out.push(...(Array.isArray(m.event) ? m.event : [m.event]));
  }
  return out;
}

describe('RunFailureDiagnosisConsumer', () => {
  afterEach(() => jest.clearAllMocks());

  it('subscribes to both run.failed and run.timed_out', () => {
    const events = subscribedEvents();
    expect(events).toContain('run.failed');
    expect(events).toContain('run.timed_out');
  });

  it('onRunFailed tolerates the terminal-bridge payload shape and evaluates by org+runId', async () => {
    const { consumer, evaluateAndCreate } = build();
    await consumer.onRunFailed(bridgePayload);
    expect(evaluateAndCreate).toHaveBeenCalledWith({ organizationId: ORG, flowRunId: RUN_ID });
  });

  it('onRunTimedOut tolerates the reconciler payload shape and evaluates by org+runId', async () => {
    const { consumer, evaluateAndCreate } = build();
    await consumer.onRunTimedOut(reconcilerPayload);
    expect(evaluateAndCreate).toHaveBeenCalledWith({ organizationId: ORG, flowRunId: RUN_ID });
  });

  // WS-D/R4 item 3: the job's usage POST names the hold so token-svc nets the
  // charge against it in the same transaction. Without this hand-off the hold
  // and the charge both sit against the org's cap until releaseLease lands.
  it('on {created}: runs the job, handing it the lease’s budget reservation', async () => {
    const created = { diagnosisId: 'diag-9', flowId: FLOW_ID, flowRunId: RUN_ID } as FlowDiagnosis;
    const { consumer, run } = build({ created, lease: makeLease() });
    await consumer.onRunFailed(bridgePayload);
    expect(run).toHaveBeenCalledWith(created, { budgetReservationId: 'resv-1', creditReservationId: 'cred-1' });
  });

  it('hands over a null reservation unchanged when eligibility fail-opened (nothing was held)', async () => {
    const created = { diagnosisId: 'diag-9', flowId: FLOW_ID, flowRunId: RUN_ID } as FlowDiagnosis;
    const { consumer, run } = build({ created, lease: { slotToken: 'slot-1', budgetReservationId: null, creditReservationId: null } });
    await consumer.onRunFailed(bridgePayload);
    expect(run).toHaveBeenCalledWith(created, { budgetReservationId: null, creditReservationId: null });
  });

  it('on {skipped}: does NOT dispatch the job', async () => {
    const { consumer, run } = build({ skipped: 'COOLDOWN' });
    await consumer.onRunFailed(bridgePayload);
    expect(run).not.toHaveBeenCalled();
  });

  // SVC-DIAG-5: the concurrency slot + budget hold that eligibility took are what
  // bound the fan-out, and they are only meaningful if they are held for the LLM
  // call's real duration and then actually given back.
  describe('lease lifecycle', () => {
    it('awaits the job before releasing — the slot must cover the whole LLM call, not just the dispatch', async () => {
      const lease = makeLease();
      let jobSettled = false;
      const { consumer, run, releaseLease } = build({ created: { diagnosisId: 'diag-9' } as FlowDiagnosis, lease });
      (run as jest.Mock).mockImplementationOnce(
        () =>
          new Promise<void>((resolve) =>
            setImmediate(() => {
              jobSettled = true;
              resolve();
            }),
          ),
      );
      await consumer.onRunFailed(bridgePayload);
      expect(jobSettled).toBe(true);
      expect(releaseLease).toHaveBeenCalledWith(ORG, lease);
      // Ordering, not just occurrence: a release that landed first would hand the
      // slot to the next burst member while this call was still in flight.
      expect((releaseLease as jest.Mock).mock.invocationCallOrder[0]).toBeGreaterThan((run as jest.Mock).mock.invocationCallOrder[0]);
    });

    it('releases the lease when the job rejects — a failed diagnosis must not strand its slot for the full TTL', async () => {
      const lease = makeLease();
      const { consumer, run, releaseLease } = build({ created: { diagnosisId: 'diag-9' } as FlowDiagnosis, lease });
      (run as jest.Mock).mockRejectedValueOnce(new Error('job blew up'));
      await expect(consumer.onRunFailed(bridgePayload)).resolves.toBeUndefined();
      expect(releaseLease).toHaveBeenCalledWith(ORG, lease);
    });

    it('does not release on a {skipped} result — eligibility already released whatever it held', async () => {
      const { consumer, releaseLease } = build({ skipped: 'CONCURRENCY_LIMIT' });
      await consumer.onRunFailed(bridgePayload);
      expect(releaseLease).not.toHaveBeenCalled();
    });
  });

  it('skips (does not call eligibility) when organizationId is missing', async () => {
    const { consumer, evaluateAndCreate } = build();
    await consumer.onRunFailed({ ...bridgePayload, organizationId: '' });
    expect(evaluateAndCreate).not.toHaveBeenCalled();
  });

  it('skips (does not call eligibility) when flowRunId is missing', async () => {
    const { consumer, evaluateAndCreate } = build();
    await consumer.onRunFailed({ ...bridgePayload, flowRunId: undefined });
    expect(evaluateAndCreate).not.toHaveBeenCalled();
  });

  it('never throws into the event bus when eligibility throws', async () => {
    const { consumer, evaluateAndCreate, run } = build();
    (evaluateAndCreate as jest.Mock).mockRejectedValueOnce(new Error('db down'));
    await expect(consumer.onRunFailed(bridgePayload)).resolves.toBeUndefined();
    expect(run).not.toHaveBeenCalled();
  });

  it('never throws when the job rejects', async () => {
    const { consumer, run } = build();
    (run as jest.Mock).mockRejectedValueOnce(new Error('job blew up'));
    await expect(consumer.onRunFailed(bridgePayload)).resolves.toBeUndefined();
  });
});
