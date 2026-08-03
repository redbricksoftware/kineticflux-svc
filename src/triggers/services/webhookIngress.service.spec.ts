import { ConflictException, UnauthorizedException } from '@nestjs/common';
import { Flow, FlowVersion, SecretRef, Trigger, WebhookDeliveryResultENUM, SignatureStrategyENUM } from '@kineticflux/shared-dto';
import type { Repository } from 'typeorm';
import { WebhookIngressService, WebhookIngressArgs } from './webhookIngress.service.js';
import type { VaultClient } from '../../secretRefs/services/vault.client.js';
import type { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import type { RunsEnqueueService } from '../../runs/services/runsEnqueue.service.js';
import type { TriggerSignatureService } from './triggerSignature.service.js';
import type { AcceptedClaimRow, ClaimAcceptedArgs, WebhookDeliveryClaim, WebhookDeliveryService } from './webhookDelivery.service.js';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';

/**
 * Stateful stand-in for the `webhook_deliveries` ACCEPTED claim, enforcing the
 * real partial-unique-index semantics of
 * `UNIQUE ("triggerId","bodyHash") WHERE result = 'ACCEPTED'`:
 *
 *   claimAccepted     — INSERT … ON CONFLICT … DO UPDATE … WHERE stale RETURNING:
 *                       wins on a free key, or on a key whose claim is older
 *                       than the dedup window; otherwise returns the live row.
 *   attachRunToClaim  — the winner stamping its run id on the reservation.
 *   releaseClaim      — result flips out of ACCEPTED, so the key frees up.
 *   findAcceptedClaim — writer read of the live claim.
 *
 * Sharing one fake across two concurrent `ingress()` calls is what makes the
 * race tests below real: both go through the same arbiter, exactly as two
 * requests hitting one Postgres row do.
 */
function makeClaimTable(): {
  delivery: { record: jest.Mock; claimAccepted: jest.Mock; findAcceptedClaim: jest.Mock; attachRunToClaim: jest.Mock; releaseClaim: jest.Mock };
  rows: Map<string, AcceptedClaimRow>;
} {
  const rows = new Map<string, AcceptedClaimRow>();
  const byId = new Map<string, string>();
  let seq = 0;
  const keyOf = (triggerId: string, bodyHash: string): string => `${triggerId}|${bodyHash}`;

  const delivery = {
    record: jest.fn().mockResolvedValue(undefined),
    claimAccepted: jest.fn((args: ClaimAcceptedArgs): Promise<WebhookDeliveryClaim> => {
      const key = keyOf(args.triggerId, args.bodyHash);
      const live = rows.get(key);
      const stale = live !== undefined && Date.now() - live.receivedAt.getTime() >= args.dedupWindowMs;
      if (live && !stale) return Promise.resolve({ won: false, prior: { ...live } });
      const webhookDeliveryId = live && stale ? live.webhookDeliveryId : `wd-${(seq += 1)}`;
      rows.set(key, { webhookDeliveryId, flowRunId: null, receivedAt: new Date() });
      byId.set(webhookDeliveryId, key);
      return Promise.resolve({ won: true, webhookDeliveryId });
    }),
    findAcceptedClaim: jest.fn((_organizationId: string, triggerId: string, bodyHash: string): Promise<AcceptedClaimRow | null> => {
      const live = rows.get(keyOf(triggerId, bodyHash));
      return Promise.resolve(live ? { ...live } : null);
    }),
    attachRunToClaim: jest.fn((webhookDeliveryId: string, flowRunId: string): Promise<void> => {
      const key = byId.get(webhookDeliveryId);
      const live = key ? rows.get(key) : undefined;
      if (live) live.flowRunId = flowRunId;
      return Promise.resolve();
    }),
    releaseClaim: jest.fn((webhookDeliveryId: string): Promise<void> => {
      const key = byId.get(webhookDeliveryId);
      // result flips out of ACCEPTED → the row leaves the partial index.
      if (key) rows.delete(key);
      return Promise.resolve();
    }),
  };

  return { delivery, rows };
}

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
  // Default: a fresh claim table, so every delivery wins its claim unless the
  // test drives a second delivery of the same body through the same instance.
  // Overrides are merged ON TOP of a claim table so a spec that only wants to
  // assert on `record` still gets a working arbiter.
  const delivery = { ...makeClaimTable().delivery, ...((overrides.delivery as Record<string, unknown> | undefined) ?? {}) };
  const events = overrides.events ?? { sendMessage: jest.fn().mockResolvedValue(undefined) };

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
    ),
    triggersRead: triggersRead as { findOne: jest.Mock },
    flowsRead: flowsRead as { findOne: jest.Mock },
    flowVersionsRead: flowVersionsRead as { findOne: jest.Mock },
    delivery: delivery as { record: jest.Mock; claimAccepted?: jest.Mock; attachRunToClaim?: jest.Mock; releaseClaim?: jest.Mock },
    events: events as { sendMessage: jest.Mock },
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

describe('WebhookIngressService — VENDOR_MINTED trigger awaiting its secret fails CLOSED (HIGH-1)', () => {
  /**
   * The six vendors that mint their own signing secret are provisioned WITHOUT
   * one. That unconfigured state must reject — never `NONE`, never accept-all —
   * and must be distinguishable in the delivery log from a genuine signature
   * mismatch so an operator can tell "nobody pasted the secret" apart from
   * "the sender is wrong".
   */
  function vendorMintedTrigger(overrides: Record<string, unknown> = {}) {
    return {
      triggerId: TRIGGER_ID,
      flowId: 'flow-1',
      organizationId: 'org-1',
      enabled: true,
      vertexId: 'v-1',
      config: {
        signatureStrategy: SignatureStrategyENUM.STRIPE_V1,
        signatureHeader: 'Stripe-Signature',
        componentId: 'stripe.stripe_events_trigger',
        vendor: 'stripe',
        secretProvenance: 'VENDOR_MINTED',
        ...overrides,
      },
      signingSecretRefId: null,
    };
  }

  it('rejects with 401 and never enqueues while the vendor secret is unsupplied', async () => {
    const verifyMock = jest.fn().mockReturnValue({ ok: true });
    const enqueueMock = jest.fn();
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(vendorMintedTrigger()) },
      signatures: { verify: verifyMock },
      enqueue: { enqueue: enqueueMock },
    });
    const err = await svc.ingress(baseArgs).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnauthorizedException);
    expect((err as UnauthorizedException).getStatus()).toBe(401);
    expect(verifyMock).not.toHaveBeenCalled();
    expect(enqueueMock).not.toHaveBeenCalled();
  });

  it('records the awaiting state as its own ERROR delivery message (operator-legible, not SIGNATURE_INVALID)', async () => {
    const delivery = { record: jest.fn().mockResolvedValue(undefined) };
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(vendorMintedTrigger()) },
      delivery,
    });
    await svc.ingress(baseArgs).catch(() => {});
    expect(delivery.record).toHaveBeenCalledWith(expect.objectContaining({ result: WebhookDeliveryResultENUM.ERROR, status: 401 }));
    const recorded = (delivery.record.mock.calls as unknown as Array<[{ errorMessage: string }]>)[0][0];
    expect(recorded.errorMessage).toContain('awaits a vendor-minted signing secret');
  });

  it('a NONE strategy on a VENDOR_MINTED row does NOT open the accept-all path (the check precedes the NONE branch)', async () => {
    const enqueueMock = jest.fn();
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(vendorMintedTrigger({ signatureStrategy: SignatureStrategyENUM.NONE })) },
      enqueue: { enqueue: enqueueMock },
    });
    const err = await svc.ingress(baseArgs).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnauthorizedException);
    expect(enqueueMock).not.toHaveBeenCalled();
  });

  it('a legacy row still holding a platform-minted ref is ALSO rejected — the ref is not proof of supply', async () => {
    // Pre-HIGH-1 provisioning left a hex secret on these rows. It provably
    // cannot verify a Stripe signature, so it must not read as "configured".
    const verifyMock = jest.fn().mockReturnValue({ ok: true });
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue({ ...vendorMintedTrigger(), signingSecretRefId: 'stale-platform-ref' }) },
      secretRefsRead: { findOne: jest.fn().mockResolvedValue({ secretRefId: 'stale-platform-ref', vaultPath: 'kf/data/x' }) },
      secretRefService: { resolve: jest.fn().mockResolvedValue('deadbeef-platform-minted-hex') },
      signatures: { verify: verifyMock },
    });
    const err = await svc.ingress(baseArgs).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnauthorizedException);
    expect(verifyMock).not.toHaveBeenCalled();
  });

  it('once the vendor secret IS supplied, the same trigger verifies normally', async () => {
    const verifyMock = jest.fn().mockReturnValue({ ok: true });
    const enqueueMock = jest.fn().mockResolvedValue({ flowRunId: 'run-1', enqueuedAt: new Date(), status: 'QUEUED' });
    const { svc } = makeSvc({
      triggersRead: {
        findOne: jest.fn().mockResolvedValue({
          ...vendorMintedTrigger({ signingSecretSupplied: true }),
          signingSecretRefId: 'sr-vendor',
        }),
      },
      secretRefsRead: { findOne: jest.fn().mockResolvedValue({ secretRefId: 'sr-vendor', vaultPath: 'kf/data/x' }) },
      secretRefService: { resolve: jest.fn().mockResolvedValue('whsec_realStripeEndpointSecret') },
      signatures: { verify: verifyMock },
      enqueue: { enqueue: enqueueMock },
    });
    const result = await svc.ingress(baseArgs);
    expect(verifyMock).toHaveBeenCalledWith(SignatureStrategyENUM.STRIPE_V1, expect.objectContaining({ secret: 'whsec_realStripeEndpointSecret' }));
    expect(result.status).toBe('QUEUED');
  });

  it('a PLATFORM_MINTED trigger is untouched by the gate (no provenance key at all)', async () => {
    const verifyMock = jest.fn().mockReturnValue({ ok: true });
    const enqueueMock = jest.fn().mockResolvedValue({ flowRunId: 'run-1', enqueuedAt: new Date(), status: 'QUEUED' });
    const { svc } = makeSvc({
      triggersRead: {
        findOne: jest.fn().mockResolvedValue({
          triggerId: TRIGGER_ID,
          flowId: 'flow-1',
          organizationId: 'org-1',
          enabled: true,
          vertexId: 'v-1',
          config: { signatureStrategy: SignatureStrategyENUM.HMAC_SHA256 },
          signingSecretRefId: 'sr-ok',
        }),
      },
      secretRefsRead: { findOne: jest.fn().mockResolvedValue({ secretRefId: 'sr-ok', vaultPath: 'kf/data/x' }) },
      secretRefService: { resolve: jest.fn().mockResolvedValue('platform-minted-hex') },
      signatures: { verify: verifyMock },
      enqueue: { enqueue: enqueueMock },
    });
    const result = await svc.ingress(baseArgs);
    expect(result.status).toBe('QUEUED');
  });
});

describe('WebhookIngressService — expectedAudience is derived per-request (SEC-MONDAY-AUD)', () => {
  const ORIGINAL_BASE_URL = process.env.PUBLIC_BASE_URL;

  afterEach(() => {
    if (ORIGINAL_BASE_URL === undefined) delete process.env.PUBLIC_BASE_URL;
    else process.env.PUBLIC_BASE_URL = ORIGINAL_BASE_URL;
  });

  function mondayTrigger() {
    return {
      triggerId: TRIGGER_ID,
      flowId: 'flow-1',
      organizationId: 'org-1',
      enabled: true,
      vertexId: 'v-1',
      config: {
        signatureStrategy: SignatureStrategyENUM.MONDAY_JWT,
        signatureHeader: 'Authorization',
        componentId: 'monday.monday_webhook_trigger',
        vendor: 'monday',
        secretProvenance: 'VENDOR_MINTED',
        signingSecretSupplied: true,
      },
      signingSecretRefId: 'sr-monday',
    };
  }

  function svcForMonday(verifyMock: jest.Mock) {
    return makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(mondayTrigger()) },
      secretRefsRead: { findOne: jest.fn().mockResolvedValue({ secretRefId: 'sr-monday', vaultPath: 'kf/data/x' }) },
      secretRefService: { resolve: jest.fn().mockResolvedValue('monday-app-signing-secret') },
      signatures: { verify: verifyMock },
      enqueue: { enqueue: jest.fn().mockResolvedValue({ flowRunId: 'run-1', enqueuedAt: new Date(), status: 'QUEUED' }) },
    });
  }

  it('passes THIS trigger’s own ingress URL as expectedAudience — the aud check is no longer inert', async () => {
    process.env.PUBLIC_BASE_URL = 'https://api.kineticflux.com';
    const verifyMock = jest.fn().mockReturnValue({ ok: true });
    const { svc } = svcForMonday(verifyMock);

    await svc.ingress(baseArgs);

    expect(verifyMock).toHaveBeenCalledWith(SignatureStrategyENUM.MONDAY_JWT, expect.objectContaining({ expectedAudience: `https://api.kineticflux.com/webhooks/flow-1/${TRIGGER_ID}` }));
  });

  it('never passes an empty audience — an empty string would silently disable the check', async () => {
    process.env.PUBLIC_BASE_URL = 'https://api.kineticflux.com';
    const verifyMock = jest.fn().mockReturnValue({ ok: true });
    const { svc } = svcForMonday(verifyMock);

    await svc.ingress(baseArgs);

    const passed = (verifyMock.mock.calls as unknown as Array<[unknown, { expectedAudience?: string }]>)[0][1].expectedAudience;
    expect(typeof passed).toBe('string');
    expect(passed).not.toBe('');
  });

  it('a rejected audience surfaces as a uniform 401 + SIGNATURE_INVALID, never a bypass', async () => {
    process.env.PUBLIC_BASE_URL = 'https://api.kineticflux.com';
    const delivery = { record: jest.fn().mockResolvedValue(undefined) };
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(mondayTrigger()) },
      secretRefsRead: { findOne: jest.fn().mockResolvedValue({ secretRefId: 'sr-monday', vaultPath: 'kf/data/x' }) },
      secretRefService: { resolve: jest.fn().mockResolvedValue('monday-app-signing-secret') },
      // What MondayJwtStrategy returns for a token whose aud names another endpoint.
      signatures: { verify: jest.fn().mockReturnValue({ ok: false, reason: 'SIGNATURE_INVALID' }) },
      delivery,
    });

    const err = await svc.ingress(baseArgs).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(UnauthorizedException);
    expect((err as UnauthorizedException).getStatus()).toBe(401);
    expect(delivery.record).toHaveBeenCalledWith(expect.objectContaining({ result: WebhookDeliveryResultENUM.SIGNATURE_INVALID }));
  });

  it('is supplied to every strategy, not special-cased to monday (a future aud-bound strategy is covered)', async () => {
    process.env.PUBLIC_BASE_URL = 'https://api.kineticflux.com';
    const verifyMock = jest.fn().mockReturnValue({ ok: true });
    const { svc } = makeSvc({
      triggersRead: {
        findOne: jest.fn().mockResolvedValue({
          ...mondayTrigger(),
          config: { signatureStrategy: SignatureStrategyENUM.HMAC_SHA256, signatureHeader: 'X-Kf-Signature' },
        }),
      },
      secretRefsRead: { findOne: jest.fn().mockResolvedValue({ secretRefId: 'sr-monday', vaultPath: 'kf/data/x' }) },
      secretRefService: { resolve: jest.fn().mockResolvedValue('some-secret') },
      signatures: { verify: verifyMock },
      enqueue: { enqueue: jest.fn().mockResolvedValue({ flowRunId: 'run-1', enqueuedAt: new Date(), status: 'QUEUED' }) },
    });

    await svc.ingress(baseArgs);

    const [strategy, passedArgs] = (verifyMock.mock.calls as unknown as Array<[SignatureStrategyENUM, { expectedAudience?: string }]>)[0];
    expect(strategy).toBe(SignatureStrategyENUM.HMAC_SHA256);
    expect(passedArgs.expectedAudience).toBe(`https://api.kineticflux.com/webhooks/flow-1/${TRIGGER_ID}`);
  });
});

describe('WebhookIngressService — body-hash dedup claim (HIGH-3 / SVC-BUG-251)', () => {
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

  /**
   * Resolves once `n` deliveries have been REFUSED the claim, so a test can
   * release the winner at a deterministic point in the race instead of guessing
   * a wall-clock delay (which would make the assertion machine-speed-dependent).
   */
  function losesClaim(delivery: { claimAccepted: jest.Mock }, n: number): Promise<void> {
    return new Promise<void>((resolve) => {
      let losses = 0;
      const inner = delivery.claimAccepted.getMockImplementation() as (args: ClaimAcceptedArgs) => Promise<WebhookDeliveryClaim>;
      delivery.claimAccepted.mockImplementation(async (args: ClaimAcceptedArgs) => {
        const outcome = await inner(args);
        if (!outcome.won && (losses += 1) >= n) resolve();
        return outcome;
      });
    });
  }

  /** An enqueue that parks until released — opens the concurrency window. */
  function parkedEnqueue(flowRunId: string): { enqueue: jest.Mock; started: Promise<void>; release: () => void } {
    let markStarted!: () => void;
    let release!: () => void;
    const started = new Promise<void>((r) => (markStarted = r));
    const parked = new Promise<void>((r) => (release = r));
    const enqueue = jest.fn(async () => {
      markStarted();
      await parked;
      return { flowRunId, enqueuedAt: new Date(), status: 'QUEUED' };
    });
    return { enqueue, started, release: () => release() };
  }

  it('sequential redelivery of the same body — does NOT enqueue a second run, returns the prior run id', async () => {
    const enqueueMock = jest.fn().mockResolvedValue({ flowRunId: 'run-1', enqueuedAt: new Date(), status: 'QUEUED' });
    const { delivery } = makeClaimTable();
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(TRIGGER_ROW) },
      enqueue: { enqueue: enqueueMock },
      delivery,
    });

    const first = await svc.ingress(baseArgs);
    const second = await svc.ingress(baseArgs);

    expect(enqueueMock).toHaveBeenCalledTimes(1);
    expect(first.flowRunId).toBe('run-1');
    expect(second.flowRunId).toBe('run-1');
    expect(second.status).toBe('QUEUED');
  });

  it('CONCURRENT redelivery — a retry arriving while the first delivery is still inside enqueue() does not double-run', async () => {
    // THE SVC-BUG-251 SHAPE. The old code read the dedup row from the READ
    // REPLICA and wrote the ACCEPTED row only AFTER enqueue, with nothing in
    // between: both deliveries saw null, both enqueued, and the unique index
    // then rejected only the second row's INSERT — a 23505 that record()
    // swallowed. Two runs, one delivery row.
    const { enqueue, started, release } = parkedEnqueue('run-1');
    const { delivery } = makeClaimTable();
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(TRIGGER_ROW) },
      enqueue: { enqueue },
      delivery,
    });

    const first = svc.ingress(baseArgs);
    await started; // the first delivery is suspended INSIDE enqueue()

    // Negative control on the race: the first delivery must still be in flight
    // (no run id stamped yet) or this is not testing concurrency at all.
    let firstSettled = false;
    void first.then(() => (firstSettled = true));
    await Promise.resolve();
    expect(firstSettled).toBe(false);

    const lost = losesClaim(delivery, 1);
    const second = svc.ingress(baseArgs);
    await lost; // the loser has been refused the claim and is now waiting on it
    release();

    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(firstResult.flowRunId).toBe('run-1');
    // The loser waits out the winner and reports the SAME run rather than a new one.
    expect(secondResult.flowRunId).toBe('run-1');
  });

  it('CONCURRENT redelivery — three simultaneous deliveries of one body produce exactly one run', async () => {
    const { enqueue, started, release } = parkedEnqueue('run-1');
    const { delivery } = makeClaimTable();
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(TRIGGER_ROW) },
      enqueue: { enqueue },
      delivery,
    });

    const first = svc.ingress(baseArgs);
    await started;
    const lost = losesClaim(delivery, 2);
    const rest = [svc.ingress(baseArgs), svc.ingress(baseArgs)];
    await lost; // both losers have been refused the claim
    release();

    const results = await Promise.all([first, ...rest]);

    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(new Set(results.map((r) => r.flowRunId))).toEqual(new Set(['run-1']));
  });

  it('claims BEFORE enqueueing — the claim is already held when enqueue is entered', async () => {
    const { enqueue, started, release } = parkedEnqueue('run-1');
    const { delivery } = makeClaimTable();
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(TRIGGER_ROW) },
      enqueue: { enqueue },
      delivery,
    });

    const inFlight = svc.ingress(baseArgs);
    await started;

    expect(delivery.claimAccepted).toHaveBeenCalledTimes(1);
    expect(delivery.attachRunToClaim).not.toHaveBeenCalled();

    release();
    await inFlight;
    expect(delivery.attachRunToClaim).toHaveBeenCalledTimes(1);
  });

  it('answers 409 duplicate_in_progress when the winner never stamps a run id', async () => {
    // The winner is wedged (or died) inside enqueue(): there is no run id to
    // return, and inventing one — or enqueueing a second run — is exactly what
    // this fix forbids. The sender retries and gets the 202 next time.
    const { enqueue, started, release } = parkedEnqueue('run-1');
    const { delivery } = makeClaimTable();
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(TRIGGER_ROW) },
      enqueue: { enqueue },
      delivery,
    });

    const first = svc.ingress(baseArgs);
    await started;

    const err = await svc.ingress(baseArgs).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).getStatus()).toBe(409);
    expect(enqueue).toHaveBeenCalledTimes(1);

    release();
    await first;
  });

  it('different bodyHash — enqueue IS called (not a duplicate)', async () => {
    const enqueueMock = jest.fn().mockResolvedValue({ flowRunId: 'run-new', enqueuedAt: new Date(), status: 'QUEUED' });
    const { delivery } = makeClaimTable();
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(TRIGGER_ROW) },
      enqueue: { enqueue: enqueueMock },
      delivery,
    });

    await svc.ingress(baseArgs);
    const result = await svc.ingress({ ...baseArgs, rawBody: Buffer.from(JSON.stringify({ hello: 'different' })) });

    expect(enqueueMock).toHaveBeenCalledTimes(2);
    expect(result.flowRunId).toBe('run-new');
  });

  it('same bodyHash but OUTSIDE the dedup window — the stale claim is reclaimed and a new run is enqueued', async () => {
    // The unique index is not windowed, so before the claim the second delivery
    // enqueued a run and then lost its delivery row to a swallowed 23505. The
    // conditional DO UPDATE makes the stale claim reclaimable instead.
    const enqueueMock = jest.fn().mockResolvedValueOnce({ flowRunId: 'run-1', enqueuedAt: new Date(), status: 'QUEUED' }).mockResolvedValueOnce({ flowRunId: 'run-2', enqueuedAt: new Date(), status: 'QUEUED' });
    const { delivery, rows } = makeClaimTable();
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(TRIGGER_ROW) },
      enqueue: { enqueue: enqueueMock },
      delivery,
    });

    await svc.ingress(baseArgs);
    // Age the claim past the window (default 5 minutes).
    for (const row of rows.values()) row.receivedAt = new Date(Date.now() - 10 * 60_000);

    const result = await svc.ingress(baseArgs);

    expect(enqueueMock).toHaveBeenCalledTimes(2);
    expect(result.flowRunId).toBe('run-2');
  });

  it('releases the claim when enqueue FAILS so the sender’s retry is re-enqueued', async () => {
    // Claiming before enqueue must not turn a transient enqueue failure into a
    // message dropped for the whole dedup window (the SVC-BUG-302 hazard).
    const enqueueMock = jest.fn().mockRejectedValueOnce(new Error('queue unavailable')).mockResolvedValueOnce({ flowRunId: 'run-2', enqueuedAt: new Date(), status: 'QUEUED' });
    const { delivery } = makeClaimTable();
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(TRIGGER_ROW) },
      enqueue: { enqueue: enqueueMock },
      delivery,
    });

    await expect(svc.ingress(baseArgs)).rejects.toThrow('queue unavailable');
    expect(delivery.releaseClaim).toHaveBeenCalledTimes(1);

    const result = await svc.ingress(baseArgs);
    expect(result.flowRunId).toBe('run-2');
    expect(enqueueMock).toHaveBeenCalledTimes(2);
  });

  it('records the failed enqueue on the claimed row (ERROR) rather than appending a second row', async () => {
    const { delivery } = makeClaimTable();
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(TRIGGER_ROW) },
      enqueue: { enqueue: jest.fn().mockRejectedValue(new Error('boom')) },
      delivery,
    });

    await svc.ingress(baseArgs).catch(() => {});

    const [, releaseArgs] = delivery.releaseClaim.mock.calls[0] as [string, { result: WebhookDeliveryResultENUM; errorMessage?: string | null }];
    expect(releaseArgs.result).toBe(WebhookDeliveryResultENUM.ERROR);
    expect(releaseArgs.errorMessage).toContain('boom');
    // No extra ACCEPTED row: the claim IS the row.
    expect(delivery.record).not.toHaveBeenCalledWith(expect.objectContaining({ result: WebhookDeliveryResultENUM.ACCEPTED }));
  });

  it('the claim is scoped to triggerId so a cross-trigger hash collision does not suppress a run', async () => {
    const enqueueMock = jest.fn().mockResolvedValue({ flowRunId: 'run-new', enqueuedAt: new Date(), status: 'QUEUED' });
    const { delivery } = makeClaimTable();
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(TRIGGER_ROW) },
      enqueue: { enqueue: enqueueMock },
      delivery,
    });
    // Same body, but the second delivery resolves to a DIFFERENT trigger.
    const other = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue({ ...TRIGGER_ROW, triggerId: 'trigger-2' }) },
      enqueue: { enqueue: enqueueMock },
      delivery,
    });

    await svc.ingress(baseArgs);
    await other.svc.ingress({ ...baseArgs, triggerId: 'trigger-2' });

    expect(enqueueMock).toHaveBeenCalledTimes(2);
    const [claimA, claimB] = delivery.claimAccepted.mock.calls as Array<[ClaimAcceptedArgs]>;
    expect(claimA[0].triggerId).toBe('trigger-1');
    expect(claimB[0].triggerId).toBe('trigger-2');
    expect(claimA[0].bodyHash).toBe(claimB[0].bodyHash);
  });

  it('a failed run-id stamp does not fail a delivery whose run WAS enqueued', async () => {
    // The run exists by this point; 500-ing on the audit UPDATE would tell the
    // sender its delivery failed and provoke a retry for a run that happened.
    const enqueueMock = jest.fn().mockResolvedValue({ flowRunId: 'run-1', enqueuedAt: new Date(), status: 'QUEUED' });
    const { delivery } = makeClaimTable();
    delivery.attachRunToClaim.mockRejectedValueOnce(new Error('update failed'));
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(TRIGGER_ROW) },
      enqueue: { enqueue: enqueueMock },
      delivery,
    });

    const result = await svc.ingress(baseArgs);

    expect(result.flowRunId).toBe('run-1');
    expect(enqueueMock).toHaveBeenCalledTimes(1);
  });

  it('never enqueues without holding the claim — a failing claim 500s instead', async () => {
    const enqueueMock = jest.fn();
    const { delivery } = makeClaimTable();
    delivery.claimAccepted.mockRejectedValueOnce(new Error('db down'));
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(TRIGGER_ROW) },
      enqueue: { enqueue: enqueueMock },
      delivery,
    });

    await expect(svc.ingress(baseArgs)).rejects.toThrow();
    expect(enqueueMock).not.toHaveBeenCalled();
    expect(delivery.record).toHaveBeenCalledWith(expect.objectContaining({ result: WebhookDeliveryResultENUM.ERROR, status: 500 }));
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
