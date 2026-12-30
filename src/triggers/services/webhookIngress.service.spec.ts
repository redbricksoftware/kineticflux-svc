import type { Redis } from 'ioredis';
import type { WebhookHandshakeService } from './webhookHandshake.service.js';
import { WebhookIgnoredEvents } from './webhookIgnoredEvents.service.js';
import { RunAlreadyExistsError } from '../../runs/exceptions/runAlreadyExists.exception.js';
import { PostCommitEnqueueError } from '../../runs/exceptions/postCommitEnqueue.exception.js';
import { createHmac } from 'node:crypto';
import { type HttpException, ConflictException, InternalServerErrorException, Logger, UnauthorizedException } from '@nestjs/common';
import { Flow, FlowRun, FlowVersion, RunStatusENUM, SecretRef, Trigger, WebhookDeliveryResultENUM, SignatureStrategyENUM } from '@kineticflux/shared-dto';
import type { Repository } from 'typeorm';
import { WebhookIngressService, WebhookIngressArgs, WebhookIngressResult, isWebhookChallengeResult, isWebhookIgnoredResult, isWebhookVendorAnswerResult } from './webhookIngress.service.js';
import type { VaultClient } from '../../secretRefs/services/vault.client.js';
import type { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import type { RunsEnqueueService } from '../../runs/services/runsEnqueue.service.js';
import type { TriggerSignatureService } from './triggerSignature.service.js';
import type { AcceptedClaimRow, ClaimAcceptedArgs, WebhookDeliveryClaim, WebhookDeliveryService } from './webhookDelivery.service.js';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { WebhookReplayGuardService, type WebhookReplayClaim, type WebhookReplayHandle } from './webhookReplayGuard.service.js';

/**
 * In-memory stand-in for the Redis-backed replay guard (MED-3), with the same
 * observable semantics as the real one: `SET … NX PX` reserves an identity for a
 * TTL, a second reservation of a live identity reports REPLAY plus whatever the
 * winner has committed, `commit` swaps the value for the run it produced, and
 * `release` frees the identity.
 *
 * Written as a real store rather than a permissive jest.fn() on purpose. A
 * pass-through fake would make every suppression assertion below pass whether or
 * not the guard is wired into `ingress()` at all — see the "stripped guard"
 * negative control, which uses `alwaysFirstSeen()` to prove these tests bite.
 */
function makeReplayStore(): { replayGuard: { claim: jest.Mock; commit: jest.Mock; release: jest.Mock }; entries: Map<string, { value: string; expiresAt: number }> } {
  const entries = new Map<string, { value: string; expiresAt: number }>();
  const live = (key: string): { value: string; expiresAt: number } | undefined => {
    const entry = entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      entries.delete(key);
      return undefined;
    }
    return entry;
  };

  const replayGuard = {
    claim: jest.fn((args: { triggerId: string; bodyHash: string; replayWindowSeconds: number }): Promise<WebhookReplayClaim> => {
      const key = `${args.triggerId}:${args.bodyHash}`;
      const ttlMs = Math.max(15 * 60, args.replayWindowSeconds) * 1000;
      const held = live(key);
      if (held) {
        const sep = held.value.indexOf('|');
        const prior = sep > 0 ? { flowRunId: held.value.slice(0, sep), enqueuedAt: new Date(held.value.slice(sep + 1)) } : null;
        return Promise.resolve({ outcome: 'REPLAY', prior });
      }
      entries.set(key, { value: 'pending', expiresAt: Date.now() + ttlMs });
      return Promise.resolve({ outcome: 'FIRST_SEEN', handle: { key, ttlMs } });
    }),
    commit: jest.fn((handle: WebhookReplayHandle, flowRunId: string, enqueuedAt: Date): Promise<void> => {
      if (live(handle.key)) entries.set(handle.key, { value: `${flowRunId}|${enqueuedAt.toISOString()}`, expiresAt: Date.now() + handle.ttlMs });
      return Promise.resolve();
    }),
    release: jest.fn((handle: WebhookReplayHandle): Promise<void> => {
      entries.delete(handle.key);
      return Promise.resolve();
    }),
  };

  return { replayGuard, entries };
}

/** A guard that never remembers anything — i.e. the pre-MED-3 world. */
function alwaysFirstSeen(): { claim: jest.Mock; commit: jest.Mock; release: jest.Mock } {
  return {
    claim: jest.fn((args: { triggerId: string; bodyHash: string }): Promise<WebhookReplayClaim> => Promise.resolve({ outcome: 'FIRST_SEEN', handle: { key: `${args.triggerId}:${args.bodyHash}`, ttlMs: 900_000 } })),
    commit: jest.fn().mockResolvedValue(undefined),
    release: jest.fn().mockResolvedValue(undefined),
  };
}

/** A guard whose Redis is unreachable — every call degrades. */
function degradedGuard(): { claim: jest.Mock; commit: jest.Mock; release: jest.Mock } {
  return {
    claim: jest.fn().mockResolvedValue({ outcome: 'DEGRADED', handle: { key: 'k', ttlMs: 900_000 } } satisfies WebhookReplayClaim),
    commit: jest.fn().mockResolvedValue(undefined),
    release: jest.fn().mockResolvedValue(undefined),
  };
}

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
  const keyOf = (triggerId: string, bodyHash: string | null): string => `${triggerId}|${bodyHash}`;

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
      return Promise.resolve({ won: true, webhookDeliveryId, flowRunId: `run-of-${webhookDeliveryId}` });
    }),
    findAcceptedClaim: jest.fn((_organizationId: string, triggerId: string, { bodyHash }: { bodyHash: string | null }): Promise<AcceptedClaimRow | null> => {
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

/**
 * Call `ingress()` and narrow its union to the RUN path.
 *
 * `ingress()` may also return a vendor endpoint-ownership challenge
 * (`WebhookChallengeResult`). Every test in this file except the dedicated
 * challenge block expects the ordinary 202 path, so this helper asserts that
 * and hands back the narrowed type. That makes each pre-existing assertion
 * double as a negative control for the challenge seam: a responder that started
 * firing on ordinary deliveries would fail ~60 tests here, not zero.
 *
 * Rejections pass through unchanged, so the `.catch(e => e)` error-path tests
 * behave exactly as before.
 */
async function ingressRun(svc: WebhookIngressService, args: WebhookIngressArgs): Promise<WebhookIngressResult> {
  const result = await svc.ingress(args);
  if (isWebhookChallengeResult(result) || isWebhookIgnoredResult(result) || isWebhookVendorAnswerResult(result)) {
    throw new Error(`expected the ordinary ingress result, got ${JSON.stringify(result)}`);
  }
  return result;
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
    flowRunsRead: unknown;
    vault: unknown;
    secretRefService: unknown;
    enqueue: unknown;
    signatures: unknown;
    delivery: unknown;
    events: unknown;
    replayGuard: unknown;
    handshakes: unknown;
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
  // Default: the prior-run lookup used only by the duplicate-delivery path finds
  // nothing, so that path falls back to QUEUED — which is what the existing
  // dedup tests (sequential/concurrent redelivery) expect. Tests that assert the
  // real advanced status override this with a run row carrying that status.
  const flowRunsRead = overrides.flowRunsRead ?? { findOne: jest.fn().mockResolvedValue(null) };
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
  // Default: a real (in-memory) replay guard, so the whole suite runs against
  // the guard rather than around it. Per-svc instance, so nothing leaks between
  // tests.
  const replayGuard = overrides.replayGuard ?? makeReplayStore().replayGuard;

  return {
    svc: new WebhookIngressService(
      triggersRead as unknown as Repository<Trigger>,
      triggers as unknown as Repository<Trigger>,
      secretRefsRead as unknown as Repository<SecretRef>,
      flowsRead as unknown as Repository<Flow>,
      flowVersionsRead as unknown as Repository<FlowVersion>,
      flowRunsRead as unknown as Repository<FlowRun>,
      vault as unknown as VaultClient,
      secretRefService as unknown as SecretRefService,
      enqueue as unknown as RunsEnqueueService,
      signatures as unknown as TriggerSignatureService,
      delivery as unknown as WebhookDeliveryService,
      events as unknown as KFEventEmitterV2,
      replayGuard as unknown as WebhookReplayGuardService,
      (overrides.handshakes ?? { keep: jest.fn().mockResolvedValue(undefined) }) as WebhookHandshakeService,
      new WebhookIgnoredEvents({ eval: jest.fn().mockResolvedValue(1) } as unknown as Redis, delivery as unknown as WebhookDeliveryService),
    ),
    triggersRead: triggersRead as { findOne: jest.Mock },
    flowsRead: flowsRead as { findOne: jest.Mock },
    flowVersionsRead: flowVersionsRead as { findOne: jest.Mock },
    delivery: delivery as { record: jest.Mock; claimAccepted?: jest.Mock; attachRunToClaim?: jest.Mock; releaseClaim?: jest.Mock },
    events: events as { sendMessage: jest.Mock },
    replayGuard: replayGuard as { claim: jest.Mock; commit: jest.Mock; release: jest.Mock },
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

describe('WebhookIngressService — an event that the trigger does not accept starts no run (runner-130-02)', () => {
  // The step of the published version; `Trigger.config` says something else, as after a change of the draft.
  const deliver = async (step: Record<string, unknown>, body: unknown, headers: Record<string, string> = {}) => {
    const enqueue = jest.fn().mockResolvedValue({ flowRunId: 'run-1', status: RunStatusENUM.QUEUED, enqueuedAt: new Date() });
    const made = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue({ ...makeHappyTrigger(), config: { signatureStrategy: SignatureStrategyENUM.NONE, componentId: step.componentId, eventTypes: ['of the draft'] } }) },
      flowVersionsRead: { findOne: jest.fn().mockResolvedValue({ flowVersionId: 'fv-1', data: { nodes: [{ id: 'v-1', data: step }] } }) },
      enqueue: { enqueue },
    });
    const result = await made.svc.ingress({ ...baseArgs, rawBody: Buffer.from(JSON.stringify(body)), headers });
    return { result, enqueue, made };
  };
  const stripe = (eventTypes?: string[]) => ({ componentId: 'stripe.stripe_events_trigger', eventTypes });

  it.each<[string, Record<string, unknown>, unknown, Record<string, string>]>([
    ['stripe', stripe(['invoice.paid']), { type: 'charge.succeeded' }, {}],
    ['shopify, which names it in a header', { componentId: 'shopify.shopify_events_trigger', eventTypes: ['orders/create'] }, { id: 1 }, { 'x-shopify-topic': 'orders/paid' }],
    ['adp with another type selected', { componentId: 'adp.adp_trigger', event_types: ['Rehire'] }, { events: [{ eventNameCode: { codeValue: 'worker.hire' } }] }, {}],
  ])('%s', async (_name, step, body, headers) => {
    const { result, enqueue, made } = await deliver(step, body, headers);
    expect(result).toEqual(String(step.componentId).startsWith('adp.') ? { vendorAnswer: { status: 200, body: { status: 'success', timestamp: expect.any(String) as unknown } } } : { ignored: true });
    expect(enqueue).not.toHaveBeenCalled();
    expect(made.delivery.record).toHaveBeenCalledWith(expect.objectContaining({ result: 'EVENT_NOT_SELECTED', status: 200, flowRunId: null }));
    expect(made.delivery.claimAccepted).not.toHaveBeenCalled();
    expect(made.replayGuard.claim).not.toHaveBeenCalled();
    expect(made.events.sendMessage).not.toHaveBeenCalled();
  });

  it.each([
    ['at the top', (events: object[]) => ({ events })],
    ['in the message', (events: object[]) => ({ message: { events } })],
  ])('says of an ADP message with several events %s that only the first is looked at (runner-212-03)', async (_name, bodyWith) => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const event = { eventNameCode: { codeValue: 'worker.hire' } };
    const said = () => warn.mock.calls.filter(([text]) => /holds \d+ events/.test(String(text))).map(([text]) => String(text));
    const strategy = SignatureStrategyENUM.ADP_SHARED_SECRET;
    const made = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue({ ...makeHappyTrigger(), signingSecretRefId: 'sr-ok', config: { signatureStrategy: strategy, componentId: 'adp.adp_trigger' } }) },
      secretRefsRead: { findOne: jest.fn().mockResolvedValue({ secretRefId: 'sr-ok' }) },
      secretRefService: { resolve: jest.fn().mockResolvedValue('secret') },
      signatures: { verify: jest.fn().mockReturnValue({ ok: true }) },
      flowVersionsRead: { findOne: jest.fn().mockResolvedValue({ flowVersionId: 'fv-1', data: { nodes: [{ id: 'v-1', data: { componentId: 'adp.adp_trigger', event_types: ['New Hire'] } }] } }) },
      enqueue: { enqueue: jest.fn().mockResolvedValue({ flowRunId: 'run-1', status: RunStatusENUM.QUEUED, enqueuedAt: new Date() }) },
    });
    const send = (events: object[]) => made.svc.ingress({ ...baseArgs, rawBody: Buffer.from(JSON.stringify(bodyWith(events))) }).catch(() => undefined);
    await send([event]);
    expect(said()).toEqual([]);
    await send([event, event, event]);
    expect(said()).toEqual([expect.stringContaining('holds 3 events')]);
    warn.mockRestore();
  });

  it.each<[string, Record<string, unknown>]>([
    ['without the setting', { componentId: 'adp.adp_trigger' }],
    ['without a selected type', { componentId: 'adp.adp_trigger', event_types: [] }],
    ['with this type selected', { componentId: 'adp.adp_trigger', event_types: ['New Hire'] }],
    // It ignored everything. Its run stops before the first step with the question of the runner, so that nobody misses the new meaning. (D136)
    ['of version 3 without a selected type', { componentId: 'adp.adp_trigger', componentVersion: 3, event_types: [] }],
  ])('starts a run for an ADP event %s', async (_name, step) => {
    const { enqueue, made } = await deliver(step, { events: [{ eventNameCode: { codeValue: 'worker.hire' } }] });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(made.delivery.record).not.toHaveBeenCalledWith(expect.objectContaining({ result: 'EVENT_NOT_SELECTED' }));
  });

  it.each<[string, Record<string, unknown>, unknown, Record<string, string>]>([
    ['one that is selected', stripe(['charge.succeeded']), { type: 'charge.succeeded' }, {}],
    ['any, when none is selected', stripe([]), { type: 'charge.succeeded' }, {}],
    ['any, when the setting is missing', stripe(), { type: 'charge.succeeded' }, {}],
    ['a batch with one that is selected', { componentId: 'hubspot.hubspot_events_trigger', eventTypes: ['contact.creation'] }, [{ subscriptionType: 'deal.creation' }, { subscriptionType: 'contact.creation' }], {}],
    ['a topic of Shopify that is selected, which only the headers name', { componentId: 'shopify.shopify_events_trigger', eventTypes: ['orders/create'] }, { id: 1 }, { 'x-shopify-topic': 'orders/create' }],
    [
      'one that makes the filter throw (svc-1001-01)',
      stripe(
        Object.assign(['invoice.paid'], {
          includes: (): never => {
            throw new Error('a defect');
          },
        }),
      ),
      { type: 'charge.succeeded' },
      {},
    ],
    ['any of a trigger without a filter', { componentId: 'generic.webhook_trigger', eventTypes: ['a'] }, { type: 'b' }, {}],
  ])('starts a run for %s', async (_name, step, body, headers) => {
    const { result, enqueue } = await deliver(step, body, headers);
    expect(result).toMatchObject({ flowRunId: 'run-1' });
    expect(enqueue).toHaveBeenCalledTimes(1);
  });
});

describe('WebhookIngressService — the event as its vendor names it (svc-1007-01)', () => {
  const deliver = async (config: object, over: Parameters<typeof makeSvc>[0] = {}) => {
    const step = { componentId: 'stripe.stripe_events_trigger' };
    const made = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue({ ...makeHappyTrigger(), signingSecretRefId: 'ref-1', config: { ...step, ...config } }) },
      secretRefsRead: { findOne: jest.fn().mockResolvedValue({ secretRefId: 'ref-1' }) },
      secretRefService: { resolve: jest.fn().mockResolvedValue('secret') },
      enqueue: { enqueue: jest.fn().mockResolvedValue({ flowRunId: 'run-1', status: RunStatusENUM.QUEUED, enqueuedAt: new Date() }) },
      flowVersionsRead: { findOne: jest.fn().mockResolvedValue({ flowVersionId: 'fv-1', data: { nodes: [{ id: 'v-1', data: step }] } }) },
      ...over,
    });
    const result = await made.svc.ingress({ ...baseArgs, rawBody: Buffer.from(JSON.stringify({ id: 'evt_1' })) });
    return { result, claimed: (made.delivery.claimAccepted!.mock.calls as [ClaimAcceptedArgs][])[0][0], made };
  };

  it.each([
    [SignatureStrategyENUM.HMAC_SHA256, 'evt_1'],
    [SignatureStrategyENUM.NONE, null],
  ])('is read only from a request that is verified: %s', async (signatureStrategy, vendorEventId) => {
    expect((await deliver({ signatureStrategy })).claimed.vendorEventId).toBe(vendorEventId);
  });

  it('a run that a server made before it stopped is the run of the repeat', async () => {
    const enqueue = jest.fn((input: { flowRunId: string }) => Promise.reject(new RunAlreadyExistsError(input.flowRunId)));
    const { result, made } = await deliver({ signatureStrategy: SignatureStrategyENUM.HMAC_SHA256 }, { enqueue: { enqueue } });
    expect(result).toMatchObject({ flowRunId: 'run-of-wd-1' });
    expect(made.delivery.attachRunToClaim).toHaveBeenCalledWith('wd-1', 'run-of-wd-1', expect.any(Number));
    expect(made.delivery.releaseClaim).not.toHaveBeenCalled();
  });
});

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
    const result = await ingressRun(svc, baseArgs);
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
    await expect(ingressRun(svc, baseArgs)).rejects.toBeInstanceOf(UnauthorizedException);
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
    await ingressRun(svc, baseArgs).catch(() => {});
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
    await ingressRun(svc, baseArgs).catch(() => {});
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
    const result = await ingressRun(svc, baseArgs);
    expect(result.status).toBe('QUEUED');
  });
});

describe('WebhookIngressService — webhook ingress error response uniformity (I4)', () => {
  it('throws UnauthorizedException (not NotFoundException) when trigger not found', async () => {
    const { svc, triggersRead } = makeSvc();
    triggersRead.findOne.mockResolvedValueOnce(null);
    await expect(ingressRun(svc, baseArgs)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('returns status 401 on the thrown exception when trigger not found', async () => {
    const { svc, triggersRead } = makeSvc();
    triggersRead.findOne.mockResolvedValueOnce(null);
    const err = await ingressRun(svc, baseArgs).catch((e: unknown) => e);
    expect((err as UnauthorizedException).getStatus()).toBe(401);
  });

  it('still records NOT_FOUND result in webhook_deliveries despite the 401 HTTP response', async () => {
    const { svc, triggersRead, delivery } = makeSvc();
    triggersRead.findOne.mockResolvedValueOnce(null);
    await ingressRun(svc, baseArgs).catch(() => {});
    expect(delivery.record).toHaveBeenCalledWith(expect.objectContaining({ result: WebhookDeliveryResultENUM.NOT_FOUND }));
  });

  it('still records NOT_FOUND with delivery-log status 404 for operator clarity', async () => {
    const { svc, triggersRead, delivery } = makeSvc();
    triggersRead.findOne.mockResolvedValueOnce(null);
    await ingressRun(svc, baseArgs).catch(() => {});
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
    const err = await ingressRun(svc, baseArgs).catch((e: unknown) => e);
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
    await ingressRun(svc, baseArgs).catch(() => {});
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
    await ingressRun(svc, baseArgs).catch(() => {});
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
    const err = await ingressRun(svc, baseArgs).catch((e: unknown) => e);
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
    await ingressRun(svc, baseArgs).catch(() => {});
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
    const result = await ingressRun(svc, baseArgs);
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
    const err = await ingressRun(svc, baseArgs).catch((e: unknown) => e);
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
    const err = await ingressRun(svc, baseArgs).catch((e: unknown) => e);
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
    await ingressRun(svc, baseArgs).catch(() => {});
    expect(delivery.record).toHaveBeenCalledWith(expect.objectContaining({ result: WebhookDeliveryResultENUM.ERROR, status: 401 }));
  });

  it('rejects when the signingSecretRef row is missing (soft-deleted / dangling)', async () => {
    const verifyMock = jest.fn().mockReturnValue({ ok: true });
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(nonNoneTrigger('sr-gone')) },
      secretRefsRead: { findOne: jest.fn().mockResolvedValue(null) },
      signatures: { verify: verifyMock },
    });
    const err = await ingressRun(svc, baseArgs).catch((e: unknown) => e);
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
    const err = await ingressRun(svc, baseArgs).catch((e: unknown) => e);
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
    const result = await ingressRun(svc, baseArgs);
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
    const err = await ingressRun(svc, baseArgs).catch((e: unknown) => e);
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
    await ingressRun(svc, baseArgs).catch(() => {});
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
    const err = await ingressRun(svc, baseArgs).catch((e: unknown) => e);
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
    const err = await ingressRun(svc, baseArgs).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnauthorizedException);
    expect(verifyMock).not.toHaveBeenCalled();
  });

  describe('the unsigned handshake that brings the secret (runner-101-02)', () => {
    const token = 'secret_tMrlL1qK5vuQAh1b6cZGhFChZTSYJlce98V0pYn7yBl';
    const send = async (config: Record<string, unknown>, body: unknown, over: { enabled?: boolean; keep?: jest.Mock } = {}) => {
      const keep = over.keep ?? jest.fn().mockResolvedValue(undefined);
      const enqueue = jest.fn();
      const trigger = { ...vendorMintedTrigger({ componentId: 'notion.notion_webhook_trigger', signatureStrategy: SignatureStrategyENUM.HMAC_SHA256, signatureHeader: 'X-Notion-Signature', ...config }), enabled: over.enabled ?? true };
      const { svc, delivery } = makeSvc({ triggersRead: { findOne: jest.fn().mockResolvedValue(trigger) }, handshakes: { keep }, enqueue: { enqueue } });
      const outcome: unknown = await svc.ingress({ ...baseArgs, rawBody: Buffer.from(JSON.stringify(body)) }).catch((e: HttpException) => e.getStatus());
      expect(enqueue).not.toHaveBeenCalled();
      expect(JSON.stringify([outcome, delivery.record.mock.calls])).not.toContain(token);
      return { outcome, keep, delivery };
    };

    it('is kept for a person, and starts nothing', async () => {
      const { outcome, keep, delivery } = await send({}, { verification_token: token });
      expect(outcome).toEqual({ challenge: { status: 200, body: '{"status":"received"}' } });
      expect(keep.mock.calls).toEqual([[TRIGGER_ID, token, baseArgs.sourceIp]]);
      expect(delivery.record).toHaveBeenCalledWith(expect.objectContaining({ result: WebhookDeliveryResultENUM.CHALLENGE, status: 200, flowRunId: null }));
    });

    it.each<[string, Record<string, unknown>, unknown, boolean?]>([
      ['another field beside it', {}, { verification_token: token, type: 'page.created' }],
      ['a token that is too long', {}, { verification_token: 'x'.repeat(513) }],
      ['a token that is too short', {}, { verification_token: 'short' }],
      ['a token with a line break', {}, { verification_token: `${token}\nx` }],
      ['a token that is no text', {}, { verification_token: { a: 1 } }],
      ['a list', {}, [{ verification_token: token }]],
      ['the trigger of another vendor', { componentId: 'stripe.stripe_events_trigger' }, { verification_token: token }],
      ['a trigger that is switched off', {}, { verification_token: token }, false],
      ['a trigger whose secret has verified a request', { signingSecretSupplied: true, signingSecretProven: true }, { verification_token: token }],
    ])('is refused as before: %s', async (...[, config, body, enabled]) => {
      const { outcome, keep } = await send(config, body, { enabled });
      expect(outcome).toBe(401);
      expect(keep).not.toHaveBeenCalled();
    });

    it('is kept also after a secret was supplied that has verified nothing: it can be a wrong one (svc-1006-04)', async () => {
      const { outcome, keep } = await send({ signingSecretSupplied: true, signingSecretProven: false }, { verification_token: token });
      expect(outcome).toEqual({ challenge: { status: 200, body: '{"status":"received"}' } });
      expect(keep).toHaveBeenCalledTimes(1);
    });

    it('is answered with 503 when it could not be kept, so that it is sent again', async () => {
      const { outcome } = await send({}, { verification_token: token }, { keep: jest.fn().mockRejectedValue(new Error('down')) });
      expect(outcome).toBe(503);
    });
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
    const result = await ingressRun(svc, baseArgs);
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
    const result = await ingressRun(svc, baseArgs);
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

    await ingressRun(svc, baseArgs);

    expect(verifyMock).toHaveBeenCalledWith(SignatureStrategyENUM.MONDAY_JWT, expect.objectContaining({ expectedAudience: `https://api.kineticflux.com/webhooks/flow-1/${TRIGGER_ID}` }));
  });

  it('never passes an empty audience — an empty string would silently disable the check', async () => {
    process.env.PUBLIC_BASE_URL = 'https://api.kineticflux.com';
    const verifyMock = jest.fn().mockReturnValue({ ok: true });
    const { svc } = svcForMonday(verifyMock);

    await ingressRun(svc, baseArgs);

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

    const err = await ingressRun(svc, baseArgs).catch((e: unknown) => e);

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

    await ingressRun(svc, baseArgs);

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

    const first = await ingressRun(svc, baseArgs);
    const second = await ingressRun(svc, baseArgs);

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
      // The DATABASE claim is the arbiter under test here, so the MED-3 replay
      // guard is made transparent: with it enabled the loser is short-circuited
      // before `claimAccepted` and this test would be measuring the other layer.
      // Both-layers-enabled concurrency is covered in the replay-guard block.
      replayGuard: alwaysFirstSeen(),
    });

    const first = ingressRun(svc, baseArgs);
    await started; // the first delivery is suspended INSIDE enqueue()

    // Negative control on the race: the first delivery must still be in flight
    // (no run id stamped yet) or this is not testing concurrency at all.
    let firstSettled = false;
    void first.then(() => (firstSettled = true));
    await Promise.resolve();
    expect(firstSettled).toBe(false);

    const lost = losesClaim(delivery, 1);
    const second = ingressRun(svc, baseArgs);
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
      // As above: this pins the database claim's arbitration, not the replay guard's.
      replayGuard: alwaysFirstSeen(),
    });

    const first = ingressRun(svc, baseArgs);
    await started;
    const lost = losesClaim(delivery, 2);
    const rest = [ingressRun(svc, baseArgs), ingressRun(svc, baseArgs)];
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

    const inFlight = ingressRun(svc, baseArgs);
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

    const first = ingressRun(svc, baseArgs);
    await started;

    const err = await ingressRun(svc, baseArgs).catch((e: unknown) => e);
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

    await ingressRun(svc, baseArgs);
    const result = await ingressRun(svc, { ...baseArgs, rawBody: Buffer.from(JSON.stringify({ hello: 'different' })) });

    expect(enqueueMock).toHaveBeenCalledTimes(2);
    expect(result.flowRunId).toBe('run-new');
  });

  it('same bodyHash OUTSIDE the dedup window — the database claim alone would reclaim and re-enqueue (pre-MED-3 behaviour)', async () => {
    // The unique index is not windowed, so before the claim the second delivery
    // enqueued a run and then lost its delivery row to a swallowed 23505. The
    // conditional DO UPDATE makes the stale claim reclaimable instead.
    //
    // This is ALSO the exact replay hole MED-3 named, which is why the guard is
    // stubbed out here (`alwaysFirstSeen`) rather than the test being deleted:
    // the database claim's reclaim semantics still need pinning, and this is now
    // reachable in production only while Redis is unavailable. The
    // guard-enabled behaviour is asserted in the replay-guard block below.
    const enqueueMock = jest.fn().mockResolvedValueOnce({ flowRunId: 'run-1', enqueuedAt: new Date(), status: 'QUEUED' }).mockResolvedValueOnce({ flowRunId: 'run-2', enqueuedAt: new Date(), status: 'QUEUED' });
    const { delivery, rows } = makeClaimTable();
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(TRIGGER_ROW) },
      enqueue: { enqueue: enqueueMock },
      delivery,
      replayGuard: alwaysFirstSeen(),
    });

    await ingressRun(svc, baseArgs);
    // Age the claim past the window (default 5 minutes).
    for (const row of rows.values()) row.receivedAt = new Date(Date.now() - 10 * 60_000);

    const result = await ingressRun(svc, baseArgs);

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

    await expect(ingressRun(svc, baseArgs)).rejects.toThrow('queue unavailable');
    expect(delivery.releaseClaim).toHaveBeenCalledTimes(1);

    const result = await ingressRun(svc, baseArgs);
    expect(result.flowRunId).toBe('run-2');
    expect(enqueueMock).toHaveBeenCalledTimes(2);
  });

  it('keeps the claim and answers with the run when it was committed but not queued — a retry would run it twice', async () => {
    const enqueueMock = jest.fn().mockRejectedValueOnce(new PostCommitEnqueueError('run-1', new Error('queue.add timed out')));
    const { delivery } = makeClaimTable();
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(TRIGGER_ROW) },
      enqueue: { enqueue: enqueueMock },
      delivery,
    });

    const first = await ingressRun(svc, baseArgs);
    const retry = await ingressRun(svc, baseArgs);

    expect(first).toMatchObject({ flowRunId: 'run-1', status: 'QUEUED' });
    expect(retry.flowRunId).toBe('run-1');
    expect(delivery.releaseClaim).not.toHaveBeenCalled();
    expect(enqueueMock).toHaveBeenCalledTimes(1);
  });

  it('records the failed enqueue on the claimed row (ERROR) rather than appending a second row', async () => {
    const { delivery } = makeClaimTable();
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(TRIGGER_ROW) },
      enqueue: { enqueue: jest.fn().mockRejectedValue(new Error('boom')) },
      delivery,
    });

    await ingressRun(svc, baseArgs).catch(() => {});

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

    await ingressRun(svc, baseArgs);
    await ingressRun(other.svc, { ...baseArgs, triggerId: 'trigger-2' });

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

    const result = await ingressRun(svc, baseArgs);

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

    await expect(ingressRun(svc, baseArgs)).rejects.toThrow();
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
    const err = await ingressRun(svc, baseArgs).catch((e: unknown) => e);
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
    await ingressRun(svc, baseArgs).catch(() => {});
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
    const err = await ingressRun(svc, baseArgs).catch((e: unknown) => e);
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
    const err = await ingressRun(svc, args).catch((e: unknown) => e);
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
    await ingressRun(svc, args).catch(() => {});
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
    await ingressRun(svc, args).catch(() => {});
    expect(delivery.record).toHaveBeenCalledWith(expect.objectContaining({ result: WebhookDeliveryResultENUM.BAD_REQUEST }));
  });

  it('accepts a valid JSON object body', async () => {
    const enqueueMock = jest.fn().mockResolvedValue({ flowRunId: 'run-1', enqueuedAt: new Date(), status: 'QUEUED' });
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(NONE_TRIGGER) },
      enqueue: { enqueue: enqueueMock },
    });
    const args = { ...baseArgs, rawBody: Buffer.from(JSON.stringify({ key: 'value' })) };
    const result = await ingressRun(svc, args);
    expect(result.status).toBe('QUEUED');
    expect(enqueueMock).toHaveBeenCalledTimes(1);
  });

  // ── The declared exception: vendors that batch (ARRAY_BODY_WEBHOOK_TRIGGERS)
  //
  // HubSpot POSTs a JSON array of events. Under the blanket W16 rule every
  // legitimate HubSpot delivery would verify its signature and then 400, so
  // the componentId is declared as array-carrying. These tests pin BOTH
  // halves — that the declared trigger gets its array through, and that the
  // rule is not thereby relaxed for anyone else.

  const HUBSPOT_TRIGGER = {
    ...NONE_TRIGGER,
    config: { signatureStrategy: SignatureStrategyENUM.NONE, componentId: 'hubspot.hubspot_events_trigger' },
  };

  it('accepts a top-level ARRAY body for a declared array-carrying trigger, and seeds it verbatim', async () => {
    const enqueueMock = jest.fn().mockResolvedValue({ flowRunId: 'run-1', enqueuedAt: new Date(), status: 'QUEUED' });
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(HUBSPOT_TRIGGER) },
      enqueue: { enqueue: enqueueMock },
    });
    const batch = [
      { subscriptionType: 'contact.creation', objectId: 1 },
      { subscriptionType: 'contact.deletion', objectId: 2 },
    ];

    const result = await ingressRun(svc, { ...baseArgs, rawBody: Buffer.from(JSON.stringify(batch)) });

    expect(result.status).toBe('QUEUED');
    const seeded = (enqueueMock.mock.calls as unknown as Array<[{ inputs: Record<string, { body: unknown }> }]>)[0][0].inputs['v-1'].body;
    // The trigger normalizes the batch; ingress must hand it over unflattened.
    expect(seeded).toEqual(batch);
  });

  it('still rejects a scalar body for that same trigger (the exception widens the SHAPE, not the rule)', async () => {
    const delivery = { record: jest.fn().mockResolvedValue(undefined) };
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(HUBSPOT_TRIGGER) },
      delivery,
      events: { sendMessage: jest.fn().mockResolvedValue(undefined) },
    });

    await ingressRun(svc, { ...baseArgs, rawBody: Buffer.from('42') }).catch(() => {});

    expect(delivery.record).toHaveBeenCalledWith(expect.objectContaining({ result: WebhookDeliveryResultENUM.BAD_REQUEST }));
  });

  it('keeps rejecting arrays for a trigger that is NOT declared array-carrying', async () => {
    const delivery = { record: jest.fn().mockResolvedValue(undefined) };
    const { svc } = makeSvc({
      triggersRead: {
        findOne: jest.fn().mockResolvedValue({ ...NONE_TRIGGER, config: { signatureStrategy: SignatureStrategyENUM.NONE, componentId: 'stripe.stripe_events_trigger' } }),
      },
      delivery,
      events: { sendMessage: jest.fn().mockResolvedValue(undefined) },
    });

    await ingressRun(svc, { ...baseArgs, rawBody: Buffer.from(JSON.stringify([{ type: 'charge.succeeded' }])) }).catch(() => {});

    expect(delivery.record).toHaveBeenCalledWith(expect.objectContaining({ result: WebhookDeliveryResultENUM.BAD_REQUEST }));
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
    await ingressRun(svc, args);

    const [seedArg] = enqueueMock.mock.calls[0] as [{ inputs: Record<string, { headers?: Record<string, string> }> }];
    const forwardedHeaders = seedArg.inputs['v-1']?.headers ?? {};
    expect(forwardedHeaders).not.toHaveProperty('x-api-key');
  });

  // ADP's is the same on every delivery of a project: who reads it in a run can pass for ADP elsewhere. (runner-212-03)
  it.each(['authorization', 'adpx-messageauthentication'])('strips %s from the enqueue seed headers', async (header) => {
    const enqueueMock = jest.fn().mockResolvedValue({ flowRunId: 'run-1', enqueuedAt: new Date(), status: 'QUEUED' });
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(NONE_TRIGGER) },
      enqueue: { enqueue: enqueueMock },
    });
    const args = {
      ...baseArgs,
      headers: { [header]: 'Bearer TOKEN_SECRET', 'content-type': 'application/json' },
    };
    await ingressRun(svc, args);

    const [seedArg] = enqueueMock.mock.calls[0] as [{ inputs: Record<string, { headers?: Record<string, string> }> }];
    const forwardedHeaders = seedArg.inputs['v-1']?.headers ?? {};
    expect(forwardedHeaders).not.toHaveProperty(header);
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
    await ingressRun(svc, args);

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
    await ingressRun(svc, args);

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
    await ingressRun(svc, args);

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
    await ingressRun(svc, args);

    const [seedArg] = enqueueMock.mock.calls[0] as [{ inputs: Record<string, { headers?: Record<string, string> }> }];
    const forwardedHeaders = seedArg.inputs['v-1']?.headers ?? {};
    expect(forwardedHeaders).toHaveProperty('content-type', 'application/json');
    expect(forwardedHeaders).toHaveProperty('user-agent', 'webhookbot/1.0');
    expect(forwardedHeaders).toHaveProperty('x-request-id', 'req-abc123');
    expect(forwardedHeaders).toHaveProperty('x-custom-app-header', 'some-value');
  });
});

// ---------------------------------------------------------------------------
// Endpoint-ownership challenge seam (challengeResponse)
// ---------------------------------------------------------------------------

/**
 * The two shipped responders are resolved by `config.componentId` through the
 * light `@kineticflux/runner/challenges` registry — NOT mocked here. Mocking it
 * would prove only that the wiring calls something; these tests run the real
 * zoom/monday responders so the bytes on the wire are the bytes the vendor
 * verifies.
 */
describe('WebhookIngressService — vendor endpoint-ownership challenge', () => {
  const ZOOM_SECRET = 'zoom-secret-token';

  const zoomTrigger = {
    triggerId: TRIGGER_ID,
    flowId: 'flow-1',
    organizationId: 'org-1',
    enabled: true,
    vertexId: 'v-1',
    config: { signatureStrategy: SignatureStrategyENUM.ZOOM_V0, componentId: 'zoom.zoom_events_trigger', signatureHeader: 'x-zm-signature', timestampHeader: 'x-zm-request-timestamp', secretProvenance: 'VENDOR_MINTED', signingSecretSupplied: true },
    signingSecretRefId: 'ref-1',
  };

  const mondayTrigger = {
    triggerId: TRIGGER_ID,
    flowId: 'flow-1',
    organizationId: 'org-1',
    enabled: true,
    vertexId: 'v-1',
    // VENDOR_MINTED with NO operator-supplied secret — the real state a trigger
    // is in when monday's create_webhook challenge arrives. The ordinary path
    // rejects that state 401 (`awaitsVendorSecret`), which is exactly why the
    // unsigned probe has to sit ahead of it.
    config: { signatureStrategy: SignatureStrategyENUM.MONDAY_JWT, componentId: 'monday.monday_webhook_trigger', signatureHeader: 'Authorization', timestampHeader: null, secretProvenance: 'VENDOR_MINTED' },
    signingSecretRefId: null,
  };

  const zoomSvc = (overrides: Record<string, unknown> = {}) =>
    makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(zoomTrigger) },
      secretRefsRead: { findOne: jest.fn().mockResolvedValue({ secretRefId: 'ref-1', organizationId: 'org-1' }) },
      secretRefService: { resolve: jest.fn().mockResolvedValue(ZOOM_SECRET) },
      ...overrides,
    });

  const zoomValidationBody = (plainToken: string): Buffer => Buffer.from(JSON.stringify({ event: 'endpoint.url_validation', payload: { plainToken } }));

  // ── Zoom: signed challenge ────────────────────────────────────────────────

  it('answers a verified Zoom endpoint.url_validation with the plainToken and its HMAC', async () => {
    const enqueueMock = jest.fn();
    const { svc } = zoomSvc({ enqueue: { enqueue: enqueueMock } });

    const result = await svc.ingress({ ...baseArgs, rawBody: zoomValidationBody('qgg8vlvZRS6UYooatFL8Aw') });

    expect(isWebhookChallengeResult(result)).toBe(true);
    if (!isWebhookChallengeResult(result)) throw new Error('unreachable');
    expect(result.challenge.status).toBe(200);
    const body = JSON.parse(result.challenge.body) as { plainToken: string; encryptedToken: string };
    expect(body.plainToken).toBe('qgg8vlvZRS6UYooatFL8Aw');
    expect(body.encryptedToken).toBe(createHmac('sha256', ZOOM_SECRET).update('qgg8vlvZRS6UYooatFL8Aw', 'utf8').digest('hex'));
    // A challenge is not a delivery: no run, and no dedup claim to strand.
    expect(enqueueMock).not.toHaveBeenCalled();
  });

  // ── CHALLENGE audit trail (ruling #15) ──────────────────────────────────

  it('writes a webhook_deliveries row with result=CHALLENGE for a verified Zoom challenge — no dedup claim taken', async () => {
    const { delivery } = makeClaimTable();
    const { svc } = zoomSvc({ delivery });

    await svc.ingress({ ...baseArgs, rawBody: zoomValidationBody('tok') });

    expect(delivery.record).toHaveBeenCalledTimes(1);
    expect(delivery.record).toHaveBeenCalledWith(
      expect.objectContaining({
        triggerId: TRIGGER_ID,
        flowId: 'flow-1',
        organizationId: 'org-1',
        result: WebhookDeliveryResultENUM.CHALLENGE,
        flowRunId: null,
        status: 200,
      }),
    );
    // Nothing secret persisted: neither the plainToken nor the HMAC'd echo body.
    const recorded = (delivery.record.mock.calls as unknown as Array<[{ errorMessage: string | null; sigHeader: string | null }]>)[0][0];
    expect(recorded.errorMessage).toBeNull();
    expect(JSON.stringify(recorded)).not.toContain(ZOOM_SECRET);
    // The claim trio is the dedup arbiter — a challenge must never reach it.
    expect(delivery.claimAccepted).not.toHaveBeenCalled();
    expect(delivery.attachRunToClaim).not.toHaveBeenCalled();
    expect(delivery.releaseClaim).not.toHaveBeenCalled();
  });

  it('rejects a Zoom validation request whose signature does not verify (401, no echo)', async () => {
    const { svc } = zoomSvc({ signatures: { verify: jest.fn().mockReturnValue({ ok: false, reason: 'SIGNATURE_INVALID' }) } });

    const err: unknown = await svc.ingress({ ...baseArgs, rawBody: zoomValidationBody('tok') }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(UnauthorizedException);
  });

  it('rejects a Zoom validation request outside the replay window (401, no echo)', async () => {
    const { svc } = zoomSvc({ signatures: { verify: jest.fn().mockReturnValue({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' }) } });

    const err: unknown = await svc.ingress({ ...baseArgs, rawBody: zoomValidationBody('tok') }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(UnauthorizedException);
  });

  it('consults the Zoom responder only AFTER signature verification', async () => {
    const verify = jest.fn().mockReturnValue({ ok: true });
    const { svc } = zoomSvc({ signatures: { verify } });

    await svc.ingress({ ...baseArgs, rawBody: zoomValidationBody('tok') });

    // The ordering claim, asserted rather than assumed: verification ran, and
    // it ran against this very request's raw bytes.
    expect(verify).toHaveBeenCalledTimes(1);
    const [, verifyArgs] = verify.mock.calls[0] as [SignatureStrategyENUM, { rawBody: Buffer; secret: string }];
    expect(verifyArgs.rawBody.toString('utf8')).toContain('endpoint.url_validation');
    expect(verifyArgs.secret).toBe(ZOOM_SECRET);
  });

  it('does NOT answer an ordinary Zoom event delivery — it enqueues a run as before', async () => {
    const enqueueMock = jest.fn().mockResolvedValue({ flowRunId: 'run-1', enqueuedAt: new Date(), status: 'QUEUED' });
    const { svc } = zoomSvc({ enqueue: { enqueue: enqueueMock } });

    const result = await ingressRun(svc, { ...baseArgs, rawBody: Buffer.from(JSON.stringify({ event: 'meeting.started', payload: { object: { id: 1 } } })) });

    expect(result.flowRunId).toBe('run-1');
    expect(enqueueMock).toHaveBeenCalledTimes(1);
  });

  it('rejects a Zoom validation request when the trigger is disabled (401, no echo)', async () => {
    const { svc } = zoomSvc({ triggersRead: { findOne: jest.fn().mockResolvedValue({ ...zoomTrigger, enabled: false }) } });

    const err: unknown = await svc.ingress({ ...baseArgs, rawBody: zoomValidationBody('tok') }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(UnauthorizedException);
  });

  // ── monday: unsigned challenge ────────────────────────────────────────────

  const mondaySvc = (overrides: Record<string, unknown> = {}) =>
    makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(mondayTrigger) },
      ...overrides,
    });

  it('echoes a monday create_webhook challenge verbatim without any signature', async () => {
    const enqueueMock = jest.fn();
    const verify = jest.fn();
    const { svc } = mondaySvc({ enqueue: { enqueue: enqueueMock }, signatures: { verify } });

    const result = await svc.ingress({ ...baseArgs, rawBody: Buffer.from(JSON.stringify({ challenge: 'abc-123' })) });

    expect(isWebhookChallengeResult(result)).toBe(true);
    if (!isWebhookChallengeResult(result)) throw new Error('unreachable');
    expect(result.challenge.status).toBe(200);
    expect(result.challenge.body).toBe('{"challenge":"abc-123"}');
    // No secret resolved, no signature attempted, no run enqueued.
    expect(verify).not.toHaveBeenCalled();
    expect(enqueueMock).not.toHaveBeenCalled();
  });

  it('answers no unsigned challenge that is larger than a challenge can be', async () => {
    const { svc } = mondaySvc({ signatures: { verify: jest.fn().mockRejectedValue(new Error('not signed')) } });
    const rawBody = Buffer.from(JSON.stringify({ challenge: 'abc-123' }).padEnd(17_000));
    await expect(svc.ingress({ ...baseArgs, rawBody })).rejects.toThrow();
  });

  it('writes a webhook_deliveries row with result=CHALLENGE for a monday unsigned challenge — no dedup claim taken', async () => {
    const { delivery } = makeClaimTable();
    const { svc } = mondaySvc({ delivery });

    await svc.ingress({ ...baseArgs, rawBody: Buffer.from(JSON.stringify({ challenge: 'abc-123' })) });

    expect(delivery.record).toHaveBeenCalledTimes(1);
    expect(delivery.record).toHaveBeenCalledWith(
      expect.objectContaining({
        triggerId: TRIGGER_ID,
        flowId: 'flow-1',
        organizationId: 'org-1',
        result: WebhookDeliveryResultENUM.CHALLENGE,
        flowRunId: null,
        status: 200,
      }),
    );
    expect(delivery.claimAccepted).not.toHaveBeenCalled();
    expect(delivery.attachRunToClaim).not.toHaveBeenCalled();
    expect(delivery.releaseClaim).not.toHaveBeenCalled();
  });

  // Negative control (constraint: "real delivery afterwards still dedups
  // correctly"). Proves the challenge write path genuinely never touches the
  // claim table — not just that its own request skips it, but that a REAL
  // delivery sent right after, on the same trigger and the same svc instance
  // (so it shares the same claim-table state), claims and dedups exactly as
  // if no challenge had ever happened.
  it('a real delivery after a challenge still claims + dedups normally — the challenge never touched the arbiter', async () => {
    const { delivery } = makeClaimTable();
    const enqueueMock = jest.fn().mockResolvedValue({ flowRunId: 'run-1', enqueuedAt: new Date(), status: 'QUEUED' });
    const { svc } = zoomSvc({ delivery, enqueue: { enqueue: enqueueMock } });

    // The challenge — must not touch the claim table.
    await svc.ingress({ ...baseArgs, rawBody: zoomValidationBody('tok') });
    expect(delivery.claimAccepted).not.toHaveBeenCalled();

    // An ordinary Zoom event delivery right after, on the same trigger.
    const eventBody = Buffer.from(JSON.stringify({ event: 'meeting.started', payload: { object: { id: 1 } } }));
    const result = await ingressRun(svc, { ...baseArgs, rawBody: eventBody });
    expect(result.flowRunId).toBe('run-1');
    expect(delivery.claimAccepted).toHaveBeenCalledTimes(1);
    expect(delivery.attachRunToClaim).toHaveBeenCalledTimes(1);

    // A retry of that SAME real delivery still dedups and still reports the
    // original run. Since MED-3 the replay guard is the layer that catches it —
    // it runs ahead of the database claim, so `claimAccepted` is not re-entered.
    // What this test is really pinning is unchanged: the challenge left no claim
    // behind, and the ordinary delivery's dedup still works around it.
    enqueueMock.mockClear();
    const dupResult = await ingressRun(svc, { ...baseArgs, rawBody: eventBody });
    expect(dupResult.flowRunId).toBe('run-1');
    expect(delivery.claimAccepted).toHaveBeenCalledTimes(1);
    expect(enqueueMock).not.toHaveBeenCalled();
  });

  it('never resolves the signing secret on the unsigned challenge path', async () => {
    const resolve = jest.fn();
    const { svc } = mondaySvc({ secretRefService: { resolve } });

    await svc.ingress({ ...baseArgs, rawBody: Buffer.from(JSON.stringify({ challenge: 'abc-123' })) });

    expect(resolve).not.toHaveBeenCalled();
  });

  it.each([
    ['a body carrying extra fields', { challenge: 'abc', event: { type: 'create_pulse' } }],
    ['an over-long challenge', { challenge: 'a'.repeat(513) }],
    ['a non-string challenge', { challenge: { nested: 1 } }],
    ['an ordinary monday delivery', { event: { type: 'create_pulse', boardId: 1 } }],
  ])('does NOT echo %s — it falls through to the ordinary 401 path', async (_label, payload) => {
    const { svc } = mondaySvc();

    const err: unknown = await svc.ingress({ ...baseArgs, rawBody: Buffer.from(JSON.stringify(payload)) }).catch((e: unknown) => e);

    // The trigger awaits its vendor-minted secret, so the ordinary path rejects
    // 401 — which is the point: nothing that is not the exact challenge shape
    // gets an answer from the unauthenticated branch.
    expect(err).toBeInstanceOf(UnauthorizedException);
  });

  it('does not echo for a DISABLED monday trigger', async () => {
    const { svc } = mondaySvc({ triggersRead: { findOne: jest.fn().mockResolvedValue({ ...mondayTrigger, enabled: false }) } });

    const err: unknown = await svc.ingress({ ...baseArgs, rawBody: Buffer.from(JSON.stringify({ challenge: 'abc-123' })) }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(UnauthorizedException);
  });

  it('does not echo for an UNPUBLISHED monday trigger', async () => {
    const { svc } = mondaySvc({ flowsRead: { findOne: jest.fn().mockResolvedValue({ flowId: 'flow-1', standardFields: { deletedDate: null }, publishedVersionId: null }) } });

    const err: unknown = await svc.ingress({ ...baseArgs, rawBody: Buffer.from(JSON.stringify({ challenge: 'abc-123' })) }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(UnauthorizedException);
  });

  it('does not echo for a body over the per-trigger size cap — rejects with the oracle-closed uniform 401 (F1)', async () => {
    const { svc } = mondaySvc({ triggersRead: { findOne: jest.fn().mockResolvedValue({ ...mondayTrigger, config: { ...mondayTrigger.config, maxBodyBytes: 8 } }) } });

    const err: unknown = await svc.ingress({ ...baseArgs, rawBody: Buffer.from(JSON.stringify({ challenge: 'abc-123' })) }).catch((e: unknown) => e);

    // F1: an oversize body is rejected with a uniform 401 (not a distinguishable
    // 413) so it cannot be told apart from any other unauthenticated failure.
    expect(err).toBeInstanceOf(UnauthorizedException);
    expect((err as UnauthorizedException).getStatus()).toBe(401);
  });

  // ── Negative control: every other trigger keeps the unchanged 202 ─────────

  it('leaves a trigger with NO challengeResponse on the unchanged 202 envelope', async () => {
    const enqueueMock = jest.fn().mockResolvedValue({ flowRunId: 'run-1', enqueuedAt: new Date('2026-08-03T00:00:00.000Z'), status: 'QUEUED' });
    const { svc } = makeSvc({
      // A connector webhook trigger that declares no hook — the shape all 16
      // other triggers are in. Its componentId resolves to no responder.
      triggersRead: { findOne: jest.fn().mockResolvedValue({ ...makeHappyTrigger(), config: { signatureStrategy: SignatureStrategyENUM.NONE, componentId: 'stripe.stripe_events_trigger' } }) },
      enqueue: { enqueue: enqueueMock },
    });

    const result = await ingressRun(svc, { ...baseArgs, rawBody: Buffer.from(JSON.stringify({ challenge: 'abc-123' })) });

    // Even a body that WOULD be a monday challenge is enqueued as an ordinary
    // delivery, because the responder is resolved per componentId.
    expect(result.flowRunId).toBe('run-1');
    expect(result.status).toBe('QUEUED');
    expect(result.enqueuedAt).toBe('2026-08-03T00:00:00.000Z');
    expect(result.links.self).toBe(`/webhooks/flow-1/${TRIGGER_ID}/runs/run-1`);
    expect(enqueueMock).toHaveBeenCalledTimes(1);
  });

  it('leaves a generic webhook trigger (no componentId at all) on the unchanged 202 envelope', async () => {
    const enqueueMock = jest.fn().mockResolvedValue({ flowRunId: 'run-1', enqueuedAt: new Date(), status: 'QUEUED' });
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(makeHappyTrigger()) },
      enqueue: { enqueue: enqueueMock },
    });

    const result = await ingressRun(svc, { ...baseArgs, rawBody: Buffer.from(JSON.stringify({ challenge: 'abc-123' })) });

    expect(result.flowRunId).toBe('run-1');
    expect(enqueueMock).toHaveBeenCalledTimes(1);
  });
});

describe('WebhookIngressService — oversize body is the oracle-closed uniform 401 (F1 / audit I4-W10)', () => {
  // A body between the per-trigger cap and the express global webhook limit used
  // to 413 for a live PUBLISHED trigger but 401 for a non-existent / deleted /
  // unpublished one — a liveness oracle against the uniform-401 anti-enumeration
  // posture (I4/W10). The fix answers a uniform 401 for the oversize case too,
  // while KEEPING the early rejection (DoS defense: no signature/Vault/enqueue
  // work on an oversize body) and the operator-facing PAYLOAD_TOO_LARGE row.

  // A tiny per-trigger cap makes any ordinary test body "oversize" without
  // allocating megabytes — the check compares byte length against this cap.
  function smallCapTrigger() {
    return { ...makeHappyTrigger(), config: { signatureStrategy: SignatureStrategyENUM.NONE, maxBodyBytes: 4 } };
  }
  const OVERSIZE = Buffer.from(JSON.stringify({ some: 'payload well over four bytes' }));

  it('a live PUBLISHED trigger returns 401 for an oversize body (was 413)', async () => {
    const { svc } = makeSvc({ triggersRead: { findOne: jest.fn().mockResolvedValue(smallCapTrigger()) } });
    const err = await svc.ingress({ ...baseArgs, rawBody: OVERSIZE }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnauthorizedException);
    expect((err as UnauthorizedException).getStatus()).toBe(401);
  });

  it('ORACLE CLOSED: a live published trigger and a non-existent trigger return the SAME status + body for an oversize body', async () => {
    // Live published trigger, oversize body.
    const live = makeSvc({ triggersRead: { findOne: jest.fn().mockResolvedValue(smallCapTrigger()) } });
    const liveErr = await live.svc.ingress({ ...baseArgs, rawBody: OVERSIZE }).catch((e: unknown) => e);

    // Non-existent trigger, SAME oversize body.
    const missing = makeSvc({ triggersRead: { findOne: jest.fn().mockResolvedValue(null) } });
    const missingErr = await missing.svc.ingress({ ...baseArgs, rawBody: OVERSIZE }).catch((e: unknown) => e);

    expect(liveErr).toBeInstanceOf(UnauthorizedException);
    expect(missingErr).toBeInstanceOf(UnauthorizedException);
    expect((liveErr as UnauthorizedException).getStatus()).toBe((missingErr as UnauthorizedException).getStatus());
    // The caller-visible body is identical too — no liveness signal leaks.
    expect((liveErr as UnauthorizedException).getResponse()).toEqual((missingErr as UnauthorizedException).getResponse());
  });

  it('DoS defense preserved: the oversize path rejects BEFORE signature verify / Vault resolve / enqueue', async () => {
    const verify = jest.fn().mockReturnValue({ ok: true });
    const resolve = jest.fn().mockResolvedValue('secret');
    const enqueue = jest.fn().mockResolvedValue({ flowRunId: 'run-1', enqueuedAt: new Date(), status: 'QUEUED' });
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(smallCapTrigger()) },
      secretRefService: { resolve },
      signatures: { verify },
      enqueue: { enqueue },
    });
    await svc.ingress({ ...baseArgs, rawBody: OVERSIZE }).catch(() => {});
    expect(verify).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('still records PAYLOAD_TOO_LARGE / status 413 in the delivery log (operator grep-ability) despite the 401 wire response', async () => {
    const delivery = { record: jest.fn().mockResolvedValue(undefined) };
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(smallCapTrigger()) },
      delivery,
    });
    await svc.ingress({ ...baseArgs, rawBody: OVERSIZE }).catch(() => {});
    expect(delivery.record).toHaveBeenCalledWith(expect.objectContaining({ verified: false, result: WebhookDeliveryResultENUM.PAYLOAD_TOO_LARGE, status: 413 }));
  });

  describe('from a sender that has the secret (svc-1025-01)', () => {
    const send = async ({ enabled = true, ok = true, resolve = () => Promise.resolve('secret'), config = {} }: { enabled?: boolean; ok?: boolean; resolve?: () => Promise<string>; config?: object } = {}) => {
      const delivery = { record: jest.fn().mockResolvedValue(undefined) };
      const enqueue = jest.fn();
      const { svc } = makeSvc({
        triggersRead: { findOne: jest.fn().mockResolvedValue({ ...makeHappyTrigger(), enabled, signingSecretRefId: 'sr-ok', config: { signatureStrategy: SignatureStrategyENUM.HMAC_SHA256, maxBodyBytes: 4, ...config } }) },
        secretRefsRead: { findOne: jest.fn().mockResolvedValue({ secretRefId: 'sr-ok' }) },
        secretRefService: { resolve: jest.fn(resolve) },
        signatures: { verify: jest.fn().mockReturnValue(ok ? { ok } : { ok, reason: 'SIGNATURE_MISMATCH' }) },
        enqueue: { enqueue },
        delivery,
      });
      const err: unknown = await svc.ingress({ ...baseArgs, rawBody: OVERSIZE }).catch((e: unknown) => e);
      expect(enqueue).not.toHaveBeenCalled();
      expect(delivery.record).toHaveBeenCalledTimes(1);
      expect(delivery.record).toHaveBeenCalledWith(expect.objectContaining({ verified: (err as HttpException).getStatus() === 413, result: WebhookDeliveryResultENUM.PAYLOAD_TOO_LARGE, status: 413 }));
      return (err as HttpException).getStatus();
    };

    it('says that the body is too large', async () => expect(await send()).toBe(413));
    it.each<[string, Parameters<typeof send>[0]]>([
      ['a wrong signature', { ok: false }],
      ['a trigger that is switched off', { enabled: false }],
      ['a Vault that is down', { resolve: () => Promise.reject(new Error('down')) }],
      ['a trigger without a signature', { config: { signatureStrategy: SignatureStrategyENUM.NONE } }],
    ])('but not for %s', async (_name, how) => expect(await send(how)).toBe(401));
  });

  it('a normal-sized body is unaffected — it proceeds to enqueue', async () => {
    const enqueue = jest.fn().mockResolvedValue({ flowRunId: 'run-1', enqueuedAt: new Date(), status: 'QUEUED' });
    const { svc } = makeSvc({
      // Default cap (1MB from DEFAULT_WEBHOOK_TRIGGER_CONFIG); baseArgs body is a few bytes.
      triggersRead: { findOne: jest.fn().mockResolvedValue(makeHappyTrigger()) },
      enqueue: { enqueue },
    });
    const result = await ingressRun(svc, baseArgs);
    expect(result.status).toBe('QUEUED');
    expect(enqueue).toHaveBeenCalledTimes(1);
  });
});

describe('WebhookIngressService — Vault resolve failure is ERROR/500 (F2)', () => {
  function secretTrigger() {
    return {
      triggerId: TRIGGER_ID,
      flowId: 'flow-1',
      organizationId: 'org-1',
      enabled: true,
      vertexId: 'v-1',
      config: { signatureStrategy: SignatureStrategyENUM.HMAC_SHA256 },
      signingSecretRefId: 'sr-ok',
    };
  }

  it('when secretRefService.resolve REJECTS (Vault down), records a distinct ERROR/500 row and throws InternalServerErrorException', async () => {
    const verify = jest.fn().mockReturnValue({ ok: true });
    const enqueue = jest.fn();
    const delivery = { record: jest.fn().mockResolvedValue(undefined) };
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(secretTrigger()) },
      secretRefsRead: { findOne: jest.fn().mockResolvedValue({ secretRefId: 'sr-ok', vaultPath: 'kf/data/x' }) },
      secretRefService: { resolve: jest.fn().mockRejectedValue(new Error('vault unreachable')) },
      signatures: { verify },
      enqueue: { enqueue },
      delivery,
    });

    const err = await svc.ingress(baseArgs).catch((e: unknown) => e);

    // The distinct ERROR/500 delivery row (NOT SIGNATURE_INVALID) is written...
    expect(delivery.record).toHaveBeenCalledWith(expect.objectContaining({ result: WebhookDeliveryResultENUM.ERROR, status: 500 }));
    const recorded = (delivery.record.mock.calls as unknown as Array<[{ errorMessage: string }]>)[0][0];
    expect(recorded.errorMessage).toContain('resolve trigger signing secret');
    // ...and the InternalServerErrorException propagates with status 500 — never
    // verifying against a partial secret, never enqueuing.
    expect(err).toBeInstanceOf(InternalServerErrorException);
    expect((err as InternalServerErrorException).getStatus()).toBe(500);
    expect(verify).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });
});

describe('WebhookIngressService — lastTriggeredAt update is org-scoped (F3)', () => {
  it('scopes the triggers.update WHERE clause by organizationId (belt-and-braces org convention)', async () => {
    const update = jest.fn().mockResolvedValue(undefined);
    const enqueue = jest.fn().mockResolvedValue({ flowRunId: 'run-1', enqueuedAt: new Date(), status: 'QUEUED' });
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(makeHappyTrigger()) },
      triggers: { update },
      enqueue: { enqueue },
    });

    await ingressRun(svc, baseArgs);

    // The load-bearing F3 assertion is the org predicate in the update criteria
    // (first arg); the payload (second arg) is asserted loosely as anything.
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ triggerId: TRIGGER_ID, organizationId: 'org-1' }), expect.anything());
    const [criteria, patch] = (update.mock.calls as unknown as Array<[Record<string, unknown>, { lastTriggeredAt?: unknown }]>)[0];
    expect(criteria.organizationId).toBe('org-1');
    expect(patch.lastTriggeredAt).toBeInstanceOf(Date);
  });
});

describe('WebhookIngressService — what tells one delivery from another', () => {
  const row = (config: object) => ({ ...makeHappyTrigger(), config, signingSecretRefId: 'sr-1' });
  const make = (config: object, more: Parameters<typeof makeSvc>[0] = {}) => {
    let runs = 0;
    const enqueue = jest.fn(() => Promise.resolve({ flowRunId: `run-${(runs += 1)}`, enqueuedAt: new Date(), status: 'QUEUED' }));
    const table = makeClaimTable();
    const step = { id: 'v-1', data: config };
    const made = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(row(config)) },
      flowVersionsRead: { findOne: jest.fn().mockResolvedValue({ flowVersionId: 'fv-1', data: { nodes: [step] } }) },
      secretRefsRead: { findOne: jest.fn().mockResolvedValue({ secretRefId: 'sr-1', vaultPath: 'kf/data/x' }) },
      secretRefService: { resolve: jest.fn().mockResolvedValue('secret') },
      enqueue: { enqueue },
      delivery: table.delivery,
      ...more,
    });
    const send = async (more: Partial<WebhookIngressArgs> = {}) => (await ingressRun(made.svc, { ...baseArgs, ...more })).flowRunId;
    const age = () => table.rows.forEach((claim) => (claim.receivedAt = new Date(Date.now() - 6 * 60_000)));
    return { ...made, send, age, rows: table.rows, enqueue };
  };
  const shopify = { signatureStrategy: SignatureStrategyENUM.SHOPIFY_HMAC, signatureHeader: 'X-Shopify-Hmac-Sha256', componentId: 'shopify.shopify_events_trigger' };
  const apiKey = { signatureStrategy: SignatureStrategyENUM.API_KEY, signatureHeader: 'X-Api-Key' };
  const hmac = { signatureStrategy: SignatureStrategyENUM.HMAC_SHA256, signatureHeader: 'X-Kf-Signature' };

  it('the same body with another query is another call, where nobody signs the body (svc-119-02)', async () => {
    const { send } = make(apiKey);
    expect([await send({ query: { env: 'staging' } }), await send({ query: { env: 'prod' } }), await send({ query: { env: 'prod' } })]).toEqual(['run-1', 'run-2', 'run-2']);
  });

  it('a signed body sent again with another query is a repeat: the query is not signed', async () => {
    const { send } = make(hmac);
    expect([await send({ query: { a: '1' } }), await send({ query: { a: '2' } })]).toEqual(['run-1', 'run-1']);
  });

  it('Shopify sends one order for several topics; types that it does not know count as one (svc-119-02)', async () => {
    const { send } = make(shopify);
    const topic = (type: string) => send({ headers: { 'x-shopify-topic': type } });
    expect([await topic('orders/create'), await topic('orders/paid'), await topic('orders/paid'), await topic('made/up'), await topic('made/up2')]).toEqual(['run-1', 'run-2', 'run-2', 'run-3', 'run-3']);
  });

  it('a call with a key and always the same body runs again after the window of the database (svc-119-03)', async () => {
    const { send, age, replayGuard } = make(apiKey);
    expect([await send(), await send()]).toEqual(['run-1', 'run-1']);
    age();
    expect(await send()).toBe('run-2');
    expect(replayGuard.claim).not.toHaveBeenCalled();
  });

  it('a delivery whose run is made is accepted, also if the time of it cannot be stored (svc-118-01, svc-119-01)', async () => {
    const { send, rows, replayGuard } = make(hmac, { triggers: { update: jest.fn().mockRejectedValue(new Error('connection lost')) } });
    expect(await send()).toBe('run-1');
    expect([...rows.values()]).toMatchObject([{ flowRunId: 'run-1' }]);
    expect(replayGuard.commit).toHaveBeenCalledWith(expect.anything(), 'run-1', expect.any(Date));
  });

  it('keeps a secret and a time in headers of other names out of the inputs of the run (svc-118-02)', async () => {
    const gitlab = make({ ...apiKey, signatureHeader: 'X-Gitlab-Token', timestampHeader: 'X-Sent-At' });
    await gitlab.send({ headers: { 'x-gitlab-token': 'secret', 'x-sent-at': '1', 'x-gitlab-event': 'Push Hook' } });
    const [[{ inputs }]] = gitlab.enqueue.mock.calls as unknown as Array<[{ inputs: Record<string, { headers: object }> }]>;
    expect(inputs['v-1'].headers).toEqual({ 'x-gitlab-event': 'Push Hook' });
  });
});

describe('WebhookIngressService — duplicate-delivery envelope reports the prior run’s REAL current status (F4)', () => {
  const TRIGGER_ROW = {
    triggerId: 'trigger-1',
    flowId: 'flow-1',
    organizationId: 'org-1',
    enabled: true,
    vertexId: 'v-1',
    config: { signatureStrategy: SignatureStrategyENUM.NONE },
    signingSecretRefId: null,
  };

  it('a duplicate reports RUNNING when the prior run has advanced within the dedup window (not a hardcoded QUEUED)', async () => {
    const enqueueMock = jest.fn().mockResolvedValue({ flowRunId: 'run-1', enqueuedAt: new Date(), status: 'QUEUED' });
    const { delivery } = makeClaimTable();
    // The prior run has since advanced to RUNNING within the dedup window.
    const flowRunsRead = { findOne: jest.fn().mockResolvedValue({ flowRunId: 'run-1', status: RunStatusENUM.RUNNING }) };
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(TRIGGER_ROW) },
      enqueue: { enqueue: enqueueMock },
      flowRunsRead,
      delivery,
    });

    await ingressRun(svc, baseArgs); // wins the claim, enqueues run-1
    const dup = await ingressRun(svc, baseArgs); // loses the claim → duplicate path

    expect(enqueueMock).toHaveBeenCalledTimes(1);
    expect(dup.flowRunId).toBe('run-1');
    expect(dup.status).toBe(RunStatusENUM.RUNNING);
    // The status lookup is org-scoped to the resolved trigger's org.
    const findOneArg = (flowRunsRead.findOne.mock.calls as unknown as Array<[{ where?: { flowRunId?: string; organizationId?: string } }]>)[0][0];
    expect(findOneArg.where?.flowRunId).toBe('run-1');
    expect(findOneArg.where?.organizationId).toBe('org-1');
  });

  it('falls back to QUEUED when the prior run is not visible on the replica yet (lag on a just-created run)', async () => {
    const enqueueMock = jest.fn().mockResolvedValue({ flowRunId: 'run-1', enqueuedAt: new Date(), status: 'QUEUED' });
    const { delivery } = makeClaimTable();
    const flowRunsRead = { findOne: jest.fn().mockResolvedValue(null) };
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(TRIGGER_ROW) },
      enqueue: { enqueue: enqueueMock },
      flowRunsRead,
      delivery,
    });

    await ingressRun(svc, baseArgs);
    const dup = await ingressRun(svc, baseArgs);

    expect(dup.flowRunId).toBe('run-1');
    expect(dup.status).toBe(RunStatusENUM.QUEUED);
  });
});

/**
 * MED-3 (2026-08-03 trigger-workstream security review) — cross-vendor replay
 * guard at the ingress chokepoint.
 *
 * The gap: `webhook_deliveries`' `(triggerId, bodyHash)` claim is bounded by
 * DEDUP_WINDOW_MS (5 min), so a captured `(body, signature)` pair replayed at
 * ≥5-minute intervals enqueued a brand-new run every time — indefinitely, for
 * the eight vendors that gate on no timestamp at all.
 *
 * Every suppression assertion here is paired with a "stripped guard" control
 * that reruns the same scenario against `alwaysFirstSeen()` and asserts the OLD
 * behaviour, so none of them can pass vacuously if the guard stops being wired
 * into `ingress()`.
 */
describe('WebhookIngressService — replay guard (MED-3)', () => {
  const TRIGGER_ROW = {
    triggerId: 'trigger-1',
    flowId: 'flow-1',
    organizationId: 'org-1',
    enabled: true,
    vertexId: 'v-1',
    // Shopify: the worst case in the finding — a signature that is a pure
    // function of the body, so a captured pair stays valid forever, and no
    // timestamp is signed for a strategy-level window to bound it.
    config: { signatureStrategy: SignatureStrategyENUM.SHOPIFY_HMAC, signatureHeader: 'X-Shopify-Hmac-Sha256', replayWindowSeconds: 300, componentId: 'shopify.shopify_events_trigger' },
    signingSecretRefId: 'sr-shopify',
  };

  function makeReplaySvc(overrides: { replayGuard?: unknown; enqueue?: jest.Mock; delivery?: unknown; rows?: Map<string, AcceptedClaimRow> } = {}) {
    const enqueueMock = overrides.enqueue ?? jest.fn().mockResolvedValueOnce({ flowRunId: 'run-1', enqueuedAt: new Date(), status: 'QUEUED' }).mockResolvedValueOnce({ flowRunId: 'run-2', enqueuedAt: new Date(), status: 'QUEUED' });
    const table = makeClaimTable();
    const built = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(TRIGGER_ROW) },
      secretRefsRead: { findOne: jest.fn().mockResolvedValue({ secretRefId: 'sr-shopify', vaultPath: 'kf/data/x' }) },
      secretRefService: { resolve: jest.fn().mockResolvedValue('shopify-app-client-secret') },
      signatures: { verify: jest.fn().mockReturnValue({ ok: true }) },
      enqueue: { enqueue: enqueueMock },
      delivery: overrides.delivery ?? table.delivery,
      ...(overrides.replayGuard ? { replayGuard: overrides.replayGuard } : {}),
    });
    return { ...built, enqueueMock, rows: table.rows };
  }

  /** Push every live database claim past DEDUP_WINDOW_MS so only the guard is left. */
  function ageClaimsPastDedupWindow(rows: Map<string, AcceptedClaimRow>): void {
    for (const row of rows.values()) row.receivedAt = new Date(Date.now() - 10 * 60_000);
  }

  it('a byte-exact replay past the database dedup window enqueues NO second run', async () => {
    const { svc, enqueueMock, rows } = makeReplaySvc();

    const first = await ingressRun(svc, baseArgs);
    ageClaimsPastDedupWindow(rows);
    const replay = await ingressRun(svc, baseArgs);

    expect(enqueueMock).toHaveBeenCalledTimes(1);
    // Answered with the ORIGINAL run, not a new one and not a 401.
    expect(replay.flowRunId).toBe(first.flowRunId);
    expect(replay.flowRunId).toBe('run-1');
  });

  it('STRIPPED-GUARD CONTROL: the same scenario re-enqueues without the guard, so the assertion above is not vacuous', async () => {
    const { svc, enqueueMock, rows } = makeReplaySvc({ replayGuard: alwaysFirstSeen() });

    await ingressRun(svc, baseArgs);
    ageClaimsPastDedupWindow(rows);
    const replay = await ingressRun(svc, baseArgs);

    expect(enqueueMock).toHaveBeenCalledTimes(2);
    expect(replay.flowRunId).toBe('run-2');
  });

  // whi-2: a replay-within-window that RETURNS the prior run (202) is a DUPLICATE,
  // not a rejection. The old code wrote a REPLAY_WINDOW_EXPIRED row AND emitted
  // `webhook.rejected` before answering 202 — but inboundRollup.probe.ts counts
  // every non-ACCEPTED/non-CHALLENGE row as "rejected", so a delivery the sender
  // saw as 202-ACCEPTED was miscounted as a rejection. It must now behave exactly
  // like the sibling DB-claim-loss duplicate path: no rejection row, no event.
  it('a replay that returns the prior run (202) is a duplicate, not a rejection — no REPLAY_WINDOW_EXPIRED row, no webhook.rejected event', async () => {
    const { delivery } = makeClaimTable();
    const { svc, rows, events } = makeReplaySvc({ delivery });

    const first = await ingressRun(svc, baseArgs);
    ageClaimsPastDedupWindow(rows);
    const replay = await ingressRun(svc, baseArgs);

    // The sender got a 202 pointing at the ORIGINAL run, not a new one and not a 401.
    expect(replay.flowRunId).toBe(first.flowRunId);
    expect(replay.flowRunId).toBe('run-1');

    // No rejection-counted row for the suppressed replay (inboundRollup would
    // otherwise tally it as a rejection).
    const recordedResults = (delivery.record.mock.calls as unknown as Array<[{ result: WebhookDeliveryResultENUM }]>).map((c) => c[0].result);
    expect(recordedResults).not.toContain(WebhookDeliveryResultENUM.REPLAY_WINDOW_EXPIRED);

    // No `webhook.rejected` event for a 202-accepted duplicate.
    const rejectedEvents = (events.sendMessage.mock.calls as unknown as Array<[string, unknown]>).filter(([name]) => name === 'webhook.rejected');
    expect(rejectedEvents).toHaveLength(0);
  });

  // whi-2 consistency: the sibling DB-claim-loss duplicate (a re-delivery WITHIN
  // the dedup window, so the Redis guard says FIRST_SEEN but the DB claim is lost)
  // ALSO returns 202 with no rejection row and no event. The two in-window
  // duplicate-suppression paths must behave identically for events/metrics.
  it('the DB-claim-loss duplicate path matches the replay path — 202, no rejection row, no webhook.rejected event', async () => {
    const { delivery } = makeClaimTable();
    const enqueueMock = jest.fn().mockResolvedValue({ flowRunId: 'run-1', enqueuedAt: new Date(), status: 'QUEUED' });
    const { svc, events } = makeReplaySvc({ delivery, enqueue: enqueueMock, replayGuard: alwaysFirstSeen() });

    const first = await ingressRun(svc, baseArgs);
    const dup = await ingressRun(svc, baseArgs); // loses the DB claim inside the window

    expect(dup.flowRunId).toBe(first.flowRunId);
    expect(enqueueMock).toHaveBeenCalledTimes(1);
    const recordedResults = (delivery.record.mock.calls as unknown as Array<[{ result: WebhookDeliveryResultENUM }]>).map((c) => c[0].result);
    expect(recordedResults).not.toContain(WebhookDeliveryResultENUM.REPLAY_WINDOW_EXPIRED);
    const rejectedEvents = (events.sendMessage.mock.calls as unknown as Array<[string, unknown]>).filter(([name]) => name === 'webhook.rejected');
    expect(rejectedEvents).toHaveLength(0);
  });

  // Negative control for whi-2: a GENUINE signature reject (non-202) still writes
  // its row AND emits `webhook.rejected`, so the change dropped the row/event ONLY
  // for the 202-accepted duplicate — not for real rejections.
  it('a genuine signature reject still records the row AND emits webhook.rejected', async () => {
    const { delivery } = makeClaimTable();
    const events = { sendMessage: jest.fn().mockResolvedValue(undefined) };
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(TRIGGER_ROW) },
      secretRefsRead: { findOne: jest.fn().mockResolvedValue({ secretRefId: 'sr-shopify', vaultPath: 'kf/data/x' }) },
      secretRefService: { resolve: jest.fn().mockResolvedValue('shopify-app-client-secret') },
      signatures: { verify: jest.fn().mockReturnValue({ ok: false, reason: 'SIGNATURE_INVALID' }) },
      delivery,
      events,
    });

    await expect(ingressRun(svc, baseArgs)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(delivery.record).toHaveBeenCalledWith(expect.objectContaining({ result: WebhookDeliveryResultENUM.SIGNATURE_INVALID }));
    expect(events.sendMessage).toHaveBeenCalledWith('webhook.rejected', expect.objectContaining({ result: WebhookDeliveryResultENUM.SIGNATURE_INVALID }));
  });

  it('two attempts of ADP at one event without a message id start one run (svc-1025-01)', async () => {
    const { delivery } = makeClaimTable();
    const enqueue = jest.fn().mockResolvedValueOnce({ flowRunId: 'run-1', enqueuedAt: new Date(), status: 'QUEUED' }).mockResolvedValueOnce({ flowRunId: 'run-2', enqueuedAt: new Date(), status: 'QUEUED' });
    const config = { ...TRIGGER_ROW.config, signatureStrategy: SignatureStrategyENUM.ADP_SHARED_SECRET, componentId: 'adp.adp_trigger' };
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue({ ...TRIGGER_ROW, config }) },
      secretRefsRead: { findOne: jest.fn().mockResolvedValue({ secretRefId: 'sr' }) },
      secretRefService: { resolve: jest.fn().mockResolvedValue('secret') },
      signatures: { verify: jest.fn().mockReturnValue({ ok: true }) },
      flowVersionsRead: { findOne: jest.fn().mockResolvedValue({ flowVersionId: 'fv-1', data: { nodes: [{ id: 'v-1', data: { componentId: 'adp.adp_trigger', event_types: ['New Hire'] } }] } }) },
      enqueue: { enqueue },
      delivery,
    });
    const send = (attempts: number, workerId = 'w1') => svc.ingress({ ...baseArgs, rawBody: Buffer.from(JSON.stringify({ meta: { attempts }, events: [{ eventNameCode: { codeValue: 'worker.hire' }, data: { workerId } }] })) });
    await send(1);
    await send(2);
    expect(enqueue).toHaveBeenCalledTimes(1);
    await send(1, 'w2');
    expect(enqueue).toHaveBeenCalledTimes(2);
  });

  it('a DIFFERENT body from the same trigger is a different identity and still runs', async () => {
    const { svc, enqueueMock, rows } = makeReplaySvc();

    await ingressRun(svc, baseArgs);
    ageClaimsPastDedupWindow(rows);
    const other = await ingressRun(svc, { ...baseArgs, rawBody: Buffer.from(JSON.stringify({ hello: 'different' })) });

    expect(enqueueMock).toHaveBeenCalledTimes(2);
    expect(other.flowRunId).toBe('run-2');
  });

  it('the identity is scoped per trigger — the same body on another trigger is not suppressed', async () => {
    // One shared guard store across two services, exactly as one Redis is shared
    // across svc replicas. A guard keyed on bodyHash alone would suppress here.
    const shared = makeReplayStore().replayGuard;
    const enqueueA = jest.fn().mockResolvedValue({ flowRunId: 'run-a', enqueuedAt: new Date(), status: 'QUEUED' });
    const enqueueB = jest.fn().mockResolvedValue({ flowRunId: 'run-b', enqueuedAt: new Date(), status: 'QUEUED' });
    const a = makeReplaySvc({ replayGuard: shared, enqueue: enqueueA });
    const other = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue({ ...TRIGGER_ROW, triggerId: 'trigger-2' }) },
      secretRefsRead: { findOne: jest.fn().mockResolvedValue({ secretRefId: 'sr-shopify', vaultPath: 'kf/data/x' }) },
      secretRefService: { resolve: jest.fn().mockResolvedValue('shopify-app-client-secret') },
      signatures: { verify: jest.fn().mockReturnValue({ ok: true }) },
      enqueue: { enqueue: enqueueB },
      replayGuard: shared,
    });

    await ingressRun(a.svc, baseArgs);
    const second = await ingressRun(other.svc, { ...baseArgs, triggerId: 'trigger-2' });

    expect(enqueueA).toHaveBeenCalledTimes(1);
    expect(enqueueB).toHaveBeenCalledTimes(1);
    expect(second.flowRunId).toBe('run-b');
  });

  it('the identity TTL is never shorter than the trigger’s signature timestamp tolerance', async () => {
    // What makes replay protection airtight for the timestamp-gated vendors:
    // outside the tolerance the strategy rejects, inside it the guard does.
    const { svc, replayGuard } = makeReplaySvc();
    await ingressRun(svc, baseArgs);

    expect(replayGuard.claim).toHaveBeenCalledWith(expect.objectContaining({ triggerId: 'trigger-1', replayWindowSeconds: 300 }));
    const handle = (await (replayGuard.claim.mock.results[0].value as Promise<WebhookReplayClaim>)) as { outcome: 'FIRST_SEEN'; handle: WebhookReplayHandle };
    expect(handle.handle.ttlMs).toBeGreaterThanOrEqual(300 * 1000);
  });

  it('degrades to the database claim alone when Redis is unreachable — a blip must not 500 the delivery', async () => {
    const guard = degradedGuard();
    const { svc, enqueueMock } = makeReplaySvc({ replayGuard: guard });

    const first = await ingressRun(svc, baseArgs);

    expect(first.flowRunId).toBe('run-1');
    expect(guard.claim).toHaveBeenCalledTimes(1);
    // The timed-out claim may still be applied when Redis recovers, so it is
    // settled like any other: with the run here, released on a failure below.
    expect(guard.commit).toHaveBeenCalledWith({ key: 'k', ttlMs: 900_000 }, 'run-1', expect.any(Date));
    expect(guard.release).not.toHaveBeenCalled();
    expect(enqueueMock).toHaveBeenCalledTimes(1);
  });

  it('a degraded duplicate leaves the marker alone — it probably belongs to the delivery that ran', async () => {
    const guard = degradedGuard();
    const { svc, enqueueMock } = makeReplaySvc({ replayGuard: guard });
    await ingressRun(svc, baseArgs);
    await ingressRun(svc, baseArgs);
    expect(enqueueMock).toHaveBeenCalledTimes(1);
    expect(guard.release).not.toHaveBeenCalled();
  });

  it('a degraded claim is released when the enqueue fails — applied late, it would suppress the retry', async () => {
    const guard = degradedGuard();
    const { svc } = makeReplaySvc({ replayGuard: guard, enqueue: jest.fn().mockRejectedValue(new Error('db down')) });
    await expect(ingressRun(svc, baseArgs)).rejects.toThrow('db down');
    expect(guard.release).toHaveBeenCalledWith({ key: 'k', ttlMs: 900_000 });
  });

  it('a failed enqueue releases the identity so the sender’s retry is NOT suppressed', async () => {
    // Mirrors SVC-BUG-302 for the guard: holding an identity for a run that
    // never existed would drop that body for the whole TTL.
    const enqueueMock = jest.fn().mockRejectedValueOnce(new Error('queue unavailable')).mockResolvedValueOnce({ flowRunId: 'run-2', enqueuedAt: new Date(), status: 'QUEUED' });
    const { svc, replayGuard } = makeReplaySvc({ enqueue: enqueueMock });

    await expect(ingressRun(svc, baseArgs)).rejects.toThrow('queue unavailable');
    expect(replayGuard.release).toHaveBeenCalledTimes(1);

    const retry = await ingressRun(svc, baseArgs);
    expect(retry.flowRunId).toBe('run-2');
    expect(enqueueMock).toHaveBeenCalledTimes(2);
  });

  it('two concurrent deliveries of the same body produce exactly one run', async () => {
    const enqueueMock = jest.fn().mockResolvedValue({ flowRunId: 'run-1', enqueuedAt: new Date(), status: 'QUEUED' });
    const { svc } = makeReplaySvc({ enqueue: enqueueMock });

    const [a, b] = await Promise.all([ingressRun(svc, baseArgs), ingressRun(svc, baseArgs).catch((e: unknown) => e)]);

    expect(enqueueMock).toHaveBeenCalledTimes(1);
    expect(a.flowRunId).toBe('run-1');
    // The loser either sees the winner's run id (202) or reports the in-flight
    // conflict (409); it never enqueues.
    if (b instanceof ConflictException) expect(b.getStatus()).toBe(409);
    else expect((b as WebhookIngressResult).flowRunId).toBe('run-1');
  });

  it('runs only AFTER signature verification — an unsigned forgery never reaches the guard', async () => {
    // Otherwise an unauthenticated caller could both fill Redis and poison an
    // identity it does not hold the secret for.
    const guard = makeReplayStore().replayGuard;
    const { svc } = makeSvc({
      triggersRead: { findOne: jest.fn().mockResolvedValue(TRIGGER_ROW) },
      secretRefsRead: { findOne: jest.fn().mockResolvedValue({ secretRefId: 'sr-shopify', vaultPath: 'kf/data/x' }) },
      secretRefService: { resolve: jest.fn().mockResolvedValue('shopify-app-client-secret') },
      signatures: { verify: jest.fn().mockReturnValue({ ok: false, reason: 'SIGNATURE_INVALID' }) },
      replayGuard: guard,
    });

    await expect(ingressRun(svc, baseArgs)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(guard.claim).not.toHaveBeenCalled();
  });
});
