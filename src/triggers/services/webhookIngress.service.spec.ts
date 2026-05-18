import { GoneException, UnauthorizedException } from '@nestjs/common';
import { WebhookDeliveryResultENUM } from '@kineticflux/shared-dto';
import { WebhookIngressService, WebhookIngressArgs } from './webhookIngress.service';

const baseArgs: WebhookIngressArgs = {
  flowId: 'flow-1',
  triggerId: 'trigger-1',
  rawBody: Buffer.from(JSON.stringify({ hello: 'world' })),
  headers: {},
  query: {},
  sourceIp: '1.2.3.4',
  userAgent: 'test-agent',
};

function makeSvc(
  overrides: Partial<{
    triggersRead: unknown;
    triggers: unknown;
    secretRefsRead: unknown;
    flowsRead: unknown;
    vault: unknown;
    enqueue: unknown;
    signatures: unknown;
    delivery: unknown;
    events: unknown;
  }> = {},
) {
  const triggersRead = overrides.triggersRead ?? { findOne: jest.fn() };
  const triggers = overrides.triggers ?? { update: jest.fn() };
  const secretRefsRead = overrides.secretRefsRead ?? { findOne: jest.fn() };
  const flowsRead = overrides.flowsRead ?? { findOne: jest.fn().mockResolvedValue({ flowId: 'flow-1', deletedAt: null }) };
  const vault = overrides.vault ?? { read: jest.fn() };
  const enqueue = overrides.enqueue ?? { enqueue: jest.fn().mockResolvedValue({ flowRunId: 'run-1' }) };
  const signatures = overrides.signatures ?? { verify: jest.fn().mockReturnValue({ ok: true }) };
  const delivery = overrides.delivery ?? { record: jest.fn().mockResolvedValue(undefined) };
  const events = overrides.events ?? { sendMessage: jest.fn().mockResolvedValue(undefined) };

  return {
    svc: new WebhookIngressService(triggersRead as any, triggers as any, secretRefsRead as any, flowsRead as any, vault as any, enqueue as any, signatures as any, delivery as any, events as any),
    triggersRead: triggersRead as { findOne: jest.Mock },
    flowsRead: flowsRead as { findOne: jest.Mock },
    delivery: delivery as { record: jest.Mock },
  };
}

const TRIGGER_ID = 'trigger-1';

function makeHappyTrigger() {
  return {
    triggerId: TRIGGER_ID,
    flowId: 'flow-1',
    organizationId: 'org-1',
    enabled: true,
    vertexId: 'v-1',
    config: {},
    signingSecretRefId: null,
  };
}

const FLOW_ID_HAPPY = 'flow-1';
const TRIGGER_ID_HAPPY = 'trigger-1';
const RUN_ID_HAPPY = 'run-1';
const ORG_ID_HAPPY = 'org-1';

describe('WebhookIngressService — triggerId threading', () => {
  it('passes trigger.triggerId to enqueue', async () => {
    const trigger = makeHappyTrigger();
    const mockEnqueue = jest.fn().mockResolvedValue({
      flowRunId: RUN_ID_HAPPY,
      enqueuedAt: new Date('2026-05-12T18:23:11.482Z'),
      status: 'QUEUED',
    });
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(trigger) },
      triggers: { update: jest.fn() },
      enqueue: { enqueue: mockEnqueue },
    });
    const result = await svc.ingress(baseArgs);
    expect(mockEnqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        triggerId: TRIGGER_ID,
      }),
    );
    expect(result.status).toBe('QUEUED');
    expect(result.enqueuedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    expect(result.links.self).toBe(`/webhooks/${FLOW_ID_HAPPY}/${TRIGGER_ID_HAPPY}/runs/${RUN_ID_HAPPY}`);
    expect(result.links.status).toBe(result.links.self);
  });
});

describe('WebhookIngressService — soft-deleted flow (410)', () => {
  it('throws GoneException when the flow is soft-deleted', async () => {
    const trigger = makeHappyTrigger();
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(trigger) },
      flowsRead: { findOne: jest.fn().mockResolvedValue({ flowId: 'flow-1', deletedAt: new Date('2026-05-18T00:00:00Z') }) },
    });
    await expect(svc.ingress(baseArgs)).rejects.toBeInstanceOf(GoneException);
  });

  it('records FLOW_DELETED result in webhook_deliveries when flow is soft-deleted', async () => {
    const trigger = makeHappyTrigger();
    const delivery = { record: jest.fn().mockResolvedValue(undefined) };
    const events = { sendMessage: jest.fn().mockResolvedValue(undefined) };
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(trigger) },
      flowsRead: { findOne: jest.fn().mockResolvedValue({ flowId: 'flow-1', deletedAt: new Date('2026-05-18T00:00:00Z') }) },
      delivery,
      events,
    });
    await svc.ingress(baseArgs).catch(() => {});
    expect(delivery.record).toHaveBeenCalledWith(expect.objectContaining({ result: WebhookDeliveryResultENUM.FLOW_DELETED }));
  });

  it('records delivery with status 410 when flow is soft-deleted', async () => {
    const trigger = makeHappyTrigger();
    const delivery = { record: jest.fn().mockResolvedValue(undefined) };
    const events = { sendMessage: jest.fn().mockResolvedValue(undefined) };
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(trigger) },
      flowsRead: { findOne: jest.fn().mockResolvedValue({ flowId: 'flow-1', deletedAt: new Date('2026-05-18T00:00:00Z') }) },
      delivery,
      events,
    });
    await svc.ingress(baseArgs).catch(() => {});
    expect(delivery.record).toHaveBeenCalledWith(expect.objectContaining({ status: 410 }));
  });

  it('does not throw GoneException for flow_deleted when flow is active (deletedAt is null)', async () => {
    const trigger = makeHappyTrigger();
    const mockEnqueue = jest.fn().mockResolvedValue({
      flowRunId: RUN_ID_HAPPY,
      enqueuedAt: new Date(),
      status: 'QUEUED',
    });
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(trigger) },
      flowsRead: { findOne: jest.fn().mockResolvedValue({ flowId: 'flow-1', deletedAt: null }) },
      enqueue: { enqueue: mockEnqueue },
      triggers: { update: jest.fn() },
    });
    const result = await svc.ingress(baseArgs);
    expect(result.status).toBe('QUEUED');
  });
});

describe('WebhookIngressService — webhook ingress error response uniformity (I4)', () => {
  it('throws UnauthorizedException (not NotFoundException) when trigger not found', async () => {
    const { svc, triggersRead } = makeSvc();
    triggersRead.findOne.mockResolvedValueOnce(null);
    await expect(svc.ingress(baseArgs)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('returns status 401 on the thrown exception when trigger not found', async () => {
    const { svc, triggersRead } = makeSvc();
    triggersRead.findOne.mockResolvedValueOnce(null);
    const err = await svc.ingress(baseArgs).catch((e: unknown) => e);
    expect((err as UnauthorizedException).getStatus()).toBe(401);
  });

  it('still records NOT_FOUND result in webhook_deliveries despite the 401 HTTP response', async () => {
    const { svc, triggersRead, delivery } = makeSvc();
    triggersRead.findOne.mockResolvedValueOnce(null);
    await svc.ingress(baseArgs).catch(() => {});
    expect(delivery.record).toHaveBeenCalledWith(expect.objectContaining({ result: WebhookDeliveryResultENUM.NOT_FOUND }));
  });

  it('still records NOT_FOUND with delivery-log status 404 for operator clarity', async () => {
    const { svc, triggersRead, delivery } = makeSvc();
    triggersRead.findOne.mockResolvedValueOnce(null);
    await svc.ingress(baseArgs).catch(() => {});
    expect(delivery.record).toHaveBeenCalledWith(expect.objectContaining({ status: 404 }));
  });
});
