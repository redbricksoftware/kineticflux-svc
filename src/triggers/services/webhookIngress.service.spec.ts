import { UnauthorizedException } from '@nestjs/common';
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
  const vault = overrides.vault ?? { read: jest.fn() };
  const enqueue = overrides.enqueue ?? { enqueue: jest.fn().mockResolvedValue({ flowRunId: 'run-1' }) };
  const signatures = overrides.signatures ?? { verify: jest.fn().mockReturnValue({ ok: true }) };
  const delivery = overrides.delivery ?? { record: jest.fn().mockResolvedValue(undefined) };
  const events = overrides.events ?? { sendMessage: jest.fn().mockResolvedValue(undefined) };

  return {
    svc: new WebhookIngressService(triggersRead as any, triggers as any, secretRefsRead as any, vault as any, enqueue as any, signatures as any, delivery as any, events as any),
    triggersRead: triggersRead as { findOne: jest.Mock },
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

describe('WebhookIngressService — triggerId threading', () => {
  it('passes trigger.triggerId to enqueue', async () => {
    const trigger = makeHappyTrigger();
    const mockEnqueue = jest.fn().mockResolvedValue({ flowRunId: 'run-1' });
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(trigger) },
      triggers: { update: jest.fn() },
      enqueue: { enqueue: mockEnqueue },
    });
    await svc.ingress(baseArgs);
    expect(mockEnqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        triggerId: TRIGGER_ID,
      }),
    );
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
