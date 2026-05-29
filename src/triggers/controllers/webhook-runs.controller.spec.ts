import type { Response } from 'express';
import { RunStatusENUM } from '@kineticflux/shared-dto';
import { WebhookRunsController } from './webhook-runs.controller.js';
import type { WebhookRunsService } from '../services/webhook-runs.service.js';

const FLOW_ID = '019e1711-ef2a-7935-9374-bb1d0389b913';
const TRIGGER_ID = '019e1c26-0259-7f5e-95ea-a9e0f60960bc';
const RUN_ID = '019e1c2e-5df4-7677-9bac-bed2516120a5';
const ORG_ID = '1c7ca961-89cc-4407-9945-a53d5cce15f4';

function makeRes(): Response & { setHeader: jest.Mock } {
  return { setHeader: jest.fn() } as unknown as Response & { setHeader: jest.Mock };
}

function makeReq(): any {
  return { organizationId: ORG_ID };
}

function makeSvc(status: RunStatusENUM): jest.Mocked<WebhookRunsService> {
  return {
    getRunStatus: jest.fn().mockResolvedValue({
      flowRunId: RUN_ID,
      flowId: FLOW_ID,
      triggerId: TRIGGER_ID,
      status,
      enqueuedAt: '2026-05-12T18:23:11.482Z',
      startedAt: status === RunStatusENUM.QUEUED ? null : '2026-05-12T18:23:12.901Z',
      finishedAt: null,
      durationMs: null,
      result: null,
      error: null,
      links: { self: `/webhooks/${FLOW_ID}/${TRIGGER_ID}/runs/${RUN_ID}` },
    }),
  };
}

describe('WebhookRunsController', () => {
  it('always sets Cache-Control: no-store', async () => {
    const svc = makeSvc(RunStatusENUM.RUNNING);
    const ctrl = new WebhookRunsController(svc);
    const res = makeRes();
    await ctrl.getRunStatus(FLOW_ID, TRIGGER_ID, RUN_ID, makeReq(), res);
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
  });

  it('sets Retry-After: 2 when status is QUEUED', async () => {
    const ctrl = new WebhookRunsController(makeSvc(RunStatusENUM.QUEUED));
    const res = makeRes();
    await ctrl.getRunStatus(FLOW_ID, TRIGGER_ID, RUN_ID, makeReq(), res);
    expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '2');
  });

  it('sets Retry-After: 2 when status is RUNNING', async () => {
    const ctrl = new WebhookRunsController(makeSvc(RunStatusENUM.RUNNING));
    const res = makeRes();
    await ctrl.getRunStatus(FLOW_ID, TRIGGER_ID, RUN_ID, makeReq(), res);
    expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '2');
  });

  it('omits Retry-After when status is terminal', async () => {
    for (const terminal of [RunStatusENUM.SUCCEEDED, RunStatusENUM.FAILED, RunStatusENUM.TIMED_OUT, RunStatusENUM.CANCELLED]) {
      const ctrl = new WebhookRunsController(makeSvc(terminal));
      const res = makeRes();
      await ctrl.getRunStatus(FLOW_ID, TRIGGER_ID, RUN_ID, makeReq(), res);
      const retryAfter = res.setHeader.mock.calls.find((c) => c[0] === 'Retry-After');
      expect(retryAfter).toBeUndefined();
    }
  });

  it('delegates to the service with organizationId from req', async () => {
    const svc = makeSvc(RunStatusENUM.RUNNING);
    const ctrl = new WebhookRunsController(svc);
    await ctrl.getRunStatus(FLOW_ID, TRIGGER_ID, RUN_ID, makeReq(), makeRes());
    expect(svc.getRunStatus).toHaveBeenCalledWith({
      flowRunId: RUN_ID,
      organizationId: ORG_ID,
      flowId: FLOW_ID,
      triggerId: TRIGGER_ID,
    });
  });
});
