import { AlertKindENUM, AlertSeverityENUM, AlertSourceENUM, type FlowRun } from '@kineticflux/shared-dto';
import type { Repository } from 'typeorm';
import { AlertService } from '../services/alerts.service.js';
import { RunStatusAlertConsumer, RunTerminalEventPayload } from './runStatus.consumer.js';

const ORG_A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const FLOW_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const RUN_ID = 'dddddddd-dddd-dddd-dddd-dddddddddddd';

function makePayload(over: Partial<RunTerminalEventPayload> = {}): RunTerminalEventPayload {
  return {
    organizationId: ORG_A,
    flowId: FLOW_ID,
    flowName: 'Slack Welcome',
    flowRunId: RUN_ID,
    errorType: 'TIMEOUT',
    errorMessage: 'upstream took >30s',
    ...over,
  };
}

interface CreateAlertArg {
  organizationId: string;
  kind: AlertKindENUM;
  severity: AlertSeverityENUM;
  source: AlertSourceENUM;
  title: string;
  body: string;
  impact?: { errorType?: string | null; latestRunId?: string };
  [k: string]: unknown;
}

function build(isTemplateTest = false) {
  const create = jest.fn() as jest.Mock<Promise<null>, [CreateAlertArg]>;
  create.mockResolvedValue(null);
  const alerts = { create };
  const runs = { existsBy: jest.fn().mockResolvedValue(isTemplateTest) };
  const consumer = new RunStatusAlertConsumer(alerts as unknown as AlertService, runs as unknown as Repository<FlowRun>);
  return { consumer, alerts };
}

describe('RunStatusAlertConsumer', () => {
  describe('onRunFailed', () => {
    it('says nothing of a template test, failed or timed out (svc-1024-03)', async () => {
      const { consumer, alerts } = build(true);
      await consumer.onRunFailed(makePayload());
      await consumer.onRunTimedOut(makePayload());
      expect(alerts.create).not.toHaveBeenCalled();
    });

    it('creates a RUN_FAILED alert with FLOW source + flowId sourceId + ERROR severity', async () => {
      const { consumer, alerts } = build();
      await consumer.onRunFailed(makePayload());
      expect(alerts.create).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: ORG_A,
          kind: AlertKindENUM.RUN_FAILED,
          severity: AlertSeverityENUM.ERROR,
          source: AlertSourceENUM.FLOW,
          sourceId: FLOW_ID,
        }),
      );
      const arg = alerts.create.mock.calls[0][0];
      expect(arg.title).toContain('Slack Welcome');
      expect(arg.body).toBe('upstream took >30s');
      expect(arg.impact?.errorType).toBe('TIMEOUT');
      expect(arg.impact?.latestRunId).toBe(RUN_ID);
    });

    it('falls back to flowId when flowName is missing', async () => {
      const { consumer, alerts } = build();
      await consumer.onRunFailed(makePayload({ flowName: null }));
      expect(alerts.create.mock.calls[0][0].title).toContain(FLOW_ID);
    });

    it('skips when payload is missing organizationId', async () => {
      const { consumer, alerts } = build();
      await consumer.onRunFailed({ ...makePayload(), organizationId: '' });
      expect(alerts.create).not.toHaveBeenCalled();
    });
  });

  describe('onRunTimedOut', () => {
    it('creates a RUN_FAILED alert — timed-out runs trip the same alert path as failed', async () => {
      const { consumer, alerts } = build();
      await consumer.onRunTimedOut(makePayload({ errorType: 'TIMED_OUT' }));
      expect(alerts.create).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: ORG_A,
          kind: AlertKindENUM.RUN_FAILED,
          severity: AlertSeverityENUM.ERROR,
          source: AlertSourceENUM.FLOW,
          sourceId: FLOW_ID,
        }),
      );
    });

    it('skips when payload is missing organizationId', async () => {
      const { consumer, alerts } = build();
      await consumer.onRunTimedOut({ ...makePayload(), organizationId: '' });
      expect(alerts.create).not.toHaveBeenCalled();
    });
  });

  describe('onRunCompleted', () => {
    it('creates a RUN_RECOVERED alert with recoversKind=RUN_FAILED + forceNew + debounceMs:0', async () => {
      const { consumer, alerts } = build();
      await consumer.onRunCompleted(makePayload({ errorType: null, errorMessage: null }));
      expect(alerts.create).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: AlertKindENUM.RUN_RECOVERED,
          severity: AlertSeverityENUM.SUCCESS,
          source: AlertSourceENUM.FLOW,
          sourceId: FLOW_ID,
          recoversKind: AlertKindENUM.RUN_FAILED,
          forceNew: true,
          debounceMs: 0,
        }),
      );
    });

    it('relies on AlertService.create to no-op when there is no incident (spec §11 Q4)', async () => {
      const { consumer, alerts } = build();
      // AlertService.create returns null for no-incident; consumer should not throw.
      alerts.create.mockResolvedValueOnce(null);
      await expect(consumer.onRunCompleted(makePayload())).resolves.not.toThrow();
    });

    it('skips when payload is missing flowId', async () => {
      const { consumer, alerts } = build();
      await consumer.onRunCompleted({ ...makePayload(), flowId: '' });
      expect(alerts.create).not.toHaveBeenCalled();
    });
  });

  describe('onTriggerMessageStuck', () => {
    it('raises a WARNING on the flow that no successful run resolves', async () => {
      const { consumer, alerts } = build();
      await consumer.onTriggerMessageStuck({ organizationId: ORG_A, flowId: FLOW_ID, triggerId: 't-1', vendor: 'sqs', count: 2, sampleMessageId: 'm-1', deliveries: 3, reason: 'No run could be created: x.' });
      const arg = alerts.create.mock.calls[0][0];
      expect(arg).toMatchObject({ organizationId: ORG_A, kind: AlertKindENUM.DLQ_DEPTH, severity: AlertSeverityENUM.WARNING, source: AlertSourceENUM.FLOW, sourceId: FLOW_ID });
      expect(arg.body).toContain('No run could be created: x.');
      expect(arg.body).toContain('m-1 was delivered 3 times');
    });
  });
});
