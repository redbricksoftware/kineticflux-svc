import 'reflect-metadata';
import { EVENT_LISTENER_METADATA } from '@nestjs/event-emitter/dist/constants.js';
import type { FlowDiagnosis } from '@kineticflux/shared-dto';
import type { DiagnosisEligibilityService, EvaluateAndCreateResult } from '../services/diagnosisEligibility.service.js';
import type { DiagnosisJobService } from '../services/diagnosisJob.service.js';
import { RunFailureDiagnosisConsumer } from './runFailure.consumer.js';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const FLOW_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const RUN_ID = 'dddddddd-dddd-dddd-dddd-dddddddddddd';

// Terminal-bridge shape (internalRunTerminal.controller): flowName + errorType/errorMessage.
const bridgePayload = { organizationId: ORG, flowId: FLOW_ID, flowName: 'Slack Welcome', flowRunId: RUN_ID, errorType: 'TIMEOUT', errorMessage: 'boom' };
// Reconciler / agent shape: status + actorUserId, no flowName/errorMessage.
const reconcilerPayload = { flowRunId: RUN_ID, flowId: FLOW_ID, organizationId: ORG, status: 'FAILED', actorUserId: null };

function build(result: EvaluateAndCreateResult = { created: { diagnosisId: 'diag-1', flowId: FLOW_ID, flowRunId: RUN_ID } as FlowDiagnosis }) {
  const evaluateAndCreate = jest.fn(() => Promise.resolve(result));
  const run = jest.fn(() => Promise.resolve(undefined));
  const eligibility = { evaluateAndCreate } as unknown as DiagnosisEligibilityService;
  const job = { run } as unknown as DiagnosisJobService;
  const consumer = new RunFailureDiagnosisConsumer(eligibility, job);
  return { consumer, evaluateAndCreate, run };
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

  it('on {created}: dispatches the job fire-and-forget', async () => {
    const created = { diagnosisId: 'diag-9', flowId: FLOW_ID, flowRunId: RUN_ID } as FlowDiagnosis;
    const { consumer, run } = build({ created });
    await consumer.onRunFailed(bridgePayload);
    expect(run).toHaveBeenCalledWith(created);
  });

  it('on {skipped}: does NOT dispatch the job', async () => {
    const { consumer, run } = build({ skipped: 'COOLDOWN' });
    await consumer.onRunFailed(bridgePayload);
    expect(run).not.toHaveBeenCalled();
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

  it('never throws when the fire-and-forget job rejects', async () => {
    const { consumer, run } = build();
    (run as jest.Mock).mockRejectedValueOnce(new Error('job blew up'));
    await expect(consumer.onRunFailed(bridgePayload)).resolves.toBeUndefined();
    // give the detached .catch() a tick to settle
    await new Promise((r) => setImmediate(r));
  });
});
