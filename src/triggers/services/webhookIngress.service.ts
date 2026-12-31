import { BadRequestException, ConflictException, HttpException, Injectable, InternalServerErrorException, Logger, PayloadTooLargeException, ServiceUnavailableException, UnauthorizedException, UnprocessableEntityException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DEFAULT_WEBHOOK_TRIGGER_CONFIG, Flow, FlowRun, FlowVersion, RunStatusENUM, RunTriggerENUM, SecretRef, SignatureStrategyENUM, Trigger, WebhookDeliveryResultENUM, type FlowGraph, type WebhookTriggerConfig } from '@kineticflux/shared-dto';
import { createHash } from 'node:crypto';
import { Repository } from 'typeorm';
import { challengeResponderFor, verificationResponderFor, type ChallengeResponderSpec } from '@kineticflux/shared-dto/challenges';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { redactSignatureHeader } from '../../shared/webhook.util.js';
import { VaultClient } from '../../secretRefs/services/vault.client.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { RunAlreadyExistsError } from '../../runs/exceptions/runAlreadyExists.exception.js';
import { PostCommitEnqueueError } from '../../runs/exceptions/postCommitEnqueue.exception.js';
import { RunsEnqueueService } from '../../runs/services/runsEnqueue.service.js';
import { allowsArrayBody, awaitsVendorSecret, SIGNING_SECRET_PROVEN_KEY, takesHandshake, eventTypeOf, handshakeTokenOf, normalizeVerifyToken, triggerAcceptsEvent, unsignedEventTypeOf, VERIFY_TOKEN_KEY } from './connectorWebhookTriggers.js';
import { adpEventCount, isUnreadableEvent, vendorAnswerOf } from './vendorAnswer.js';
import { bodyHashWithoutAttempt, vendorEventIdOf } from './vendorEventId.js';
import { webhookIngressUrl } from './webhookIngressUrl.js';
import { TriggerSignatureService } from './triggerSignature.service.js';
import { WebhookIgnoredEvents } from './webhookIgnoredEvents.service.js';
import { WebhookDeliveryService, type AcceptedClaimRow, type WebhookDeliveryClaim } from './webhookDelivery.service.js';
import { WebhookHandshakeService } from './webhookHandshake.service.js';
import { WebhookReplayGuardService, type WebhookReplayHandle } from './webhookReplayGuard.service.js';
import { KFMetrics } from '../../shared/metrics/kfMetrics.js';
import { WEBHOOK_DEDUP_WINDOW_MS } from './webhookReplay.constants.js';
import { liveGraph } from '../../flows/liveGraph.js';

/** Small awaitable delay for the in-flight-duplicate poll (SVC-BUG-251). */
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export interface WebhookIngressArgs {
  flowId: string;
  triggerId: string;
  rawBody: Buffer;
  headers: Record<string, string>;
  query: Record<string, string>;
  sourceIp: string | null;
  userAgent: string | null;
}

export interface WebhookIngressResult {
  flowRunId: string;
  organizationId: string;
  flowId: string;
  triggerId: string;
  status: RunStatusENUM;
  enqueuedAt: string; // ISO-8601
  links: {
    self: string;
    status: string;
  };
}

/**
 * The alternative outcome of `ingress()`: a vendor endpoint-ownership challenge
 * was recognized, so the controller answers this status/body verbatim (as
 * `application/json`) INSTEAD of the 202 envelope, and NO run is enqueued.
 *
 * Modelled as a distinct result shape rather than a thrown exception because it
 * is a success, not an error — an exception would route through
 * `GlobalExceptionFilter` and lose the exact bytes the vendor's verifier reads.
 */
export interface WebhookChallengeResult {
  challenge: { status: number; body: string };
}

/** A verified event of a type that the trigger does not accept: it is recorded, and no run starts. */
export interface WebhookIgnoredResult {
  ignored: true;
}

/** The event is taken care of, and its vendor wants to read this instead of what we answer others. */
export interface WebhookVendorAnswerResult {
  vendorAnswer: { status: number; body: object };
}

export type WebhookResult = WebhookIngressResult | WebhookChallengeResult | WebhookIgnoredResult | WebhookVendorAnswerResult;

export function isWebhookVendorAnswerResult(result: WebhookResult): result is WebhookVendorAnswerResult {
  return 'vendorAnswer' in result;
}

/** Only for an event that needs not come again. */
function answered(componentId: unknown, result: WebhookIngressResult | WebhookIgnoredResult): WebhookResult {
  const body = vendorAnswerOf(componentId);
  return body ? { vendorAnswer: { status: 'ignored' in result ? 200 : 202, body } } : result;
}

export function isWebhookChallengeResult(result: WebhookResult): result is WebhookChallengeResult {
  return 'challenge' in result;
}

export function isWebhookIgnoredResult(result: WebhookResult): result is WebhookIgnoredResult {
  return 'ignored' in result;
}

/** What the GET verification arm needs. No body — the handshake is entirely in the query. */
export interface WebhookVerifyArgs {
  flowId: string;
  triggerId: string;
  /** Query parameters, keys verbatim as sent (Meta uses dotted keys like `hub.mode`). */
  query: Record<string, string>;
  /** Request headers, keys already lowercased by the controller. */
  headers: Record<string, string>;
  sourceIp: string | null;
  userAgent: string | null;
}

/**
 * The only success shape of `verify()`.
 *
 * Carries an explicit `contentType` because these handshakes are NOT JSON:
 * Meta compares the response BYTES to the nonce it sent, so a JSON-quoted
 * `"1158201444"` fails verification. The responder — not svc — owns the exact
 * bytes and the media type.
 */
export interface WebhookVerificationResult {
  verification: { status: number; body: string; contentType: string };
}

/**
 * Stable serialization of the query for the delivery log's `bodyHash`.
 *
 * Sorted so two requests with the same parameters in a different order hash
 * alike. Only ever fed to a hash — never logged, never persisted — which is
 * what makes it safe to include the verification token.
 */
function canonicalQuery(query: Record<string, string>): string {
  return Object.keys(query)
    .sort()
    .map((k) => `${k}=${query[k] ?? ''}`)
    .join('&');
}

/**
 * What tells one delivery of a trigger from another: its body, and what else makes it another event. Two
 * events with the same body would count as one otherwise (svc-119-02).
 */
function hashOfDelivery(bodyHash: string, more: { query: string; eventType: string }): string {
  if (!more.query && !more.eventType) return bodyHash;
  return createHash('sha256')
    .update(JSON.stringify([bodyHash, more.query, more.eventType]))
    .digest('hex');
}

/** A challenge or a handshake is a token and a few words. Nothing larger is parsed before its signature is checked. */
const MAX_UNSIGNED_JSON_BYTES = 16 * 1024;

/**
 * Parse a raw body for the CHALLENGE PROBE only — never for the run path.
 *
 * Returns `null` for anything that is not a JSON object, which makes the probe
 * fall through to the ordinary path. Deliberately silent: a malformed body must
 * still be rejected by the real parse block below (which writes its BAD_REQUEST
 * delivery row and throws 400), so failing here must not pre-empt that or write
 * a second audit row for the same request.
 */
function parseJsonObjectQuietly(rawBody: Buffer): Record<string, unknown> | null {
  if (rawBody.length === 0 || rawBody.length > MAX_UNSIGNED_JSON_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  return parsed as Record<string, unknown>;
}

/**
 * How long a losing claimant waits for the winner to stamp its run id before
 * giving up with 409 (SVC-BUG-251).
 *
 * The window this covers is "another delivery of this exact body holds the
 * claim and is still inside `enqueue()`" — normally single-digit milliseconds,
 * so the poll almost always resolves into the ordinary dedup 202 carrying the
 * winner's run id. Bounded low on purpose: past this point the honest answer is
 * "duplicate in progress", and a sender that retries gets the 202 next time.
 */
const DUPLICATE_INFLIGHT_POLL_ATTEMPTS = 5;
const DUPLICATE_INFLIGHT_POLL_INTERVAL_MS = 40;

/**
 * Orchestrates the inbound webhook path:
 *
 *   1. Resolve trigger row; verify signature BEFORE checking enabled/flow state.
 *   2. Enforce body-size cap (defense-in-depth on top of the framework limit).
 *   3. Resolve signing secret from Vault.
 *   4. Verify signature (and replay window) via TriggerSignatureService.
 *   5. Check enabled flag and flow-deleted state (AFTER signature verify so
 *      callers cannot distinguish those states from a bad signature — uniform 401).
 *   6. Parse JSON body.
 *   7. Claim the ACCEPTED WebhookDelivery row for this (triggerId, bodyHash) —
 *      the pre-enqueue dedup reservation (SVC-BUG-251). Losing the claim means
 *      another delivery of this exact body is already handled.
 *   8. Enqueue a FlowRun via RunsEnqueueService with seedInputs.
 *   9. Stamp the run id onto the claimed delivery row, then lastTriggeredAt
 *      (or release the claim if the enqueue failed).
 *
 * Every reject path writes its own WebhookDelivery row (NOT_FOUND,
 * SIGNATURE_INVALID, REPLAY_WINDOW_EXPIRED, PAYLOAD_TOO_LARGE,
 * TRIGGER_DISABLED, BAD_REQUEST, ERROR) and re-throws an `HttpException` so
 * the controller maps to the correct status code. A recognized vendor
 * endpoint-ownership challenge (Zoom/monday) also writes its own row
 * (CHALLENGE, ruling #15) but returns a `WebhookChallengeResult` instead of
 * throwing — see `challengeResult`.
 *
 * Logging: redactSecrets-style discipline — the signature header is
 * truncated to its prefix; the secret never logs.
 */
@Injectable()
export class WebhookIngressService {
  private readonly logger = new Logger(WebhookIngressService.name);

  constructor(
    @InjectRepository(Trigger, 'read') private readonly triggersRead: Repository<Trigger>,
    @InjectRepository(Trigger) private readonly triggers: Repository<Trigger>,
    @InjectRepository(SecretRef, 'read') private readonly secretRefsRead: Repository<SecretRef>,
    @InjectRepository(Flow, 'read') private readonly flowsRead: Repository<Flow>,
    @InjectRepository(FlowVersion, 'read') private readonly flowVersionsRead: Repository<FlowVersion>,
    // Read-replica only: used by the duplicate-delivery path to report the prior
    // run's CURRENT status in the 202 envelope (it may have advanced past QUEUED
    // within the dedup window). Never mutated from here.
    @InjectRepository(FlowRun, 'read') private readonly flowRunsRead: Repository<FlowRun>,
    private readonly vault: VaultClient,
    private readonly secretRefService: SecretRefService,
    private readonly enqueue: RunsEnqueueService,
    private readonly signatures: TriggerSignatureService,
    private readonly delivery: WebhookDeliveryService,
    private readonly events: KFEventEmitterV2,
    private readonly replayGuard: WebhookReplayGuardService,
    private readonly handshakes: WebhookHandshakeService,
    private readonly ignored: WebhookIgnoredEvents,
    // SVC-BUG-251: the `WebhookDelivery` READ-REPLICA repository that used to be
    // injected here is gone. Dedup state is read-your-write by definition, so
    // every read of it now goes through WebhookDeliveryService, which is bound
    // to the writer.
  ) {}

  /**
   * The GET arm: a vendor endpoint-VERIFICATION handshake.
   *
   * Meta (WhatsApp Cloud API, Messenger, Instagram) will not create a webhook
   * subscription until the endpoint answers
   * `GET …?hub.mode=subscribe&hub.verify_token=…&hub.challenge=…` by echoing the
   * challenge as the whole response body. No body, no signature header, nothing
   * to HMAC — so unlike the POST challenge seam there is no ordering in which
   * this request could be authenticated first.
   *
   * SECURITY — what stands between an unauthenticated GET and a reflected response:
   *  1. `WebhookRateLimitGuard` (per-IP fail-closed + per-trigger) at the controller;
   *  2. the same four gates the POST arm runs, in the same order, via
   *     {@link resolveTriggerForRequest} — so an unknown, mismatched, deleted or
   *     unpublished trigger is a uniform 401 here exactly as it is there;
   *  3. `trigger.enabled`, checked BEFORE answering: verifying would let a vendor
   *     create a live subscription against a trigger the operator switched off;
   *  4. the responder itself, which owns the constant-time token comparison and
   *     the bound on what it will echo.
   *
   * NO SECRET IS RESOLVED ON THIS PATH — deliberately. The token the vendor
   * sends travels in a query string (access logs, proxies, referrers), so it is
   * a config value and never the Vault-held signing secret. Not touching Vault
   * also means an unauthenticated GET flood cannot be used as a secret-resolution
   * amplifier, and cannot reveal whether a signing secret exists.
   *
   * Every outcome writes a `webhook_deliveries` row, so an operator debugging
   * "Meta says verification failed" can see whether the request arrived at all.
   */
  async verify(args: WebhookVerifyArgs): Promise<WebhookVerificationResult> {
    const startedAt = Date.now();
    // There is no body to hash. Hashing the canonical query gives the delivery
    // log a stable discriminator between distinct verification attempts (and
    // between retries of the same one) instead of the constant empty-buffer
    // digest every GET would otherwise share. It is a hash, so the token in the
    // query is not recoverable from it — and the raw query is never persisted
    // or logged.
    const bodyHash = createHash('sha256').update(canonicalQuery(args.query)).digest('hex');
    // The signature header name comes from the trigger config, and no signature
    // is involved on this path at all — so it stays undefined throughout,
    // exactly as it does for the POST arm's pre-config rejections.
    const sigHeaderRaw: string | undefined = void 0;

    const { trigger, publishedVertexData } = await this.resolveTriggerForRequest({
      flowId: args.flowId,
      triggerId: args.triggerId,
      startedAt,
      bodyHash,
      sourceIp: args.sourceIp,
      userAgent: args.userAgent,
    });

    const cfg: WebhookTriggerConfig = {
      ...DEFAULT_WEBHOOK_TRIGGER_CONFIG,
      ...(trigger.config as unknown as Partial<WebhookTriggerConfig>),
    };

    const verifier = verificationResponderFor(typeof cfg.componentId === 'string' ? cfg.componentId : null);
    // `null` here is every trigger but the ones that opt in — which is what
    // keeps this route inert for the rest of the catalogue.

    // whi-1: `trigger.enabled` is its OWN gate, NOT folded into the verifier
    // ternary. Folding it in (`verifier && trigger.enabled ? … : null`) sent a
    // DISABLED — but opt-in and correctly-tokened — trigger into the SIGNATURE_INVALID
    // reject below, indistinguishable in the delivery log from a genuine token
    // mismatch. The POST arm records the distinct TRIGGER_DISABLED/410 row (see the
    // `if (!trigger.enabled)` block after the signature verify), so cause
    // discrimination diverged between the two arms and an operator was steered to
    // chase token config instead of the disabled flag. Mirror the POST arm here:
    //   - no verifier at all          → SIGNATURE_INVALID ("declares no responder")
    //   - opt-in but switched off      → TRIGGER_DISABLED/410 (checked BEFORE answering)
    //   - opt-in, enabled, bad token   → SIGNATURE_INVALID ("token mismatch")
    // All three still answer the uniform 401 — the split is delivery-log-only.
    if (!verifier) {
      await this.recordReject({
        organizationId: trigger.organizationId,
        triggerId: trigger.triggerId,
        flowId: trigger.flowId,
        result: WebhookDeliveryResultENUM.SIGNATURE_INVALID,
        status: 401,
        startedAt,
        sigHeaderRaw,
        bodyHash,
        sourceIp: args.sourceIp,
        userAgent: args.userAgent,
        errorMessage: 'Trigger declares no endpoint-verification responder.',
      });
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    if (!trigger.enabled) {
      // Mirror the POST arm's TRIGGER_DISABLED row: delivery-log status 410 for
      // operator grep-ability; HTTP response is the uniform 401 below. Checked
      // BEFORE answering so a disabled trigger never echoes the challenge and can
      // never bootstrap a live vendor subscription while switched off.
      await this.recordReject({
        organizationId: trigger.organizationId,
        triggerId: trigger.triggerId,
        flowId: trigger.flowId,
        result: WebhookDeliveryResultENUM.TRIGGER_DISABLED,
        status: 410,
        startedAt,
        sigHeaderRaw,
        bodyHash,
        sourceIp: args.sourceIp,
        userAgent: args.userAgent,
        errorMessage: 'Trigger is disabled.',
      });
      // Uniform 401 — prevents callers from enumerating disabled triggers.
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    const answered = verifier.respond({
      query: args.query,
      headers: args.headers,
      // The token the author entered, read from the PUBLISHED graph. The trigger
      // row has no copy of it: a copy was made only when the row was created, so
      // a token entered or changed later never took effect.
      config: { ...trigger.config, [VERIFY_TOKEN_KEY]: normalizeVerifyToken(publishedVertexData[VERIFY_TOKEN_KEY]) },
    });

    if (!answered) {
      await this.recordReject({
        organizationId: trigger.organizationId,
        triggerId: trigger.triggerId,
        flowId: trigger.flowId,
        // REUSED, not sloppy: no signature is involved on this path, but
        // SIGNATURE_INVALID is the enum's "the caller's auth material did not
        // check out" bucket, and the verify token IS this handshake's auth
        // material. `result` is a Postgres enum column, so a dedicated member
        // would need an ALTER TYPE migration to distinguish two cases that an
        // operator already tells apart from `errorMessage` below.
        result: WebhookDeliveryResultENUM.SIGNATURE_INVALID,
        status: 401,
        startedAt,
        sigHeaderRaw,
        bodyHash,
        sourceIp: args.sourceIp,
        userAgent: args.userAgent,
        // Never interpolate the supplied or configured token — the logger
        // redacts by KEY, so a token in a message string would survive.
        errorMessage: 'Endpoint verification refused: token mismatch, unconfigured token, or malformed handshake.',
      });
      // Uniform 401, identical to every other reject on this route: a wrong
      // token must be indistinguishable from an unknown trigger.
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    this.logger.log('Answered vendor endpoint-verification handshake (GET); no run enqueued', {
      triggerId: trigger.triggerId,
      flowId: trigger.flowId,
      org_id: trigger.organizationId,
      component_id: verifier?.componentId,
      status: answered.status,
    });
    await this.recordWithoutRun(trigger, WebhookDeliveryResultENUM.CHALLENGE, answered.status, { startedAt, bodyHash, sigHeaderRaw, sourceIp: args.sourceIp, userAgent: args.userAgent });

    return { verification: answered };
  }

  async ingress(args: WebhookIngressArgs): Promise<WebhookResult> {
    const startedAt = Date.now();
    const bodyHash = createHash('sha256').update(args.rawBody).digest('hex');
    const { trigger, publishedVertexData } = await this.resolveTriggerForRequest({
      flowId: args.flowId,
      triggerId: args.triggerId,
      startedAt,
      bodyHash,
      sourceIp: args.sourceIp,
      userAgent: args.userAgent,
    });

    const cfg: WebhookTriggerConfig = {
      ...DEFAULT_WEBHOOK_TRIGGER_CONFIG,
      ...(trigger.config as unknown as Partial<WebhookTriggerConfig>),
    };

    // W10: read sigHeaderRaw AFTER cfg is assembled so the correct
    // signatureHeader key is used (e.g. 'X-Adp-Signature' vs 'X-Kf-Signature').
    // The header name is trigger-config-specific, not a global constant.
    //
    // Declared HERE rather than hoisted to the top of the method: the early
    // rejection paths that used to need an always-undefined copy moved into
    // `resolveTriggerForRequest`, so nothing above this line reads it any more.
    const sigHeaderRaw: string | undefined = args.headers[cfg.signatureHeader.toLowerCase()];

    if (args.rawBody.length > cfg.maxBodyBytes) {
      // SECURITY (audit I4/W10): the cap comes before the parse and the enqueue. Only who proves to have the
      // secret of the trigger is told that the body is too large, and can then send less. To anybody else a 413
      // would say that this trigger exists and is published, so the answer is the uniform 401 of every other
      // reject here. The delivery log has PAYLOAD_TOO_LARGE / 413 in both cases. The body is at most 2 MB (the
      // limit of the webhook parser), so that the check of the signature costs little.
      const isProven = trigger.enabled && !awaitsVendorSecret(trigger.config) && (await this.isSignedDelivery(trigger, cfg, args));
      await this.recordReject({
        verified: isProven,
        organizationId: trigger.organizationId,
        triggerId: trigger.triggerId,
        flowId: trigger.flowId,
        result: WebhookDeliveryResultENUM.PAYLOAD_TOO_LARGE,
        status: 413,
        startedAt,
        sigHeaderRaw,
        bodyHash,
        sourceIp: args.sourceIp,
        userAgent: args.userAgent,
        errorMessage: `Body ${args.rawBody.length}B exceeds cap ${cfg.maxBodyBytes}B.`,
      });
      if (isProven) throw new PayloadTooLargeException({ error: 'payload_too_large', message: `The body is larger than ${cfg.maxBodyBytes} bytes.` });
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    // ── Endpoint-ownership challenge, UNSIGNED half ──────────────────────────
    // Some vendors will not create the webhook subscription until the endpoint
    // echoes a one-time token, and send that first request UNSIGNED — because
    // the challenge is what BOOTSTRAPS the subscription whose secret later
    // deliveries are signed under (monday's `create_webhook`). There is no
    // ordering in which such a request can be signature-verified, so it is
    // consulted here: after the trigger is proven to exist, to match the URL's
    // flowId, to belong to a live and PUBLISHED flow, and to be within the body
    // cap — and behind `WebhookRateLimitGuard`'s per-IP and per-trigger caps —
    // but before any secret is resolved.
    //
    // SECURITY: this is the one ingress branch that answers an unauthenticated
    // caller with bytes they supplied. It is bounded on both sides: the vendor
    // responder decides what it will echo (see `monday-challenge.ts`, whose
    // constraints are load-bearing), and `requiresVerifiedSignature` decides
    // whether a vendor may use this branch at all. A responder that does NOT
    // set it false never reaches here — Zoom's runs after verification, below.
    //
    // `enabled` is checked here even though the ordinary path defers it until
    // after verification: answering a challenge would let a vendor create a
    // live subscription against a trigger the operator has switched off. The
    // residual disclosure — that a caller ALREADY holding both UUIDs of a
    // published unsigned-challenge trigger can tell enabled from disabled —
    // is the strictly smaller problem.
    const challenger = challengeResponderFor(typeof cfg.componentId === 'string' ? cfg.componentId : null);
    if (challenger && !challenger.requiresVerifiedSignature && trigger.enabled) {
      const probeBody = parseJsonObjectQuietly(args.rawBody);
      // `secret: ''` — this branch never resolves the signing secret, so it
      // cannot leak whether one exists and cannot be used as an HMAC oracle.
      const answered = probeBody === null ? null : challenger.respond({ raw: probeBody, headers: args.headers, secret: '' });
      if (answered) {
        return this.challengeResult(trigger, challenger, answered, { signatureVerified: false, startedAt, bodyHash, sigHeaderRaw, sourceIp: args.sourceIp, userAgent: args.userAgent });
      }
    }

    // HIGH-1: a VENDOR_MINTED trigger whose operator has not yet pasted the
    // vendor's secret is NOT VERIFYING. Reject before anything else so the
    // state is unambiguous in the delivery log (ERROR + this message) rather
    // than surfacing as an indistinguishable SIGNATURE_INVALID — and so the
    // rejection holds even if such a row somehow carries a NONE strategy or a
    // stale platform-minted ref left over from before HIGH-1 landed. Never
    // NONE, never accept-all: the unconfigured state fails CLOSED.
    //
    // Placed AHEAD of the NONE branch deliberately: it is the one check that
    // must not be skippable by the strategy field.
    if (takesHandshake(trigger)) {
      // The handshake that brings the secret is unsigned. It verifies nothing: the
      // token is only shown to a person, who may supply it (runner-101-02).
      const token = trigger.enabled ? handshakeTokenOf(cfg.componentId, parseJsonObjectQuietly(args.rawBody)) : null;
      if (token !== null) {
        try {
          await this.handshakes.keep(trigger.triggerId, token, args.sourceIp);
        } catch (err) {
          this.logger.error(`Could not keep the handshake of trigger ${trigger.triggerId}: ${(err as Error).message}`);
          throw new ServiceUnavailableException({ error: 'try_again' });
        }
        this.logger.warn('Kept the token of an UNSIGNED handshake until a person confirms it; no run enqueued', { triggerId: trigger.triggerId, flowId: trigger.flowId, org_id: trigger.organizationId });
        await this.recordWithoutRun(trigger, WebhookDeliveryResultENUM.CHALLENGE, 200, { startedAt, bodyHash, sigHeaderRaw, sourceIp: args.sourceIp, userAgent: args.userAgent });
        return { challenge: { status: 200, body: '{"status":"received"}' } };
      }
    }
    if (awaitsVendorSecret(trigger.config)) {
      await this.recordReject({
        organizationId: trigger.organizationId,
        triggerId: trigger.triggerId,
        flowId: trigger.flowId,
        result: WebhookDeliveryResultENUM.ERROR,
        status: 401,
        startedAt,
        sigHeaderRaw,
        bodyHash,
        sourceIp: args.sourceIp,
        userAgent: args.userAgent,
        errorMessage: 'Trigger awaits a vendor-minted signing secret; no signature can be verified until it is supplied.',
      });
      // Uniform 401, same as every other reject on this path.
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    // Hoisted out of the verify block ONLY so the signed challenge probe below
    // can key its HMAC on the same secret this request was verified against.
    // Stays '' on the NONE path, which is what makes a signed-challenge vendor
    // fail closed there rather than sign with an empty key.
    //
    // SECURITY: never log this value and never interpolate it into a message
    // string — `@kineticflux/logger` redacts by KEY, not by content.
    let secret = '';

    if (cfg.signatureStrategy === SignatureStrategyENUM.NONE) {
      // svc-36-F2: NoneStrategy.verify() is never reached on this path (the
      // verify block below is bypassed for NONE).  Emit the WARN directly here
      // so unsigned acceptance is always visible in the audit trail.  The
      // WebhookDelivery ACCEPTED row is the primary signal, but this WARN gives
      // a searchable per-request log entry for operators who rely on it.
      this.logger.warn('Accepting webhook without signature verification (NO_SIGNATURE_STRATEGY)', {
        triggerId: trigger.triggerId,
        org_id: trigger.organizationId,
      });
    } else {
      try {
        secret = await this.signingSecretOf(trigger);
      } catch (err) {
        this.logger.error(`Failed to resolve trigger secret: ${(err as Error).message}`);
        await this.recordReject({
          organizationId: trigger.organizationId,
          triggerId: trigger.triggerId,
          flowId: trigger.flowId,
          result: WebhookDeliveryResultENUM.ERROR,
          status: 500,
          startedAt,
          sigHeaderRaw,
          bodyHash,
          sourceIp: args.sourceIp,
          userAgent: args.userAgent,
          errorMessage: 'Failed to resolve trigger signing secret.',
        });
        throw new InternalServerErrorException({ error: 'internal_error' });
      }

      // A non-NONE strategy with no usable secret (no signingSecretRefId, a
      // missing/soft-deleted ref, or a ref that resolved to an empty string)
      // MUST hard-fail. Proceeding would call verify() with secret='' — the
      // Foundation verifier fails closed on that, but we must not even reach
      // it: an empty-secret "verification" is a misconfiguration, not a
      // signature mismatch, and should be recorded as ERROR + rejected 401.
      if (!secret) {
        await this.recordReject({
          organizationId: trigger.organizationId,
          triggerId: trigger.triggerId,
          flowId: trigger.flowId,
          result: WebhookDeliveryResultENUM.ERROR,
          status: 401,
          startedAt,
          sigHeaderRaw,
          bodyHash,
          sourceIp: args.sourceIp,
          userAgent: args.userAgent,
          errorMessage: 'Signature strategy requires a signing secret, but none could be resolved.',
        });
        throw new UnauthorizedException({ error: 'unauthorized' });
      }

      const verifyResult = this.verifyDelivery(trigger, cfg, args, secret);
      if (!verifyResult.ok) {
        const result = verifyResult.reason === 'REPLAY_WINDOW_EXPIRED' ? WebhookDeliveryResultENUM.REPLAY_WINDOW_EXPIRED : WebhookDeliveryResultENUM.SIGNATURE_INVALID;
        await this.recordReject({
          organizationId: trigger.organizationId,
          triggerId: trigger.triggerId,
          flowId: trigger.flowId,
          result,
          status: 401,
          startedAt,
          sigHeaderRaw,
          bodyHash,
          sourceIp: args.sourceIp,
          userAgent: args.userAgent,
          errorMessage: verifyResult.reason === 'REPLAY_WINDOW_EXPIRED' ? 'Timestamp outside replay window.' : 'Signature did not verify.',
        });
        // Generic 401 body — never leak which sub-case failed.
        throw new UnauthorizedException({ error: 'unauthorized' });
      }
      if (takesHandshake(trigger)) await this.markSecretProven(trigger);
    } // end else (non-NONE strategy)

    // Without a signature anybody can have sent it: what is refused then is only counted for the author.
    const verified = cfg.signatureStrategy !== SignatureStrategyENUM.NONE;

    // W10: check trigger.enabled AFTER signature verification so the
    // TRIGGER_DISABLED state cannot be enumerated by probing disabled
    // triggers with arbitrary payloads (they would return 410 before
    // signature auth, leaking the enabled/disabled state to unauthenticated
    // callers).  The HTTP response is a uniform 401 — same as NOT_FOUND and
    // SIGNATURE_INVALID — so external callers cannot distinguish these cases.
    // The delivery log still records TRIGGER_DISABLED for operator visibility.
    if (!trigger.enabled) {
      await this.recordReject({
        verified,
        organizationId: trigger.organizationId,
        triggerId: trigger.triggerId,
        flowId: trigger.flowId,
        result: WebhookDeliveryResultENUM.TRIGGER_DISABLED,
        // SECURITY: delivery-log status 410 for operator grep-ability;
        // HTTP response is uniform 401 (see throw below).
        status: 410,
        startedAt,
        sigHeaderRaw,
        bodyHash,
        sourceIp: args.sourceIp,
        userAgent: args.userAgent,
        errorMessage: 'Trigger is disabled.',
      });
      // Uniform 401 — prevents callers from enumerating disabled triggers.
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    // Parse JSON.
    let body: unknown;
    if (args.rawBody.length === 0) {
      await this.recordReject({
        verified,
        organizationId: trigger.organizationId,
        triggerId: trigger.triggerId,
        flowId: trigger.flowId,
        result: WebhookDeliveryResultENUM.BAD_REQUEST,
        status: 400,
        startedAt,
        sigHeaderRaw,
        bodyHash,
        sourceIp: args.sourceIp,
        userAgent: args.userAgent,
        errorMessage: 'Empty body.',
      });
      throw new BadRequestException({ error: 'invalid_body' });
    }
    try {
      body = JSON.parse(args.rawBody.toString('utf8'));
    } catch {
      await this.recordReject({
        verified,
        organizationId: trigger.organizationId,
        triggerId: trigger.triggerId,
        flowId: trigger.flowId,
        result: WebhookDeliveryResultENUM.BAD_REQUEST,
        status: 400,
        startedAt,
        sigHeaderRaw,
        bodyHash,
        sourceIp: args.sourceIp,
        userAgent: args.userAgent,
        errorMessage: 'Body is not valid JSON.',
      });
      throw new BadRequestException({ error: 'invalid_body' });
    }
    if (body === null) {
      await this.recordReject({
        verified,
        organizationId: trigger.organizationId,
        triggerId: trigger.triggerId,
        flowId: trigger.flowId,
        result: WebhookDeliveryResultENUM.BAD_REQUEST,
        status: 400,
        startedAt,
        sigHeaderRaw,
        bodyHash,
        sourceIp: args.sourceIp,
        userAgent: args.userAgent,
        errorMessage: 'Body is JSON null.',
      });
      throw new BadRequestException({ error: 'invalid_body' });
    }
    // W16: reject non-object top-level values (arrays, primitives). The flow
    // graph expects a JSON object at the trigger vertex's inputs.body field.
    // Arrays and scalars are rejected here so connectors don't need to
    // defensively handle non-object bodies. This also prevents a DoS vector
    // where a deeply-nested array triggers O(n) spread in downstream handling.
    //
    // EXCEPT for the vendors that batch: HubSpot's app webhooks POST a JSON
    // array of events, so for the componentIds in `ARRAY_BODY_WEBHOOK_TRIGGERS`
    // an array IS the documented delivery shape and must reach the trigger.
    // Scalars stay rejected for those too, and the size cap above (which runs
    // before the parse) still bounds the payload — see the set's docblock.
    if (typeof body !== 'object' || (Array.isArray(body) && !allowsArrayBody(cfg.componentId))) {
      await this.recordReject({
        verified,
        organizationId: trigger.organizationId,
        triggerId: trigger.triggerId,
        flowId: trigger.flowId,
        result: WebhookDeliveryResultENUM.BAD_REQUEST,
        status: 400,
        startedAt,
        sigHeaderRaw,
        bodyHash,
        sourceIp: args.sourceIp,
        userAgent: args.userAgent,
        errorMessage: 'Body must be a JSON object.',
      });
      throw new BadRequestException({ error: 'invalid_body' });
    }

    // ── Endpoint-ownership challenge, SIGNED half ────────────────────────────
    // Zoom signs `endpoint.url_validation` exactly like any other delivery, so
    // its responder runs on the far side of every check the run path clears:
    // the signature verified (or the trigger is explicitly NONE-strategy), the
    // replay window held, `enabled` is true, and the body parsed to a JSON
    // object. Nothing about verification is relaxed for it — that is precisely
    // what `requiresVerifiedSignature: true` buys, and the strategy spec's
    // tampered-signature test still rejects a forged validation request before
    // this line is reached.
    //
    // Placed BEFORE the dedup claim on purpose: a challenge enqueues no run, so
    // claiming `(triggerId, bodyHash)` for it would leave an ACCEPTED row with a
    // null flowRunId and 409 any genuine delivery of the same body for the rest
    // of the dedup window.
    if (challenger?.requiresVerifiedSignature) {
      const answered = challenger.respond({ raw: body, headers: args.headers, secret });
      if (answered) {
        return this.challengeResult(trigger, challenger, answered, { signatureVerified: true, startedAt, bodyHash, sigHeaderRaw, sourceIp: args.sourceIp, userAgent: args.userAgent });
      }
    }

    const componentId = publishedVertexData['componentId'];
    const eventType = eventTypeOf(componentId, body, args.headers);
    // How a repeat is known: by the event for as long as the row of the first is there, by the body for some minutes.
    const adpEvents = verified ? adpEventCount(componentId, body) : 0;
    if (adpEvents > 1) this.logger.warn(`An ADP message for trigger ${trigger.triggerId} holds ${adpEvents} events, and only the first is looked at`, { triggerId: trigger.triggerId, org_id: trigger.organizationId });
    const vendorEventId = verified ? vendorEventIdOf(componentId, body, args.headers) : null;
    // Where the sender has to know the secret, or nothing, for each request, a repeat of one is no attack: it
    // is a call that somebody makes again. Such a call is told apart by its query too, which nobody signs.
    const isBodySigned = cfg.signatureStrategy !== SignatureStrategyENUM.API_KEY && cfg.signatureStrategy !== SignatureStrategyENUM.NONE;
    const sameBody = (verified && vendorEventId === null ? bodyHashWithoutAttempt(componentId, body) : null) ?? bodyHash;
    const identity = {
      bodyHash: hashOfDelivery(sameBody, { query: isBodySigned ? '' : canonicalQuery(args.query), eventType: unsignedEventTypeOf(publishedVertexData, args.headers) }),
      vendorEventId,
    };

    // Before the claims below: after the author has selected this type, the same
    // delivery sent again must start a run.
    if (!triggerAcceptsEvent(publishedVertexData, body, args.headers)) {
      if (isUnreadableEvent(componentId, body, eventType)) {
        this.logger.warn(`An event for trigger ${trigger.triggerId} has no type that can be read: refused, so that the vendor sends it again`, { triggerId: trigger.triggerId, org_id: trigger.organizationId });
        const errorMessage = 'The type of the event cannot be read.';
        await this.recordReject({
          verified,
          organizationId: trigger.organizationId,
          triggerId: trigger.triggerId,
          flowId: trigger.flowId,
          result: WebhookDeliveryResultENUM.BAD_REQUEST,
          status: 422,
          startedAt,
          sigHeaderRaw,
          bodyHash,
          sourceIp: args.sourceIp,
          userAgent: args.userAgent,
          errorMessage,
        });
        throw new UnprocessableEntityException({ error: 'unknown_event', message: errorMessage });
      }
      await this.ignored.ignore({
        organizationId: trigger.organizationId,
        triggerId: trigger.triggerId,
        flowId: trigger.flowId,
        latencyMs: Date.now() - startedAt,
        sourceIp: args.sourceIp,
        userAgent: args.userAgent,
        bodyHash,
        sigHeader: this.redactSig(sigHeaderRaw),
        verified,
        eventType,
      });
      return answered(componentId, { ignored: true });
    }

    // runner-43-F1: Strip auth-bearing headers from the seed before persisting
    // or enqueuing. In API_KEY auth mode the trigger secret IS the x-api-key
    // header value, so forwarding args.headers verbatim embeds the secret in
    // flow_runs.inputs, re-publishes it to every downstream vertex via the
    // trigger's `headers` output, and makes it visible to any org user with
    // run-view permission.
    //
    // Denylist rationale: an allowlist would break existing flows that rely on
    // vendor delivery headers (Stripe-Signature, X-Hub-Signature-256, etc.)
    // that we cannot enumerate without breaking third-party webhooks. The
    // denylist precisely targets KF-owned auth headers plus standard HTTP auth.
    //
    // Additionally strip the trigger-specific signature/timestamp headers (from
    // cfg) in case the trigger is configured with a non-default header name
    // (e.g. 'X-Adp-Signature'). These are lowercased for comparison because
    // the controller normalises all incoming header keys to lowercase before
    // calling ingress().
    const AUTH_HEADER_DENYLIST = new Set(
      ['x-api-key', 'authorization', 'x-kf-signature', 'x-kf-timestamp', 'adpx-messageauthentication', cfg.signatureHeader.toLowerCase(), cfg.timestampHeader ? cfg.timestampHeader.toLowerCase() : null].filter((h): h is string => h !== null),
    );

    const safeHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(args.headers)) {
      if (!AUTH_HEADER_DENYLIST.has(k.toLowerCase())) {
        safeHeaders[k] = v;
      }
    }

    // ── Replay guard (MED-3, 2026-08-03 trigger-workstream security review) ──
    // A second, longer-lived memory of this delivery identity in Redis. The
    // database claim below is bounded by WEBHOOK_DEDUP_WINDOW_MS (5 min) and its own
    // spec pins the consequence — outside that window a stale claim is
    // RECLAIMED and a captured (body, signature) pair enqueues a brand-new run,
    // forever, for the eight vendors that gate on no timestamp. This closes the
    // window for the timestamp-gated vendors outright (the TTL is never shorter
    // than the strategy's own tolerance) and narrows it for the rest.
    //
    // Runs at the CHOKEPOINT, not per strategy: every vendor — including ones
    // added after this line was written — inherits it with no per-vendor arm to
    // forget. Placed AFTER signature verification so an unauthenticated caller
    // can neither consume Redis memory nor poison an identity it did not sign,
    // and AFTER the challenge branches so answering a vendor's endpoint-ownership
    // handshake twice (an operator clicking "Validate" again) is not mistaken
    // for a replay.
    //
    // Fail-open on a Redis error is deliberate and argued on the guard class.
    //
    // Not where nothing signs the body: whoever has seen such a request can send any other, and the guard
    // would only drop the calls of a sender whose body is always the same (svc-119-03).
    const replay = isBodySigned
      ? await this.replayGuard.claim({
          triggerId: trigger.triggerId,
          bodyHash: identity.bodyHash,
          replayWindowSeconds: cfg.replayWindowSeconds,
        })
      : null;
    if (replay?.outcome === 'REPLAY') {
      KFMetrics.webhookReplaySuppressed.add(1);
      this.logger.warn(`Webhook replay suppressed for trigger=${trigger.triggerId} bodyHash=${bodyHash.slice(0, 12)}… — this delivery identity was already seen; no run enqueued`, {
        triggerId: trigger.triggerId,
        org_id: trigger.organizationId,
      });
      // whi-2: a replay-within-window is answered EXACTLY like an in-window
      // duplicate — the prior run's 202 when it is known, 409 while the winner is
      // still in flight (via `duplicateDeliveryResult`). A 202 pointing at the
      // prior run is a DUPLICATE, not a rejection, so — like the sibling
      // DB-claim-loss path below (`if (!claim.won)`) — this writes NO
      // `webhook_deliveries` reject row and emits NO `webhook.rejected` event.
      //
      // The old code called `recordReject` here (REPLAY_WINDOW_EXPIRED row +
      // `webhook.rejected` event) BEFORE answering 202: but
      // `inboundRollup.probe.ts` counts every non-ACCEPTED/non-CHALLENGE row as a
      // rejection, so a delivery the sender saw as 202-ACCEPTED was miscounted as
      // a rejection, and the two duplicate-suppression paths disagreed. The
      // suppression stays observable via `KFMetrics.webhookReplaySuppressed` and
      // the WARN above — signals that measure "a replay was suppressed", NOT a
      // request rejection. (A dedicated audited-duplicate enum member would need a
      // shared-dto change + `ALTER TYPE … ADD VALUE` migration; out of scope here.)
      //
      // Deliberately NOT a 401 — no run is enqueued either way, so the security
      // property is already held, and a sustained non-2xx to a retrying vendor
      // gets the customer's subscription auto-disabled at the vendor (Shopify
      // removes a webhook after 8 consecutive failures). Suppressing the run is
      // the control; punishing the sender is not.
      return answered(componentId, await this.duplicateDeliveryResult(trigger, identity, replay.prior ? { flowRunId: replay.prior.flowRunId, receivedAt: replay.prior.enqueuedAt } : null));
    }
    // Present when degraded too: see `WebhookReplayClaim`.
    const replayHandle: WebhookReplayHandle | null = replay?.handle ?? null;

    // Body-hash idempotency (HIGH-3 / svc-36-F1 / SVC-BUG-251): claim the
    // ACCEPTED delivery row for this (triggerId, bodyHash) BEFORE enqueueing.
    // Webhook senders routinely retry on a lost 202, and two retries in flight
    // together — or one arriving inside read-replica lag — used to both pass a
    // replica pre-check and both enqueue. The claim is an atomic
    // INSERT … ON CONFLICT … RETURNING against the partial unique index, so
    // exactly one delivery is ever authorised to enqueue. See
    // WebhookDeliveryService.claimAccepted for the full rationale.
    //
    // Scoped to triggerId so a body-hash collision across different triggers can
    // never suppress a legitimate run.
    let claim: WebhookDeliveryClaim;
    try {
      claim = await this.delivery.claimAccepted({
        organizationId: trigger.organizationId,
        triggerId: trigger.triggerId,
        flowId: trigger.flowId,
        ...identity,
        status: 202,
        sourceIp: args.sourceIp,
        userAgent: args.userAgent,
        sigHeader: this.redactSig(sigHeaderRaw),
        eventType,
        dedupWindowMs: WEBHOOK_DEDUP_WINDOW_MS,
      });
    } catch (err) {
      // The claim is the gate on execution, so unlike the audit-log writes it
      // must NOT be swallowed: enqueueing without a claim is exactly the
      // double-execution this fix removes. Fail the delivery; the sender retries.
      // Hand back the replay identity first, or the retry we are inviting would
      // be suppressed for the whole TTL by a run that never existed.
      if (replayHandle) await this.replayGuard.release(replayHandle);
      this.logger.error(`Webhook dedup claim failed for trigger=${trigger.triggerId}: ${(err as Error).message}`, {
        triggerId: trigger.triggerId,
        org_id: trigger.organizationId,
      });
      await this.recordReject({
        verified,
        organizationId: trigger.organizationId,
        triggerId: trigger.triggerId,
        flowId: trigger.flowId,
        result: WebhookDeliveryResultENUM.ERROR,
        status: 500,
        startedAt,
        sigHeaderRaw,
        bodyHash,
        sourceIp: args.sourceIp,
        userAgent: args.userAgent,
        errorMessage: `Dedup claim failed: ${(err as Error).message}`,
      });
      throw new InternalServerErrorException({ error: 'internal_error' });
    }

    if (!claim.won) {
      // Reachable when the database window outlives the Redis one (an operator
      // who raised WEBHOOK_DEDUP_WINDOW_MS past WEBHOOK_REPLAY_TTL_SECONDS) or
      // after a Redis flush. The database is the arbiter, so drop the identity
      // we just took rather than holding one for a delivery that never enqueued.
      // Not when degraded: then we never learned who holds the identity, and it is
      // most likely the earlier delivery that won this claim. Deleting its marker
      // would let a replay through once the database window has passed.
      if (replay?.outcome === 'FIRST_SEEN') await this.replayGuard.release(replay.handle);
      return answered(componentId, await this.duplicateDeliveryResult(trigger, identity, claim.prior));
    }

    // Enqueue.
    let runId!: string;
    let enqueuedRun!: { status: RunStatusENUM; enqueuedAt: Date; flowRunId: string };
    try {
      const run = await this.enqueue.enqueue({
        organizationId: trigger.organizationId,
        flowId: trigger.flowId,
        flowRunId: claim.flowRunId,
        triggeredBy: RunTriggerENUM.WEBHOOK,
        triggerId: trigger.triggerId,
        triggerVertexId: trigger.vertexId,
        inputs: {
          [trigger.vertexId]: {
            body,
            headers: safeHeaders,
            query: args.query,
          },
        },
      });
      runId = run.flowRunId;
      enqueuedRun = run;
    } catch (err) {
      // With RunAlreadyExistsError a server made it for this event, and stopped before it could say so.
      if (err instanceof PostCommitEnqueueError || err instanceof RunAlreadyExistsError) {
        // The run exists; only its queue hand-off failed, and the runs reconciler
        // re-enqueues it. Releasing the claims (or answering 5xx) would let the
        // sender's retry create a second run, so finish as an accepted delivery.
        this.logger.warn(`${err.message}; keeping the delivery claims, the reconciler sees to a run that is not in the queue`, { triggerId: trigger.triggerId, org_id: trigger.organizationId });
        runId = err.flowRunId;
        enqueuedRun = { flowRunId: err.flowRunId, status: RunStatusENUM.QUEUED, enqueuedAt: new Date(startedAt) };
      } else {
        const status = err instanceof HttpException ? err.getStatus() : 500;
        // Release the claim (result ACCEPTED → ERROR drops the row out of the
        // partial unique index) so the sender's retry can claim again. Without
        // this, claiming before enqueue would convert a transient enqueue failure
        // into a message dropped for the whole dedup window — the SVC-BUG-302
        // failure mode. The reserved row is UPDATEd rather than a second row
        // appended, so the delivery log still shows exactly one row per attempt.
        await this.releaseClaimQuietly(claim.webhookDeliveryId, {
          result: WebhookDeliveryResultENUM.ERROR,
          status,
          latencyMs: Date.now() - startedAt,
          errorMessage: `Enqueue failed: ${(err as Error).message}`,
        });
        // Same reason as the claim release above, for the same retry.
        if (replayHandle) await this.replayGuard.release(replayHandle);
        await this.events.sendMessage('webhook.rejected', {
          triggerId: trigger.triggerId,
          flowId: trigger.flowId,
          organizationId: trigger.organizationId,
          result: WebhookDeliveryResultENUM.ERROR,
        });
        throw err;
      }
    }

    // Complete the reservation: the row already exists (it IS the claim), so
    // this stamps the run id + latency onto it rather than inserting a second
    // ACCEPTED row — which the partial unique index would reject anyway.
    //
    // Logged, not thrown: the run is already enqueued at this point, so 500-ing
    // on a failed audit UPDATE would tell a truthful sender its delivery failed
    // and provoke a retry for a run that exists. The cost of swallowing is a
    // reservation left without a run id, which makes retries of this exact body
    // 409 until the dedup window elapses — strictly better than reporting a
    // successful delivery as failed.
    try {
      await this.delivery.attachRunToClaim(claim.webhookDeliveryId, runId, Date.now() - startedAt);
    } catch (err) {
      this.logger.error(`Failed to stamp run ${runId} onto webhook delivery claim ${claim.webhookDeliveryId}: ${(err as Error).message}`, {
        triggerId: trigger.triggerId,
        org_id: trigger.organizationId,
      });
    }

    // Stamp the same run onto the replay identity, so a replay arriving after
    // the database claim has aged out is still answered with THIS run rather
    // than a bare conflict. Swallows its own failures for the same reason the
    // claim stamp above does — the run exists either way.
    if (replayHandle) await this.replayGuard.commit(replayHandle, runId, enqueuedRun.enqueuedAt);

    // Only for the editor to show, so it comes last, and its failure is no failure of a delivery that
    // has its run (svc-118-01, svc-119-01).
    try {
      await this.triggers.update({ triggerId: trigger.triggerId, organizationId: trigger.organizationId }, { lastTriggeredAt: new Date() });
    } catch (err) {
      this.logger.error(`Failed to stamp lastTriggeredAt for trigger ${trigger.triggerId}: ${(err as Error).message}`, { triggerId: trigger.triggerId, org_id: trigger.organizationId });
    }

    await this.events.sendMessage('webhook.accepted', {
      triggerId: trigger.triggerId,
      flowId: trigger.flowId,
      organizationId: trigger.organizationId,
      flowRunId: runId,
    });

    const links = {
      self: `/webhooks/${trigger.flowId}/${trigger.triggerId}/runs/${runId}`,
      status: `/webhooks/${trigger.flowId}/${trigger.triggerId}/runs/${runId}`,
    };
    return answered(componentId, {
      flowRunId: runId,
      organizationId: trigger.organizationId,
      flowId: trigger.flowId,
      triggerId: trigger.triggerId,
      status: enqueuedRun.status,
      enqueuedAt: enqueuedRun.enqueuedAt.toISOString(),
      links,
    });
  }

  /** From now on no handshake is taken. Only for the secret that was used: another can have been supplied since. */
  private async markSecretProven({ triggerId, organizationId, signingSecretRefId }: Trigger): Promise<void> {
    try {
      await this.triggers.query(`UPDATE "triggers" SET "config" = "config" || $4::jsonb WHERE "triggerId" = $1 AND "organizationId" = $2 AND "signingSecretRefId" = $3`, [
        triggerId,
        organizationId,
        signingSecretRefId,
        JSON.stringify({ [SIGNING_SECRET_PROVEN_KEY]: true }),
      ]);
      await this.handshakes.forget(triggerId);
    } catch (err) {
      // The next request does it.
      this.logger.warn(`Could not note that the secret of trigger ${triggerId} is right: ${(err as Error).message}`);
    }
  }

  /** Empty when the trigger has none. Phase-aware: also reads the secrets of an organization with a vault of its own (XC-secrets-F1). */
  private async signingSecretOf(trigger: Trigger): Promise<string> {
    if (!trigger.signingSecretRefId) return '';
    const ref = await this.secretRefsRead.findOne({ where: { secretRefId: trigger.signingSecretRefId, organizationId: trigger.organizationId } });
    return ref ? this.secretRefService.resolve(trigger.organizationId, ref.secretRefId, 'webhook-ingress') : '';
  }

  /**
   * SEC-MONDAY-AUD: `expectedAudience` is DERIVED from this request's own route rather than read from stored
   * config, so it is by construction the endpoint being called and can never drift from it (see
   * `webhookIngressUrl`). Passed unconditionally: only token-bearing strategies read it (today just MONDAY_JWT).
   */
  private verifyDelivery(trigger: Trigger, cfg: WebhookTriggerConfig, args: WebhookIngressArgs, secret: string) {
    return this.signatures.verify(cfg.signatureStrategy, {
      secret,
      rawBody: args.rawBody,
      headers: args.headers,
      timestampHeader: cfg.timestampHeader,
      replayWindowSeconds: cfg.replayWindowSeconds,
      signatureHeader: cfg.signatureHeader,
      expectedAudience: webhookIngressUrl(trigger.flowId, trigger.triggerId),
    });
  }

  /** Whether the sender has the secret of the trigger. False when that cannot be found out. */
  private async isSignedDelivery(trigger: Trigger, cfg: WebhookTriggerConfig, args: WebhookIngressArgs): Promise<boolean> {
    if (cfg.signatureStrategy === SignatureStrategyENUM.NONE) return false;
    const secret = await this.signingSecretOf(trigger).catch(() => '');
    return secret !== '' && this.verifyDelivery(trigger, cfg, args, secret).ok;
  }

  /**
   * The gauntlet every inbound webhook request runs BEFORE anything
   * method-specific: does the trigger row exist, does it match the URL's
   * flowId, is its flow alive, and is its vertex in the PUBLISHED version.
   *
   * Extracted verbatim from `ingress()` when the GET verification arm landed —
   * the two arms must apply these four gates in exactly this order, and a
   * second hand-written copy is precisely the kind of drift that turns a
   * security gate into a comment. Every reject path keeps the split it had
   * before: the delivery log records the TRUTHFUL status (404/410) so operators
   * can grep it, while the caller always sees the uniform 401 that stops an
   * unauthenticated prober distinguishing "no such trigger" from "unpublished"
   * from "bad signature" (audit I4/W10).
   *
   * `sigHeaderRaw` is undefined for every path in here by construction: the
   * signature header's NAME comes from the trigger config, which is not
   * assembled until after this returns.
   */
  private async resolveTriggerForRequest(args: { flowId: string; triggerId: string; startedAt: number; bodyHash: string; sourceIp: string | null; userAgent: string | null }): Promise<{ trigger: Trigger; publishedVertexData: Record<string, unknown> }> {
    // Destructured so the extracted block below stays byte-identical to what
    // `ingress()` ran before — it used these as locals.
    const { startedAt, bodyHash } = args;
    const sigHeaderRaw: string | undefined = void 0;

    const trigger = await this.triggersRead.findOne({
      where: { triggerId: args.triggerId, flowId: args.flowId },
    });
    if (!trigger) {
      await this.recordReject({
        organizationId: null,
        triggerId: null,
        flowId: args.flowId,
        result: WebhookDeliveryResultENUM.NOT_FOUND,
        // SECURITY (audit I4): delivery-log status stays 404 so operators can
        // grep for NOT_FOUND rows and distinguish them from SIGNATURE_INVALID.
        // Only the HTTP response is uniform 401 (see throw below).
        status: 404,
        startedAt,
        sigHeaderRaw,
        bodyHash,
        sourceIp: args.sourceIp,
        userAgent: args.userAgent,
        errorMessage: 'No trigger row matches the URL parameters.',
      });
      // SECURITY (audit I4): return 401 (not 404) so callers cannot enumerate
      // valid (flowId, triggerId) pairs. The delivery log still records
      // NOT_FOUND so operators can debug missing triggers.
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    if (trigger.flowId !== args.flowId) {
      // IDOR defense — never reachable through the SQL where-clause above,
      // but kept as belt-and-braces against future query refactors.
      await this.recordReject({
        organizationId: trigger.organizationId,
        triggerId: trigger.triggerId,
        flowId: args.flowId,
        result: WebhookDeliveryResultENUM.NOT_FOUND,
        // SECURITY (audit I4): delivery-log status stays 404 so operators can
        // distinguish this case from SIGNATURE_INVALID in the audit log.
        status: 404,
        startedAt,
        sigHeaderRaw,
        bodyHash,
        sourceIp: args.sourceIp,
        userAgent: args.userAgent,
        errorMessage: 'Trigger.flowId does not match URL flowId.',
      });
      // SECURITY (audit I4): return 401 (not 404) — uniform response prevents
      // callers from enumerating valid trigger IDs via IDOR probing.
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    // Soft-deleted flow: 410 Gone. Per the org-filter guard anti-pattern, always
    // include organizationId in the where clause on tenant-scoped tables. N3:
    // deletedDate is a @DeleteDateColumn, so find() auto-excludes deleted rows —
    // withDeleted() is required here precisely BECAUSE we need to see the deleted
    // flow to return 410 (rather than a generic not-found).
    const flowRow = await this.flowsRead.findOne({
      where: { flowId: trigger.flowId, organizationId: trigger.organizationId },
      select: { flowId: true, standardFields: { deletedDate: true }, publishedVersionId: true },
      withDeleted: true,
    });
    if (flowRow?.standardFields?.deletedDate) {
      await this.recordReject({
        organizationId: trigger.organizationId,
        triggerId: trigger.triggerId,
        flowId: trigger.flowId,
        result: WebhookDeliveryResultENUM.FLOW_DELETED,
        status: 410,
        startedAt,
        sigHeaderRaw,
        bodyHash,
        sourceIp: args.sourceIp,
        userAgent: args.userAgent,
        errorMessage: 'Flow has been deleted.',
      });
      // SECURITY (audit W10): uniform 401 — callers must not be able to
      // distinguish a deleted flow from a bad signature or non-existent trigger.
      // The delivery log above records status=410/FLOW_DELETED for operators.
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    // Publish gate (bug #19): a Trigger row is allocated as soon as the user
    // drops a trigger node onto the canvas, but Publish is the user's intent
    // gate. Reject any ingress whose owning flow has no publishedVersionId, OR
    // whose trigger vertex is not present in the published version's graph.
    // Done BEFORE signature verification so unpublished triggers don't consume
    // crypto / Vault cycles and don't leak via timing in the verify path.
    // Response is uniform 401 (matches NOT_FOUND, audit I4) so external callers
    // cannot distinguish draft-only triggers from non-existent ones.
    const publishedVersionId = flowRow?.publishedVersionId ?? null;
    let publishedVertex: FlowGraph['nodes'][number] | undefined;
    if (publishedVersionId) {
      const publishedVersion = await this.flowVersionsRead.findOne({
        where: { flowVersionId: publishedVersionId, organizationId: trigger.organizationId },
        select: { flowVersionId: true, data: true },
      });
      // As the run will have it: a filter of an older version counts under its new name.
      publishedVertex = publishedVersion?.data && liveGraph(publishedVersion.data, { only: new Set([trigger.vertexId]) }).graph.nodes?.find((n) => n.id === trigger.vertexId);
    }
    if (!publishedVertex) {
      await this.recordReject({
        organizationId: trigger.organizationId,
        triggerId: trigger.triggerId,
        flowId: trigger.flowId,
        result: WebhookDeliveryResultENUM.TRIGGER_UNPUBLISHED,
        // Delivery-log status 404 so operators can grep TRIGGER_UNPUBLISHED rows
        // alongside NOT_FOUND ones; the HTTP response remains uniform 401.
        status: 404,
        startedAt,
        sigHeaderRaw,
        bodyHash,
        sourceIp: args.sourceIp,
        userAgent: args.userAgent,
        errorMessage: publishedVersionId ? 'Trigger vertex is not in the published flow version.' : 'Flow has no published version.',
      });
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    return { trigger, publishedVertexData: publishedVertex.data ?? {} };
  }

  /**
   * Package a recognized challenge as the ingress result, and leave an operator
   * trail for it.
   *
   * Writes a `webhook_deliveries` row with `result: CHALLENGE` — a distinct
   * member from every run-path outcome (ruling #15). The only one that could
   * plausibly have been reused — ACCEPTED — is the key of the partial unique
   * index `UNIQUE ("triggerId","bodyHash") WHERE result = 'ACCEPTED'`: writing
   * it for a challenge would leave a claim with a null `flowRunId` and 409 the
   * next genuine delivery of that body. `recordWithoutRun` writes through
   * `WebhookDeliveryService.record` — the same append-only path every reject
   * uses — and NEVER through `claimAccepted`/`attachRunToClaim`/`releaseClaim`,
   * so a challenge never touches the dedup arbiter.
   *
   * Logged at WARN for the unsigned case specifically because that branch
   * answered an UNAUTHENTICATED caller — operators should be able to grep it.
   * Nothing secret is logged or persisted: not the secret, not the echoed
   * token, not the response body.
   */
  private async challengeResult(
    trigger: Trigger,
    challenger: ChallengeResponderSpec,
    answered: { status: number; body: string },
    opts: { signatureVerified: boolean; startedAt: number; bodyHash: string; sigHeaderRaw: string | undefined; sourceIp: string | null; userAgent: string | null },
  ): Promise<WebhookChallengeResult> {
    const detail = { triggerId: trigger.triggerId, flowId: trigger.flowId, org_id: trigger.organizationId, component_id: challenger.componentId, status: answered.status, signature_verified: opts.signatureVerified };
    if (opts.signatureVerified) {
      this.logger.log('Answered vendor endpoint-ownership challenge (signature verified); no run enqueued', detail);
    } else {
      this.logger.warn('Answered vendor endpoint-ownership challenge on the UNSIGNED path (vendor sends no signature for this handshake); no run enqueued', detail);
    }
    await this.recordWithoutRun(trigger, WebhookDeliveryResultENUM.CHALLENGE, answered.status, { ...opts, verified: opts.signatureVerified });
    return { challenge: answered };
  }

  /**
   * Write the row of a request that is rightly answered without a run. Deliberately
   * NOT `recordReject`: that helper also emits `webhook.rejected`, and this is no rejection.
   * `flowRunId` is always null, and this
   * calls `WebhookDeliveryService.record` directly — never the claim trio —
   * so no dedup claim is taken or consumed. Fire-and-forget from the caller's
   * perspective: `record()` already swallows its own write failures.
   */
  private async recordWithoutRun(
    trigger: Trigger,
    result: WebhookDeliveryResultENUM,
    status: number,
    opts: { startedAt: number; bodyHash: string; sigHeaderRaw: string | undefined; sourceIp: string | null; userAgent: string | null; verified?: boolean },
  ): Promise<void> {
    await this.delivery.record({
      organizationId: trigger.organizationId,
      triggerId: trigger.triggerId,
      flowId: trigger.flowId,
      flowRunId: null,
      result,
      status,
      latencyMs: Date.now() - opts.startedAt,
      sourceIp: opts.sourceIp,
      userAgent: opts.userAgent,
      bodyHash: opts.bodyHash,
      sigHeader: this.redactSig(opts.sigHeaderRaw),
      errorMessage: null,
      verified: opts.verified,
    });
  }

  /**
   * Response for a delivery that LOST the dedup claim (SVC-BUG-251).
   *
   * Two shapes, both of which must avoid enqueueing:
   *
   *  - the winner already stamped its run id → this is the ordinary duplicate
   *    (a sender retrying a lost 202): answer 202 with the winner's run id,
   *    exactly as the old replica pre-check did on its happy path.
   *  - the winner is still inside `enqueue()` (`flowRunId` NULL) → the true
   *    concurrent case. There is no run id to hand back yet, so poll the claim
   *    briefly; the winner normally lands within milliseconds, which turns this
   *    into the case above. If it does not, answer 409 rather than invent a run
   *    or enqueue a second one — the sender's retry then gets the 202.
   *
   * `prior` being null means the claim was released or reclaimed between the
   * conflict and the read (a losing enqueue rolling back). Treated as
   * in-progress: 409, and the retry proceeds normally.
   *
   * The parameter is the structural `{flowRunId, receivedAt}` pair rather than
   * `AcceptedClaimRow` because the replay guard (MED-3) reaches this path with a
   * prior sourced from Redis, which has no `webhookDeliveryId` to offer and no
   * reason to fabricate one. `AcceptedClaimRow` satisfies the narrower shape.
   */
  private async duplicateDeliveryResult(trigger: Trigger, identity: { bodyHash: string; vendorEventId: string | null }, prior: Pick<AcceptedClaimRow, 'flowRunId' | 'receivedAt'> | null): Promise<WebhookIngressResult> {
    const { bodyHash } = identity;
    let claimRow: Pick<AcceptedClaimRow, 'flowRunId' | 'receivedAt'> | null = prior;
    for (let attempt = 0; attempt < DUPLICATE_INFLIGHT_POLL_ATTEMPTS && !claimRow?.flowRunId; attempt += 1) {
      await sleep(DUPLICATE_INFLIGHT_POLL_INTERVAL_MS);
      claimRow = await this.delivery.findAcceptedClaim(trigger.organizationId, trigger.triggerId, identity);
    }

    if (!claimRow?.flowRunId) {
      this.logger.warn(`Webhook dedup: concurrent duplicate still in flight for trigger=${trigger.triggerId} bodyHash=${bodyHash.slice(0, 12)}… — answering 409`, {
        triggerId: trigger.triggerId,
        org_id: trigger.organizationId,
      });
      throw new ConflictException({ error: 'duplicate_in_progress' });
    }

    // Report the prior run's CURRENT status, not a hardcoded QUEUED: within the
    // dedup window the winner may have advanced to RUNNING/SUCCEEDED/FAILED, so a
    // fixed QUEUED asserts a value that is stale (the links point at the real
    // run, but the inline status would contradict it). Read-replica, org-scoped.
    // This is the duplicate (sender-retry) path — not the happy path — and it
    // already polled the claim above, so one more indexed lookup is negligible.
    // If the run is not visible on the replica yet (lag on a just-created run),
    // fall back to QUEUED, which is a fresh run's status anyway.
    const priorRun = await this.flowRunsRead.findOne({
      where: { flowRunId: claimRow.flowRunId, organizationId: trigger.organizationId },
      select: { flowRunId: true, status: true },
    });

    this.logger.debug(`Webhook dedup: suppressed duplicate delivery for trigger=${trigger.triggerId} bodyHash=${bodyHash.slice(0, 12)}… — returning prior run ${claimRow.flowRunId}`, {
      triggerId: trigger.triggerId,
      org_id: trigger.organizationId,
      priorFlowRunId: claimRow.flowRunId,
    });

    const links = {
      self: `/webhooks/${trigger.flowId}/${trigger.triggerId}/runs/${claimRow.flowRunId}`,
      status: `/webhooks/${trigger.flowId}/${trigger.triggerId}/runs/${claimRow.flowRunId}`,
    };
    return {
      flowRunId: claimRow.flowRunId,
      organizationId: trigger.organizationId,
      flowId: trigger.flowId,
      triggerId: trigger.triggerId,
      status: priorRun?.status ?? RunStatusENUM.QUEUED,
      enqueuedAt: claimRow.receivedAt.toISOString(),
      links,
    };
  }

  /**
   * Release a claim on the failure path. Logged, never thrown: the caller is
   * already unwinding with the enqueue's own error, which is the one worth
   * surfacing. A leaked claim self-heals when the dedup window elapses.
   */
  private async releaseClaimQuietly(webhookDeliveryId: string, args: { result: WebhookDeliveryResultENUM; status: number; latencyMs: number; errorMessage?: string | null }): Promise<void> {
    try {
      await this.delivery.releaseClaim(webhookDeliveryId, args);
    } catch (err) {
      this.logger.error(`Failed to release webhook dedup claim ${webhookDeliveryId} — retries of this body are suppressed until the dedup window elapses: ${(err as Error).message}`);
    }
  }

  private async recordReject(args: {
    organizationId: string | null;
    triggerId: string | null;
    flowId: string | null;
    result: WebhookDeliveryResultENUM;
    status: number;
    startedAt: number;
    sigHeaderRaw: string | undefined;
    bodyHash: string;
    sourceIp: string | null;
    userAgent: string | null;
    errorMessage?: string | null;
    verified?: boolean;
  }): Promise<void> {
    await this.delivery.record({
      verified: args.verified ?? false,
      organizationId: args.organizationId,
      triggerId: args.triggerId,
      flowId: args.flowId,
      flowRunId: null,
      result: args.result,
      status: args.status,
      latencyMs: Date.now() - args.startedAt,
      sourceIp: args.sourceIp,
      userAgent: args.userAgent,
      bodyHash: args.bodyHash,
      sigHeader: this.redactSig(args.sigHeaderRaw),
      errorMessage: args.errorMessage ?? null,
    });
    await this.events.sendMessage('webhook.rejected', {
      triggerId: args.triggerId,
      flowId: args.flowId,
      organizationId: args.organizationId,
      result: args.result,
    });
  }

  private redactSig(value: string | undefined): string | null {
    if (!value) return null;
    return redactSignatureHeader(value);
  }
}
