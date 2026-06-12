import type { Request, Response } from 'express';
import { NotFoundException } from '@nestjs/common';
import { RunStatusENUM } from '@kineticflux/shared-dto';
import { WebhookRunsController } from './webhook-runs.controller.js';
import type { WebhookRunsService } from '../services/webhook-runs.service.js';

const FLOW_ID = '019e1711-ef2a-7935-9374-bb1d0389b913';
const TRIGGER_ID = '019e1c26-0259-7f5e-95ea-a9e0f60960bc';
const RUN_ID = '019e1c2e-5df4-7677-9bac-bed2516120a5';
const ORG_ID = '1c7ca961-89cc-4407-9945-a53d5cce15f4';

// Mirrors the controller-local AuthedPollRequest (Request + organizationId).
type AuthedPollRequest = Request & { organizationId?: string };

interface WebhookRunsServiceMock {
  getRunStatus: jest.Mock;
}

type SetHeaderMock = jest.Mock<Response, [string, string | number | readonly string[]]>;

function makeRes(): Response & { setHeader: SetHeaderMock } {
  return { setHeader: jest.fn<Response, [string, string | number | readonly string[]]>() } as unknown as Response & { setHeader: SetHeaderMock };
}

function makeReq(): AuthedPollRequest {
  return { organizationId: ORG_ID } as unknown as AuthedPollRequest;
}

function makeSvc(status: RunStatusENUM): WebhookRunsServiceMock {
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

function makeCtrl(svc: WebhookRunsServiceMock): WebhookRunsController {
  return new WebhookRunsController(svc as unknown as WebhookRunsService);
}

describe('WebhookRunsController', () => {
  it('always sets Cache-Control: no-store', async () => {
    const svc = makeSvc(RunStatusENUM.RUNNING);
    const ctrl = makeCtrl(svc);
    const res = makeRes();
    await ctrl.getRunStatus(FLOW_ID, TRIGGER_ID, RUN_ID, makeReq(), res);
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
  });

  it('sets Retry-After: 2 when status is QUEUED', async () => {
    const ctrl = makeCtrl(makeSvc(RunStatusENUM.QUEUED));
    const res = makeRes();
    await ctrl.getRunStatus(FLOW_ID, TRIGGER_ID, RUN_ID, makeReq(), res);
    expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '2');
  });

  it('sets Retry-After: 2 when status is RUNNING', async () => {
    const ctrl = makeCtrl(makeSvc(RunStatusENUM.RUNNING));
    const res = makeRes();
    await ctrl.getRunStatus(FLOW_ID, TRIGGER_ID, RUN_ID, makeReq(), res);
    expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '2');
  });

  it('omits Retry-After when status is terminal', async () => {
    for (const terminal of [RunStatusENUM.SUCCEEDED, RunStatusENUM.FAILED, RunStatusENUM.TIMED_OUT, RunStatusENUM.CANCELLED]) {
      const ctrl = makeCtrl(makeSvc(terminal));
      const res = makeRes();
      await ctrl.getRunStatus(FLOW_ID, TRIGGER_ID, RUN_ID, makeReq(), res);
      const retryAfter = res.setHeader.mock.calls.find((c) => c[0] === 'Retry-After');
      expect(retryAfter).toBeUndefined();
    }
  });

  it('delegates to the service with organizationId from req', async () => {
    const svc = makeSvc(RunStatusENUM.RUNNING);
    const ctrl = makeCtrl(svc);
    await ctrl.getRunStatus(FLOW_ID, TRIGGER_ID, RUN_ID, makeReq(), makeRes());
    expect(svc.getRunStatus).toHaveBeenCalledWith({
      flowRunId: RUN_ID,
      organizationId: ORG_ID,
      flowId: FLOW_ID,
      triggerId: TRIGGER_ID,
    });
  });

  // svc-35-F6: the controller must propagate NotFoundException from the service —
  // a try/catch that swallows it would silently turn a 404 into a 200.
  it('propagates NotFoundException from the service (uniform-404 contract)', async () => {
    const svc: WebhookRunsServiceMock = {
      getRunStatus: jest.fn().mockRejectedValue(new NotFoundException('not found')),
    };
    const ctrl = makeCtrl(svc);
    await expect(ctrl.getRunStatus(FLOW_ID, TRIGGER_ID, RUN_ID, makeReq(), makeRes())).rejects.toBeInstanceOf(NotFoundException);
  });

  // svc-35-F6: Cache-Control must NOT be mutated when the service throws.
  it('does not set any headers when the service throws', async () => {
    const svc: WebhookRunsServiceMock = {
      getRunStatus: jest.fn().mockRejectedValue(new NotFoundException()),
    };
    const ctrl = makeCtrl(svc);
    const res = makeRes();
    await ctrl.getRunStatus(FLOW_ID, TRIGGER_ID, RUN_ID, makeReq(), res).catch(() => undefined);
    expect(res.setHeader).not.toHaveBeenCalled();
  });
});
