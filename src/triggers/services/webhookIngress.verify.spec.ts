import { UnauthorizedException } from '@nestjs/common';
import { Flow, FlowRun, FlowVersion, SecretRef, Trigger, WebhookDeliveryResultENUM } from '@kineticflux/shared-dto';
import type { Repository } from 'typeorm';
import { MIN_VERIFY_TOKEN_LENGTH, VERIFY_TOKEN_CONFIG_KEY } from '@kineticflux/shared-dto/challenges';
import { WebhookIngressService, type WebhookVerifyArgs } from './webhookIngress.service.js';
import type { VaultClient } from '../../secretRefs/services/vault.client.js';
import type { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import type { RunsEnqueueService } from '../../runs/services/runsEnqueue.service.js';
import type { TriggerSignatureService } from './triggerSignature.service.js';
import type { WebhookDeliveryService } from './webhookDelivery.service.js';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { WebhookReplayGuardService } from './webhookReplayGuard.service.js';

/**
 * The GET endpoint-verification arm.
 *
 * Its own file rather than an addition to `webhookIngress.service.spec.ts`
 * because three workers are editing that file this wave; a new file merges
 * where an edited one conflicts.
 *
 * Written as a security spec: the arm answers an UNAUTHENTICATED caller with
 * bytes that caller supplied, so most of what follows is negative controls,
 * each paired with a positive control differing in one field so nothing here
 * can pass vacuously.
 */

const TOKEN = 'kf-verify-9f2a7c41';
const CHALLENGE = '1158201444';
const WHATSAPP_COMPONENT_ID = 'whatsapp.whatsapp_messages_trigger';

const baseArgs: WebhookVerifyArgs = {
  flowId: 'flow-1',
  triggerId: 'trigger-1',
  query: { 'hub.mode': 'subscribe', 'hub.verify_token': TOKEN, 'hub.challenge': CHALLENGE },
  headers: {},
  sourceIp: '1.2.3.4',
  userAgent: 'facebookplatform/1.0',
};

function makeTrigger(overrides: Record<string, unknown> = {}) {
  return {
    triggerId: 'trigger-1',
    flowId: 'flow-1',
    organizationId: 'org-1',
    enabled: true,
    vertexId: 'v-1',
    config: { componentId: WHATSAPP_COMPONENT_ID },
    signingSecretRefId: 'secret-ref-1',
    ...overrides,
  };
}

/** The published graph, with the token the author entered on the trigger's node. */
function publishedWith(verifyToken?: string) {
  return { findOne: jest.fn().mockResolvedValue({ flowVersionId: 'fv-1', data: { nodes: [{ id: 'v-1', data: { [VERIFY_TOKEN_CONFIG_KEY]: verifyToken } }] } }) };
}

function makeSvc(overrides: Partial<{ triggersRead: unknown; flowsRead: unknown; flowVersionsRead: unknown; secretRefsRead: unknown; secretRefService: unknown; vault: unknown; delivery: unknown }> = {}) {
  const triggersRead = overrides.triggersRead ?? { findOne: jest.fn().mockResolvedValue(makeTrigger()) };
  const flowsRead = overrides.flowsRead ?? { findOne: jest.fn().mockResolvedValue({ flowId: 'flow-1', standardFields: { deletedDate: null }, publishedVersionId: 'fv-1' }) };
  const flowVersionsRead = overrides.flowVersionsRead ?? publishedWith(TOKEN);
  const secretRefsRead = overrides.secretRefsRead ?? { findOne: jest.fn() };
  const secretRefService = overrides.secretRefService ?? { resolve: jest.fn() };
  const vault = overrides.vault ?? { read: jest.fn() };
  const replayGuard = { claim: jest.fn(), release: jest.fn() };
  const delivery = overrides.delivery ?? { record: jest.fn().mockResolvedValue(undefined), claimAccepted: jest.fn(), findAcceptedClaim: jest.fn(), attachRunToClaim: jest.fn(), releaseClaim: jest.fn() };

  return {
    svc: new WebhookIngressService(
      triggersRead as unknown as Repository<Trigger>,
      { update: jest.fn() } as unknown as Repository<Trigger>,
      secretRefsRead as unknown as Repository<SecretRef>,
      flowsRead as unknown as Repository<Flow>,
      flowVersionsRead as unknown as Repository<FlowVersion>,
      { findOne: jest.fn() } as unknown as Repository<FlowRun>,
      vault as unknown as VaultClient,
      secretRefService as unknown as SecretRefService,
      { enqueue: jest.fn() } as unknown as RunsEnqueueService,
      { verify: jest.fn() } as unknown as TriggerSignatureService,
      delivery as unknown as WebhookDeliveryService,
      { sendMessage: jest.fn() } as unknown as KFEventEmitterV2,
      // MED-3's replay guard. `verify()` never reaches it — a GET carries no
      // body to build a delivery identity from — but it is passed explicitly
      // rather than left undefined by omission, so a future verify() that DID
      // reach for it would fail on a mock call instead of a null dereference.
      replayGuard as unknown as WebhookReplayGuardService,
      {} as never,
      {} as never,
    ),
    replayGuard,
    triggersRead: triggersRead as { findOne: jest.Mock },
    flowsRead: flowsRead as { findOne: jest.Mock },
    flowVersionsRead: flowVersionsRead as { findOne: jest.Mock },
    secretRefsRead: secretRefsRead as { findOne: jest.Mock },
    secretRefService: secretRefService as { resolve: jest.Mock },
    vault: vault as { read: jest.Mock },
    delivery: delivery as { record: jest.Mock },
  };
}

describe('verify() — the happy path', () => {
  it('echoes the challenge verbatim as text/plain', async () => {
    const { svc } = makeSvc();
    await expect(svc.verify(baseArgs)).resolves.toEqual({
      verification: { status: 200, body: CHALLENGE, contentType: 'text/plain; charset=utf-8' },
    });
  });

  // Meta compares the RESPONSE BYTES to the nonce it sent, so a JSON-quoted
  // body fails verification with no diagnosable signal on either side.
  it('does not JSON-encode the body', async () => {
    const { svc } = makeSvc();
    const result = await svc.verify(baseArgs);
    expect(result.verification.body).toBe(CHALLENGE);
    expect(result.verification.contentType).not.toContain('json');
  });

  it('writes a CHALLENGE delivery row so the handshake is auditable', async () => {
    const { svc, delivery } = makeSvc();
    await svc.verify(baseArgs);
    expect(delivery.record).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-1',
        triggerId: 'trigger-1',
        flowId: 'flow-1',
        flowRunId: null,
        result: WebhookDeliveryResultENUM.CHALLENGE,
        status: 200,
      }),
    );
  });

  // The whole reason the token is config and not a secret ref: Meta puts it in
  // a query string. Touching Vault here would both leak-adjacent and turn an
  // unauthenticated GET flood into a secret-resolution amplifier.
  it('NEVER resolves a signing secret', async () => {
    const { svc, secretRefsRead, secretRefService, vault } = makeSvc();
    await svc.verify(baseArgs);
    expect(secretRefsRead.findOne).not.toHaveBeenCalled();
    expect(secretRefService.resolve).not.toHaveBeenCalled();
    expect(vault.read).not.toHaveBeenCalled();
  });

  it('never persists the raw query or the token in the delivery row', async () => {
    const { svc, delivery } = makeSvc();
    await svc.verify(baseArgs);
    expect(JSON.stringify(delivery.record.mock.calls[0])).not.toContain(TOKEN);
  });

  // MED-3's guard claims a delivery IDENTITY derived from the body. A GET has
  // no body, and verification is answered repeatedly by design (Meta re-verifies
  // whenever the callback URL is re-saved) — so claiming here would either
  // suppress a legitimate re-verification or fill the guard's store with
  // handshake rows. Asserted rather than left implicit: it is the kind of thing
  // a future refactor "tidies up" by moving the claim earlier.
  it('never claims a replay identity — the handshake is not a delivery', async () => {
    const { svc, replayGuard } = makeSvc();
    await svc.verify(baseArgs);
    expect(replayGuard.claim).not.toHaveBeenCalled();
    expect(replayGuard.release).not.toHaveBeenCalled();
  });
});

describe('verify() — the four shared preamble gates', () => {
  // Each of these is the SAME gate the POST arm applies, in the same order, via
  // the extracted resolveTriggerForRequest. A GET arm that skipped any of them
  // would be a way to probe for live triggers that the POST arm closes.
  it('rejects an unknown trigger with the uniform 401', async () => {
    const { svc, delivery } = makeSvc({ triggersRead: { findOne: jest.fn().mockResolvedValue(null) } });
    await expect(svc.verify(baseArgs)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(delivery.record).toHaveBeenCalledWith(expect.objectContaining({ result: WebhookDeliveryResultENUM.NOT_FOUND, status: 404 }));
  });

  it('rejects a trigger whose flowId does not match the URL', async () => {
    const { svc } = makeSvc({ triggersRead: { findOne: jest.fn().mockResolvedValue(makeTrigger({ flowId: 'other-flow' })) } });
    await expect(svc.verify(baseArgs)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects a soft-deleted flow', async () => {
    const { svc, delivery } = makeSvc({
      flowsRead: { findOne: jest.fn().mockResolvedValue({ flowId: 'flow-1', standardFields: { deletedDate: new Date() }, publishedVersionId: 'fv-1' }) },
    });
    await expect(svc.verify(baseArgs)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(delivery.record).toHaveBeenCalledWith(expect.objectContaining({ result: WebhookDeliveryResultENUM.FLOW_DELETED, status: 410 }));
  });

  // This is the gate operators actually hit: Meta reports it as an opaque
  // "callback URL or verify token couldn't be validated", which is why the
  // trigger's verifyToken field says to publish first.
  it('rejects an UNPUBLISHED trigger — verification requires a published flow', async () => {
    const { svc, delivery } = makeSvc({ flowsRead: { findOne: jest.fn().mockResolvedValue({ flowId: 'flow-1', standardFields: { deletedDate: null }, publishedVersionId: null }) } });
    await expect(svc.verify(baseArgs)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(delivery.record).toHaveBeenCalledWith(expect.objectContaining({ result: WebhookDeliveryResultENUM.TRIGGER_UNPUBLISHED }));
  });

  it('rejects a trigger whose vertex is absent from the published version', async () => {
    const { svc } = makeSvc({ flowVersionsRead: { findOne: jest.fn().mockResolvedValue({ flowVersionId: 'fv-1', data: { nodes: [{ id: 'someone-else' }] } }) } });
    await expect(svc.verify(baseArgs)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  // Answering would let a vendor create a LIVE subscription against a trigger
  // the operator has deliberately switched off.
  it('refuses to verify a disabled trigger', async () => {
    const { svc } = makeSvc({ triggersRead: { findOne: jest.fn().mockResolvedValue(makeTrigger({ enabled: false })) } });
    await expect(svc.verify(baseArgs)).rejects.toBeInstanceOf(UnauthorizedException);
  });
});

describe('verify() — opt-in only', () => {
  // The negative control for the whole catalogue: 18 other webhook triggers
  // must not gain a reflecting GET endpoint because this arm exists.
  it.each([
    ['a trigger with no componentId', {}],
    ['stripe', { componentId: 'stripe.stripe_events_trigger' }],
    ['zoom (POST challenge seam, not this one)', { componentId: 'zoom.zoom_events_trigger' }],
    ['the generic webhook trigger', { componentId: 'generic.webhook_trigger' }],
    ['a non-string componentId', { componentId: 42 }],
  ])('rejects %s even with a perfectly-formed handshake', async (_label, config) => {
    const { svc } = makeSvc({ triggersRead: { findOne: jest.fn().mockResolvedValue(makeTrigger({ config: { ...config, [VERIFY_TOKEN_CONFIG_KEY]: TOKEN } })) } });
    await expect(svc.verify(baseArgs)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('records the refusal so an operator can see the request arrived', async () => {
    const { svc, delivery } = makeSvc({ triggersRead: { findOne: jest.fn().mockResolvedValue(makeTrigger({ config: { componentId: 'stripe.stripe_events_trigger' } })) } });
    await svc.verify(baseArgs).catch(() => undefined);
    expect(delivery.record).toHaveBeenCalledWith(expect.objectContaining({ result: WebhookDeliveryResultENUM.SIGNATURE_INVALID, status: 401 }));
  });
});

describe('verify() — token gate', () => {
  // Each row is a COMPLETE query, so nothing depends on merge order or on a
  // conditional delete — the previous shape of this test hid which key was
  // actually absent.
  it.each<[string, Record<string, string>]>([
    ['a wrong token', { 'hub.mode': 'subscribe', 'hub.verify_token': 'not-the-token', 'hub.challenge': CHALLENGE }],
    ['a prefix of the token', { 'hub.mode': 'subscribe', 'hub.verify_token': TOKEN.slice(0, -1), 'hub.challenge': CHALLENGE }],
    ['the token plus a suffix', { 'hub.mode': 'subscribe', 'hub.verify_token': `${TOKEN}x`, 'hub.challenge': CHALLENGE }],
    ['no token at all', { 'hub.mode': 'subscribe', 'hub.challenge': CHALLENGE }],
    ['no challenge at all', { 'hub.mode': 'subscribe', 'hub.verify_token': TOKEN }],
    ['no mode at all', { 'hub.verify_token': TOKEN, 'hub.challenge': CHALLENGE }],
    ['an unsubscribe mode', { 'hub.mode': 'unsubscribe', 'hub.verify_token': TOKEN, 'hub.challenge': CHALLENGE }],
    ['an empty challenge', { 'hub.mode': 'subscribe', 'hub.verify_token': TOKEN, 'hub.challenge': '' }],
    ['a challenge with a newline', { 'hub.mode': 'subscribe', 'hub.verify_token': TOKEN, 'hub.challenge': 'abc\r\nX-Injected: 1' }],
    ['an empty query', {}],
  ])('rejects %s with the uniform 401', async (_label, query) => {
    const { svc } = makeSvc();
    await expect(svc.verify({ ...baseArgs, query })).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects a trigger whose published vertex has no token', async () => {
    const { svc } = makeSvc({ flowVersionsRead: publishedWith() });
    await expect(svc.verify(baseArgs)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects a configured token below the shared minimum length', async () => {
    const short = 'a'.repeat(MIN_VERIFY_TOKEN_LENGTH - 1);
    const { svc } = makeSvc({ flowVersionsRead: publishedWith(short) });
    await expect(svc.verify({ ...baseArgs, query: { ...baseArgs.query, 'hub.verify_token': short } })).rejects.toBeInstanceOf(UnauthorizedException);
  });

  // Negative control for the block above: the same shape at the minimum length
  // IS answered, so none of those rejections is passing because the arm always
  // throws.
  it('accepts a configured token at exactly the minimum length', async () => {
    const ok = 'a'.repeat(MIN_VERIFY_TOKEN_LENGTH);
    const { svc } = makeSvc({ flowVersionsRead: publishedWith(ok) });
    await expect(svc.verify({ ...baseArgs, query: { ...baseArgs.query, 'hub.verify_token': ok } })).resolves.toMatchObject({ verification: { status: 200, body: CHALLENGE } });
  });

  // svc-114-02: rows made before the fix still hold the token of their first save.
  it('honours the published token, not an older copy on the trigger row', async () => {
    const old = 'kf-verify-older-token';
    const triggersRead = { findOne: jest.fn().mockResolvedValue(makeTrigger({ config: { componentId: WHATSAPP_COMPONENT_ID, [VERIFY_TOKEN_CONFIG_KEY]: old } })) };

    await expect(makeSvc({ triggersRead }).svc.verify(baseArgs)).resolves.toMatchObject({ verification: { status: 200, body: CHALLENGE } });
    const withOld = { ...baseArgs, query: { ...baseArgs.query, 'hub.verify_token': old } };
    await expect(makeSvc({ triggersRead }).svc.verify(withOld)).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(makeSvc({ triggersRead, flowVersionsRead: publishedWith() }).svc.verify(withOld)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('trims a token pasted with a trailing newline', async () => {
    await expect(makeSvc({ flowVersionsRead: publishedWith(`  ${TOKEN}\n`) }).svc.verify(baseArgs)).resolves.toMatchObject({ verification: { status: 200 } });
  });

  it('never leaks the supplied or configured token into the rejection audit row', async () => {
    const { svc, delivery } = makeSvc();
    await svc.verify({ ...baseArgs, query: { ...baseArgs.query, 'hub.verify_token': 'attacker-guess-value' } }).catch(() => undefined);
    const serialized = JSON.stringify(delivery.record.mock.calls);
    expect(serialized).not.toContain(TOKEN);
    expect(serialized).not.toContain('attacker-guess-value');
  });
});

describe('verify() — whi-1: disabled vs bad-token cause discrimination', () => {
  // The POST ingress() arm records a distinct TRIGGER_DISABLED/410 row for a
  // switched-off trigger. Folding `trigger.enabled` into the verifier ternary made
  // this GET arm record SIGNATURE_INVALID for the SAME state — steering an operator
  // grepping the delivery log to chase token config instead of the disabled flag.
  // A disabled — but opt-in and correctly-tokened — trigger must record
  // TRIGGER_DISABLED, mirroring the POST arm, while still answering the uniform 401.
  it('records TRIGGER_DISABLED (status 410) for a disabled opt-in, correctly-tokened trigger — not SIGNATURE_INVALID', async () => {
    const { svc, delivery } = makeSvc({ triggersRead: { findOne: jest.fn().mockResolvedValue(makeTrigger({ enabled: false })) } });
    await expect(svc.verify(baseArgs)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(delivery.record).toHaveBeenCalledWith(expect.objectContaining({ result: WebhookDeliveryResultENUM.TRIGGER_DISABLED, status: 410 }));
    // ...and NEVER the misleading SIGNATURE_INVALID row that hid the disabled flag.
    const results = (delivery.record.mock.calls as unknown as Array<[{ result: WebhookDeliveryResultENUM }]>).map((c) => c[0].result);
    expect(results).not.toContain(WebhookDeliveryResultENUM.SIGNATURE_INVALID);
  });

  // Positive discrimination control: an ENABLED trigger whose token does not check
  // out still records SIGNATURE_INVALID, so the split above is not just relabelling
  // every rejection on the route.
  it('still records SIGNATURE_INVALID (status 401) for an ENABLED trigger with a bad token', async () => {
    const { svc, delivery } = makeSvc();
    await expect(svc.verify({ ...baseArgs, query: { ...baseArgs.query, 'hub.verify_token': 'wrong-token-value' } })).rejects.toBeInstanceOf(UnauthorizedException);
    expect(delivery.record).toHaveBeenCalledWith(expect.objectContaining({ result: WebhookDeliveryResultENUM.SIGNATURE_INVALID, status: 401 }));
    const results = (delivery.record.mock.calls as unknown as Array<[{ result: WebhookDeliveryResultENUM }]>).map((c) => c[0].result);
    expect(results).not.toContain(WebhookDeliveryResultENUM.TRIGGER_DISABLED);
  });
});

describe('verify() — audit-log discrimination', () => {
  // The delivery log keeps the truthful status so operators can grep it, while
  // the wire response is uniformly 401 — the same split the POST arm uses.
  it('records distinct results for distinct causes while answering identically', async () => {
    const cases: Array<[Partial<Record<string, unknown>>, WebhookDeliveryResultENUM]> = [
      [{ triggersRead: { findOne: jest.fn().mockResolvedValue(null) } }, WebhookDeliveryResultENUM.NOT_FOUND],
      [{ flowsRead: { findOne: jest.fn().mockResolvedValue({ flowId: 'flow-1', standardFields: { deletedDate: new Date() }, publishedVersionId: 'fv-1' }) } }, WebhookDeliveryResultENUM.FLOW_DELETED],
      [{ flowsRead: { findOne: jest.fn().mockResolvedValue({ flowId: 'flow-1', standardFields: { deletedDate: null }, publishedVersionId: null }) } }, WebhookDeliveryResultENUM.TRIGGER_UNPUBLISHED],
    ];

    for (const [override, expected] of cases) {
      const { svc, delivery } = makeSvc(override);
      const err: unknown = await svc.verify(baseArgs).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UnauthorizedException);
      expect((err as UnauthorizedException).getResponse()).toEqual({ error: 'unauthorized' });
      expect(delivery.record).toHaveBeenCalledWith(expect.objectContaining({ result: expected }));
    }
  });
});
