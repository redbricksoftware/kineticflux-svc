import { UnauthorizedException } from '@nestjs/common';
import { Flow, FlowVersion, SecretRef, Trigger, WebhookDelivery, WebhookDeliveryResultENUM, SignatureStrategyENUM } from '@kineticflux/shared-dto';
import type { Repository } from 'typeorm';
import { WebhookIngressService, WebhookIngressArgs } from './webhookIngress.service.js';
import type { VaultClient } from '../../secretRefs/services/vault.client.js';
import type { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import type { RunsEnqueueService } from '../../runs/services/runsEnqueue.service.js';
import type { TriggerSignatureService } from './triggerSignature.service.js';
import type { WebhookDeliveryService } from './webhookDelivery.service.js';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';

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
    flowVersionsRead: unknown;
    vault: unknown;
    secretRefService: unknown;
    enqueue: unknown;
    signatures: unknown;
    delivery: unknown;
    events: unknown;
    webhookDeliveriesRead: unknown;
  }> = {},
) {
  const triggersRead = overrides.triggersRead ?? { findOne: jest.fn() };
  const triggers = overrides.triggers ?? { update: jest.fn() };
  const secretRefsRead = overrides.secretRefsRead ?? { findOne: jest.fn() };
  // Default happy-path flow row: not soft-deleted, has a published version.
  const flowsRead = overrides.flowsRead ?? {
    findOne: jest.fn().mockResolvedValue({ flowId: 'flow-1', standardFields: { deletedDate: null }, publishedVersionId: 'fv-1' }),
  };
  // Default happy-path published version contains the trigger's vertex.
  const flowVersionsRead = overrides.flowVersionsRead ?? {
    findOne: jest.fn().mockResolvedValue({ flowVersionId: 'fv-1', data: { nodes: [{ id: 'v-1' }] } }),
  };
  const vault = overrides.vault ?? { read: jest.fn() };
  const secretRefService = overrides.secretRefService ?? { resolve: jest.fn() };
  const enqueue = overrides.enqueue ?? { enqueue: jest.fn().mockResolvedValue({ flowRunId: 'run-1' }) };
  const signatures = overrides.signatures ?? { verify: jest.fn().mockReturnValue({ ok: true }) };
  const delivery = overrides.delivery ?? { record: jest.fn().mockResolvedValue(undefined) };
  const events = overrides.events ?? { sendMessage: jest.fn().mockResolvedValue(undefined) };
  // Default: no prior delivery found (dedup returns null)
  const webhookDeliveriesRead = overrides.webhookDeliveriesRead ?? { findOne: jest.fn().mockResolvedValue(null) };

  return {
    svc: new WebhookIngressService(
      triggersRead as unknown as Repository<Trigger>,
      triggers as unknown as Repository<Trigger>,
      secretRefsRead as unknown as Repository<SecretRef>,
      flowsRead as unknown as Repository<Flow>,
      flowVersionsRead as unknown as Repository<FlowVersion>,
      vault as unknown as VaultClient,
      secretRefService as unknown as SecretRefService,
      enqueue as unknown as RunsEnqueueService,
      signatures as unknown as TriggerSignatureService,
      delivery as unknown as WebhookDeliveryService,
      events as unknown as KFEventEmitterV2,
      webhookDeliveriesRead as unknown as Repository<WebhookDelivery>,
    ),
    triggersRead: triggersRead as { findOne: jest.Mock },
    flowsRead: flowsRead as { findOne: jest.Mock },
    flowVersionsRead: flowVersionsRead as { findOne: jest.Mock },
    delivery: delivery as { record: jest.Mock },
    webhookDeliveriesRead: webhookDeliveriesRead as { findOne: jest.Mock },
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
    // A succeed-path webhook with no signature requirement. The non-NONE
    // default strategy hard-fails without a resolvable secret (H7, 3118d78);
    // the secret-required behavior is covered by the dedicated H7 describe
    // block below, so the happy trigger opts out explicitly.
    config: { signatureStrategy: SignatureStrategyENUM.NONE },
    signingSecretRefId: null,
  };
}

const FLOW_ID_HAPPY = 'flow-1';
const TRIGGER_ID_HAPPY = 'trigger-1';
const RUN_ID_HAPPY = 'run-1';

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

describe('WebhookIngressService — soft-deleted flow (uniform 401, delivery log records 410)', () => {
  it('throws UnauthorizedException (not GoneException) when the flow is soft-deleted (W10 uniform 401)', async () => {
    const trigger = makeHappyTrigger();
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(trigger) },
      flowsRead: { findOne: jest.fn().mockResolvedValue({ flowId: 'flow-1', standardFields: { deletedDate: new Date('2026-05-18T00:00:00Z') } }) },
    });
    // W10: must be 401 (uniform) not 410 — callers must not distinguish deleted
    // flows from bad signatures or non-existent triggers.
    await expect(svc.ingress(baseArgs)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('records FLOW_DELETED result in webhook_deliveries when flow is soft-deleted', async () => {
    const trigger = makeHappyTrigger();
    const delivery = { record: jest.fn().mockResolvedValue(undefined) };
    const events = { sendMessage: jest.fn().mockResolvedValue(undefined) };
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(trigger) },
      flowsRead: { findOne: jest.fn().mockResolvedValue({ flowId: 'flow-1', standardFields: { deletedDate: new Date('2026-05-18T00:00:00Z') } }) },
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
      flowsRead: { findOne: jest.fn().mockResolvedValue({ flowId: 'flow-1', standardFields: { deletedDate: new Date('2026-05-18T00:00:00Z') } }) },
      delivery,
      events,
    });
    await svc.ingress(baseArgs).catch(() => {});
    expect(delivery.record).toHaveBeenCalledWith(expect.objectContaining({ status: 410 }));
  });

  it('does not throw when flow is active (deletedAt is null)', async () => {
    const trigger = makeHappyTrigger();
    const mockEnqueue = jest.fn().mockResolvedValue({
      flowRunId: RUN_ID_HAPPY,
      enqueuedAt: new Date(),
      status: 'QUEUED',
    });
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(trigger) },
      flowsRead: { findOne: jest.fn().mockResolvedValue({ flowId: 'flow-1', standardFields: { deletedDate: null }, publishedVersionId: 'fv-1' }) },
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

describe('WebhookIngressService — publish gate (bug #19)', () => {
  it('rejects with 401 when the flow has no publishedVersionId (never published)', async () => {
    const trigger = makeHappyTrigger();
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(trigger) },
      flowsRead: { findOne: jest.fn().mockResolvedValue({ flowId: 'flow-1', standardFields: { deletedDate: null }, publishedVersionId: null }) },
    });
    const err = await svc.ingress(baseArgs).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnauthorizedException);
    expect((err as UnauthorizedException).getStatus()).toBe(401);
  });

  it('records TRIGGER_UNPUBLISHED in webhook_deliveries when flow has no publishedVersionId', async () => {
    const trigger = makeHappyTrigger();
    const delivery = { record: jest.fn().mockResolvedValue(undefined) };
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(trigger) },
      flowsRead: { findOne: jest.fn().mockResolvedValue({ flowId: 'flow-1', standardFields: { deletedDate: null }, publishedVersionId: null }) },
      delivery,
    });
    await svc.ingress(baseArgs).catch(() => {});
    expect(delivery.record).toHaveBeenCalledWith(
      expect.objectContaining({
        result: WebhookDeliveryResultENUM.TRIGGER_UNPUBLISHED,
        status: 404,
      }),
    );
  });

  it('does NOT call enqueue or run signature verification when the gate trips', async () => {
    const trigger = makeHappyTrigger();
    const verifyMock = jest.fn().mockReturnValue({ ok: true });
    const enqueueMock = jest.fn().mockResolvedValue({ flowRunId: 'run-1', enqueuedAt: new Date(), status: 'QUEUED' });
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(trigger) },
      flowsRead: { findOne: jest.fn().mockResolvedValue({ flowId: 'flow-1', standardFields: { deletedDate: null }, publishedVersionId: null }) },
      signatures: { verify: verifyMock },
      enqueue: { enqueue: enqueueMock },
    });
    await svc.ingress(baseArgs).catch(() => {});
    expect(verifyMock).not.toHaveBeenCalled();
    expect(enqueueMock).not.toHaveBeenCalled();
  });

  it('rejects with 401 when the trigger vertex is not in the published version graph', async () => {
    const trigger = makeHappyTrigger(); // vertexId: 'v-1'
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(trigger) },
      flowsRead: { findOne: jest.fn().mockResolvedValue({ flowId: 'flow-1', standardFields: { deletedDate: null }, publishedVersionId: 'fv-1' }) },
      // Published version contains a different vertex — the trigger is a draft-only addition.
      flowVersionsRead: { findOne: jest.fn().mockResolvedValue({ flowVersionId: 'fv-1', data: { nodes: [{ id: 'v-other' }] } }) },
    });
    const err = await svc.ingress(baseArgs).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnauthorizedException);
  });

  it('records TRIGGER_UNPUBLISHED when the trigger vertex is missing from the published graph', async () => {
    const trigger = makeHappyTrigger();
    const delivery = { record: jest.fn().mockResolvedValue(undefined) };
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(trigger) },
      flowsRead: { findOne: jest.fn().mockResolvedValue({ flowId: 'flow-1', standardFields: { deletedDate: null }, publishedVersionId: 'fv-1' }) },
      flowVersionsRead: { findOne: jest.fn().mockResolvedValue({ flowVersionId: 'fv-1', data: { nodes: [] } }) },
      delivery,
    });
    await svc.ingress(baseArgs).catch(() => {});
    expect(delivery.record).toHaveBeenCalledWith(expect.objectContaining({ result: WebhookDeliveryResultENUM.TRIGGER_UNPUBLISHED }));
  });

  it('accepts when the trigger vertex IS present in the published graph', async () => {
    const trigger = makeHappyTrigger(); // vertexId: 'v-1'
    const enqueueMock = jest.fn().mockResolvedValue({ flowRunId: 'run-1', enqueuedAt: new Date(), status: 'QUEUED' });
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(trigger) },
      // Defaults already place 'v-1' in the published graph.
      enqueue: { enqueue: enqueueMock },
    });
    const result = await svc.ingress(baseArgs);
    expect(result.status).toBe('QUEUED');
    expect(enqueueMock).toHaveBeenCalledTimes(1);
  });

  it('rejects when publishedVersionId is set but the FlowVersion row is missing (defense in depth)', async () => {
    const trigger = makeHappyTrigger();
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(trigger) },
      flowsRead: { findOne: jest.fn().mockResolvedValue({ flowId: 'flow-1', standardFields: { deletedDate: null }, publishedVersionId: 'fv-1' }) },
      // Dangling pointer: FK should prevent this, but verify the gate still
      // rejects rather than crashing if the row is missing.
      flowVersionsRead: { findOne: jest.fn().mockResolvedValue(null) },
    });
    const err = await svc.ingress(baseArgs).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnauthorizedException);
  });
});

describe('WebhookIngressService — non-NONE strategy requires a secret (H7)', () => {
  function nonNoneTrigger(signingSecretRefId: string | null) {
    return {
      triggerId: TRIGGER_ID,
      flowId: 'flow-1',
      organizationId: 'org-1',
      enabled: true,
      vertexId: 'v-1',
      config: { signatureStrategy: SignatureStrategyENUM.HMAC_SHA256 },
      signingSecretRefId,
    };
  }

  it('rejects with 401 when a non-NONE strategy has no signingSecretRefId (never verifies against empty secret)', async () => {
    const verifyMock = jest.fn().mockReturnValue({ ok: true });
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(nonNoneTrigger(null)) },
      signatures: { verify: verifyMock },
    });
    const err = await svc.ingress(baseArgs).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnauthorizedException);
    expect((err as UnauthorizedException).getStatus()).toBe(401);
    // Critical: verification must NOT run with an empty secret.
    expect(verifyMock).not.toHaveBeenCalled();
  });

  it('records an ERROR delivery (not SIGNATURE_INVALID) when the secret is unresolvable', async () => {
    const delivery = { record: jest.fn().mockResolvedValue(undefined) };
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(nonNoneTrigger(null)) },
      delivery,
    });
    await svc.ingress(baseArgs).catch(() => {});
    expect(delivery.record).toHaveBeenCalledWith(expect.objectContaining({ result: WebhookDeliveryResultENUM.ERROR, status: 401 }));
  });

  it('rejects when the signingSecretRef row is missing (soft-deleted / dangling)', async () => {
    const verifyMock = jest.fn().mockReturnValue({ ok: true });
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(nonNoneTrigger('sr-gone')) },
      secretRefsRead: { findOne: jest.fn().mockResolvedValue(null) },
      signatures: { verify: verifyMock },
    });
    const err = await svc.ingress(baseArgs).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnauthorizedException);
    expect(verifyMock).not.toHaveBeenCalled();
  });

  it('rejects when the resolved secret is an empty string', async () => {
    const verifyMock = jest.fn().mockReturnValue({ ok: true });
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(nonNoneTrigger('sr-empty')) },
      secretRefsRead: { findOne: jest.fn().mockResolvedValue({ secretRefId: 'sr-empty', vaultPath: 'kf/data/x' }) },
      secretRefService: { resolve: jest.fn().mockResolvedValue('') },
      signatures: { verify: verifyMock },
    });
    const err = await svc.ingress(baseArgs).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnauthorizedException);
    expect(verifyMock).not.toHaveBeenCalled();
  });

  it('proceeds to verification when a non-NONE strategy has a usable secret', async () => {
    const verifyMock = jest.fn().mockReturnValue({ ok: true });
    const enqueueMock = jest.fn().mockResolvedValue({ flowRunId: 'run-1', enqueuedAt: new Date(), status: 'QUEUED' });
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(nonNoneTrigger('sr-ok')) },
      secretRefsRead: { findOne: jest.fn().mockResolvedValue({ secretRefId: 'sr-ok', vaultPath: 'kf/data/x' }) },
      secretRefService: { resolve: jest.fn().mockResolvedValue('real-secret') },
      signatures: { verify: verifyMock },
      enqueue: { enqueue: enqueueMock },
    });
    const result = await svc.ingress(baseArgs);
    expect(verifyMock).toHaveBeenCalledWith(SignatureStrategyENUM.HMAC_SHA256, expect.objectContaining({ secret: 'real-secret' }));
    expect(result.status).toBe('QUEUED');
  });
});

describe('WebhookIngressService — body-hash idempotency window (HIGH-3)', () => {
  // Use NONE strategy so tests aren't blocked by the signature-secret gate.
  // HMAC/API_KEY paths are covered by the existing strategy suites above.
  const TRIGGER_ROW = {
    triggerId: 'trigger-1',
    flowId: 'flow-1',
    organizationId: 'org-1',
    enabled: true,
    vertexId: 'v-1',
    config: { signatureStrategy: SignatureStrategyENUM.NONE },
    signingSecretRefId: null,
  };

  const PRIOR_DELIVERY: Partial<WebhookDelivery> = {
    webhookDeliveryId: 'wd-prior-1',
    flowRunId: 'run-prior-1',
    result: WebhookDeliveryResultENUM.ACCEPTED,
    receivedAt: new Date(Date.now() - 60_000), // 1 minute ago — within window
    status: 202,
  };

  it('same bodyHash within window — does NOT call enqueue a second time', async () => {
    const enqueueMock = jest.fn().mockResolvedValue({ flowRunId: 'run-1', enqueuedAt: new Date(), status: 'QUEUED' });
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(TRIGGER_ROW) },
      enqueue: { enqueue: enqueueMock },
      // Prior delivery with the same bodyHash found within window
      webhookDeliveriesRead: { findOne: jest.fn().mockResolvedValue(PRIOR_DELIVERY) },
    });

    const result = await svc.ingress(baseArgs);

    // Enqueue must NOT be called — we short-circuit on the prior delivery
    expect(enqueueMock).not.toHaveBeenCalled();
    // The prior flowRunId should be returned
    expect(result.flowRunId).toBe('run-prior-1');
  });

  it('same bodyHash within window — returns the prior run id and QUEUED status', async () => {
    const enqueueMock = jest.fn();
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(TRIGGER_ROW) },
      enqueue: { enqueue: enqueueMock },
      webhookDeliveriesRead: { findOne: jest.fn().mockResolvedValue(PRIOR_DELIVERY) },
    });

    const result = await svc.ingress(baseArgs);

    expect(result.flowRunId).toBe('run-prior-1');
    expect(enqueueMock).not.toHaveBeenCalled();
  });

  it('different bodyHash — enqueue IS called (not a duplicate)', async () => {
    const enqueueMock = jest.fn().mockResolvedValue({ flowRunId: 'run-new', enqueuedAt: new Date(), status: 'QUEUED' });
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(TRIGGER_ROW) },
      enqueue: { enqueue: enqueueMock },
      // No prior delivery for this hash
      webhookDeliveriesRead: { findOne: jest.fn().mockResolvedValue(null) },
    });

    const result = await svc.ingress(baseArgs);

    expect(enqueueMock).toHaveBeenCalledTimes(1);
    expect(result.flowRunId).toBe('run-new');
  });

  it('same bodyHash but outside the window — enqueue IS called (not suppressed)', async () => {
    const enqueueMock = jest.fn().mockResolvedValue({ flowRunId: 'run-new', enqueuedAt: new Date(), status: 'QUEUED' });
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(TRIGGER_ROW) },
      enqueue: { enqueue: enqueueMock },
      // No recent delivery found — simulates query returning null when date
      // filter excludes the old delivery
      webhookDeliveriesRead: { findOne: jest.fn().mockResolvedValue(null) },
    });

    const result = await svc.ingress(baseArgs);

    expect(enqueueMock).toHaveBeenCalledTimes(1);
    expect(result.flowRunId).toBe('run-new');
  });

  it('dedup query is scoped to triggerId so cross-trigger hash collisions do not suppress', async () => {
    const enqueueMock = jest.fn().mockResolvedValue({ flowRunId: 'run-new', enqueuedAt: new Date(), status: 'QUEUED' });
    const dedupRead = { findOne: jest.fn().mockResolvedValue(null) };
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(TRIGGER_ROW) },
      enqueue: { enqueue: enqueueMock },
      webhookDeliveriesRead: dedupRead,
    });

    await svc.ingress(baseArgs);

    // The where clause must include triggerId so a hash match on a different
    // trigger can't suppress this trigger's run. expect.objectContaining is
    // typed `any`, so capture the call arg and narrow it instead of nesting
    // matchers (avoids no-unsafe-assignment).
    const [findOneArg] = dedupRead.findOne.mock.calls[0] as [{ where?: { triggerId?: unknown } }];
    expect(findOneArg.where?.triggerId).toBe(TRIGGER_ROW.triggerId);
  });
});

describe('WebhookIngressService — disabled trigger enumeration prevention (W10)', () => {
  // W10: the !trigger.enabled check must fire AFTER signature verification so
  // an unauthenticated probe cannot distinguish a disabled trigger (410) from
  // a missing one (401).  After the fix, disabled triggers return uniform 401.

  function disabledTrigger() {
    return {
      triggerId: 'trigger-1',
      flowId: 'flow-1',
      organizationId: 'org-1',
      enabled: false, // disabled
      vertexId: 'v-1',
      config: { signatureStrategy: SignatureStrategyENUM.NONE },
      signingSecretRefId: null,
    };
  }

  it('returns 401 (not 410) for a disabled trigger — prevents enabled/disabled enumeration', async () => {
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(disabledTrigger()) },
      triggers: { update: jest.fn() },
    });
    const err = await svc.ingress(baseArgs).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnauthorizedException);
    expect((err as UnauthorizedException).getStatus()).toBe(401);
  });

  it('records TRIGGER_DISABLED result in the delivery log even though HTTP response is 401', async () => {
    const delivery = { record: jest.fn().mockResolvedValue(undefined) };
    const events = { sendMessage: jest.fn().mockResolvedValue(undefined) };
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(disabledTrigger()) },
      delivery,
      events,
    });
    await svc.ingress(baseArgs).catch(() => {});
    expect(delivery.record).toHaveBeenCalledWith(expect.objectContaining({ result: WebhookDeliveryResultENUM.TRIGGER_DISABLED }));
  });

  it('calls signatures.verify before checking !trigger.enabled — verifies auth before leaking state', async () => {
    const verifyMock = jest.fn().mockReturnValue({ ok: false, reason: 'SIGNATURE_INVALID' });
    // Trigger with non-NONE strategy + valid signing secret but disabled.
    const trigger = {
      triggerId: 'trigger-1',
      flowId: 'flow-1',
      organizationId: 'org-1',
      enabled: false,
      vertexId: 'v-1',
      config: { signatureStrategy: SignatureStrategyENUM.HMAC_SHA256, signatureHeader: 'X-Kf-Signature', timestampHeader: null },
      signingSecretRefId: 'sr-ok',
    };
    const delivery = { record: jest.fn().mockResolvedValue(undefined) };
    const events = { sendMessage: jest.fn().mockResolvedValue(undefined) };
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(trigger) },
      secretRefsRead: { findOne: jest.fn().mockResolvedValue({ secretRefId: 'sr-ok', vaultPath: 'kf/data/x', organizationId: 'org-1' }) },
      secretRefService: { resolve: jest.fn().mockResolvedValue('real-secret') },
      signatures: { verify: verifyMock },
      delivery,
      events,
    });
    // The signature check fires first and fails — so the 401 is from
    // SIGNATURE_INVALID, not from TRIGGER_DISABLED.
    const err = await svc.ingress(baseArgs).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnauthorizedException);
    // verify was called — the signature gate ran before the disabled check.
    expect(verifyMock).toHaveBeenCalled();
    // The delivery record should be SIGNATURE_INVALID (the gate that fired),
    // not TRIGGER_DISABLED (which never ran because sig check failed first).
    expect(delivery.record).toHaveBeenCalledWith(expect.objectContaining({ result: WebhookDeliveryResultENUM.SIGNATURE_INVALID }));
    expect(delivery.record).not.toHaveBeenCalledWith(expect.objectContaining({ result: WebhookDeliveryResultENUM.TRIGGER_DISABLED }));
  });
});

describe('WebhookIngressService — non-object body rejection (W16)', () => {
  const NONE_TRIGGER = {
    triggerId: 'trigger-1',
    flowId: 'flow-1',
    organizationId: 'org-1',
    enabled: true,
    vertexId: 'v-1',
    config: { signatureStrategy: SignatureStrategyENUM.NONE },
    signingSecretRefId: null,
  };

  it('rejects a JSON array body with 400', async () => {
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(NONE_TRIGGER) },
    });
    const args = { ...baseArgs, rawBody: Buffer.from(JSON.stringify([1, 2, 3])) };
    const err = await svc.ingress(args).catch((e: unknown) => e);
    // Re-import BadRequestException for the check.
    const { BadRequestException: Bre } = await import('@nestjs/common');
    expect(err).toBeInstanceOf(Bre);
  });

  it('records BAD_REQUEST in the delivery log for an array body', async () => {
    const delivery = { record: jest.fn().mockResolvedValue(undefined) };
    const events = { sendMessage: jest.fn().mockResolvedValue(undefined) };
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(NONE_TRIGGER) },
      delivery,
      events,
    });
    const args = { ...baseArgs, rawBody: Buffer.from(JSON.stringify([1, 2, 3])) };
    await svc.ingress(args).catch(() => {});
    expect(delivery.record).toHaveBeenCalledWith(expect.objectContaining({ result: WebhookDeliveryResultENUM.BAD_REQUEST }));
  });

  it('rejects a JSON number (primitive) body with 400', async () => {
    const delivery = { record: jest.fn().mockResolvedValue(undefined) };
    const events = { sendMessage: jest.fn().mockResolvedValue(undefined) };
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(NONE_TRIGGER) },
      delivery,
      events,
    });
    const args = { ...baseArgs, rawBody: Buffer.from('42') };
    await svc.ingress(args).catch(() => {});
    expect(delivery.record).toHaveBeenCalledWith(expect.objectContaining({ result: WebhookDeliveryResultENUM.BAD_REQUEST }));
  });

  it('accepts a valid JSON object body', async () => {
    const enqueueMock = jest.fn().mockResolvedValue({ flowRunId: 'run-1', enqueuedAt: new Date(), status: 'QUEUED' });
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(NONE_TRIGGER) },
      enqueue: { enqueue: enqueueMock },
    });
    const args = { ...baseArgs, rawBody: Buffer.from(JSON.stringify({ key: 'value' })) };
    const result = await svc.ingress(args);
    expect(result.status).toBe('QUEUED');
    expect(enqueueMock).toHaveBeenCalledTimes(1);
  });
});

/**
 * runner-43-F1: Auth-bearing headers must NOT be forwarded into the enqueue
 * seed. The trigger's own API key (x-api-key in API_KEY auth mode) and
 * authorization credentials are persisted in flow_runs.inputs and re-emitted
 * to every downstream vertex when the full incoming header map is forwarded.
 *
 * These tests verify that the strip happens BEFORE the seed is built, so
 * neither flow_runs.inputs nor the trigger's `headers` output ever contains
 * the secret. Safe, non-auth headers (content-type, user-agent, x-request-id,
 * x-custom-app-header) must still be forwarded.
 */
describe('WebhookIngressService — auth header strip (runner-43-F1)', () => {
  const NONE_TRIGGER = {
    triggerId: 'trigger-1',
    flowId: 'flow-1',
    organizationId: 'org-1',
    enabled: true,
    vertexId: 'v-1',
    config: { signatureStrategy: SignatureStrategyENUM.NONE },
    signingSecretRefId: null,
  };

  it('strips x-api-key from the enqueue seed headers (API_KEY auth mode sends secret in this header)', async () => {
    const enqueueMock = jest.fn().mockResolvedValue({ flowRunId: 'run-1', enqueuedAt: new Date(), status: 'QUEUED' });
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(NONE_TRIGGER) },
      enqueue: { enqueue: enqueueMock },
    });
    const args = {
      ...baseArgs,
      headers: { 'x-api-key': 'SUPERSECRET', 'content-type': 'application/json' },
    };
    await svc.ingress(args);

    const [seedArg] = enqueueMock.mock.calls[0] as [{ inputs: Record<string, { headers?: Record<string, string> }> }];
    const forwardedHeaders = seedArg.inputs['v-1']?.headers ?? {};
    expect(forwardedHeaders).not.toHaveProperty('x-api-key');
  });

  it('strips authorization from the enqueue seed headers', async () => {
    const enqueueMock = jest.fn().mockResolvedValue({ flowRunId: 'run-1', enqueuedAt: new Date(), status: 'QUEUED' });
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(NONE_TRIGGER) },
      enqueue: { enqueue: enqueueMock },
    });
    const args = {
      ...baseArgs,
      headers: { authorization: 'Bearer TOKEN_SECRET', 'content-type': 'application/json' },
    };
    await svc.ingress(args);

    const [seedArg] = enqueueMock.mock.calls[0] as [{ inputs: Record<string, { headers?: Record<string, string> }> }];
    const forwardedHeaders = seedArg.inputs['v-1']?.headers ?? {};
    expect(forwardedHeaders).not.toHaveProperty('authorization');
  });

  it('strips x-kf-signature from the enqueue seed headers', async () => {
    const enqueueMock = jest.fn().mockResolvedValue({ flowRunId: 'run-1', enqueuedAt: new Date(), status: 'QUEUED' });
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(NONE_TRIGGER) },
      enqueue: { enqueue: enqueueMock },
    });
    const args = {
      ...baseArgs,
      headers: { 'x-kf-signature': 'sha256=abc123', 'content-type': 'application/json' },
    };
    await svc.ingress(args);

    const [seedArg] = enqueueMock.mock.calls[0] as [{ inputs: Record<string, { headers?: Record<string, string> }> }];
    const forwardedHeaders = seedArg.inputs['v-1']?.headers ?? {};
    expect(forwardedHeaders).not.toHaveProperty('x-kf-signature');
  });

  it('strips x-kf-timestamp from the enqueue seed headers', async () => {
    const enqueueMock = jest.fn().mockResolvedValue({ flowRunId: 'run-1', enqueuedAt: new Date(), status: 'QUEUED' });
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(NONE_TRIGGER) },
      enqueue: { enqueue: enqueueMock },
    });
    const args = {
      ...baseArgs,
      headers: { 'x-kf-timestamp': '1717689600', 'content-type': 'application/json' },
    };
    await svc.ingress(args);

    const [seedArg] = enqueueMock.mock.calls[0] as [{ inputs: Record<string, { headers?: Record<string, string> }> }];
    const forwardedHeaders = seedArg.inputs['v-1']?.headers ?? {};
    expect(forwardedHeaders).not.toHaveProperty('x-kf-timestamp');
  });

  it('strips all four auth-bearing headers together when present simultaneously', async () => {
    const enqueueMock = jest.fn().mockResolvedValue({ flowRunId: 'run-1', enqueuedAt: new Date(), status: 'QUEUED' });
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(NONE_TRIGGER) },
      enqueue: { enqueue: enqueueMock },
    });
    const args = {
      ...baseArgs,
      headers: {
        'x-api-key': 'SUPERSECRET',
        authorization: 'Bearer TOKEN_SECRET',
        'x-kf-signature': 'sha256=abc123',
        'x-kf-timestamp': '1717689600',
        'content-type': 'application/json',
        'user-agent': 'webhookbot/1.0',
      },
    };
    await svc.ingress(args);

    const [seedArg] = enqueueMock.mock.calls[0] as [{ inputs: Record<string, { headers?: Record<string, string> }> }];
    const forwardedHeaders = seedArg.inputs['v-1']?.headers ?? {};
    expect(forwardedHeaders).not.toHaveProperty('x-api-key');
    expect(forwardedHeaders).not.toHaveProperty('authorization');
    expect(forwardedHeaders).not.toHaveProperty('x-kf-signature');
    expect(forwardedHeaders).not.toHaveProperty('x-kf-timestamp');
  });

  it('preserves safe non-auth headers (content-type, user-agent, x-request-id, custom app headers)', async () => {
    const enqueueMock = jest.fn().mockResolvedValue({ flowRunId: 'run-1', enqueuedAt: new Date(), status: 'QUEUED' });
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(NONE_TRIGGER) },
      enqueue: { enqueue: enqueueMock },
    });
    const args = {
      ...baseArgs,
      headers: {
        'x-api-key': 'SUPERSECRET',
        'content-type': 'application/json',
        'user-agent': 'webhookbot/1.0',
        'x-request-id': 'req-abc123',
        'x-custom-app-header': 'some-value',
      },
    };
    await svc.ingress(args);

    const [seedArg] = enqueueMock.mock.calls[0] as [{ inputs: Record<string, { headers?: Record<string, string> }> }];
    const forwardedHeaders = seedArg.inputs['v-1']?.headers ?? {};
    expect(forwardedHeaders).toHaveProperty('content-type', 'application/json');
    expect(forwardedHeaders).toHaveProperty('user-agent', 'webhookbot/1.0');
    expect(forwardedHeaders).toHaveProperty('x-request-id', 'req-abc123');
    expect(forwardedHeaders).toHaveProperty('x-custom-app-header', 'some-value');
  });
});
