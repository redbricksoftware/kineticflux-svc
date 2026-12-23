import { Controller, GoneException, Headers, HttpStatus, InternalServerErrorException, Logger, Param, ParseUUIDPipe, Post, Req, ServiceUnavailableException, UnauthorizedException, UseGuards } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { Trigger, RunTriggerENUM, WebhookDeliveryResultENUM } from '@kineticflux/shared-dto';
import type { Request } from 'express';
import { DataSource, Repository } from 'typeorm';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { RunsEnqueueService } from '../../runs/services/runsEnqueue.service.js';
import { PostCommitEnqueueError } from '../../runs/exceptions/postCommitEnqueue.exception.js';
import { Public } from '../../auth/decorators/public.decorator.js';
import { timingSafeEqual, createHmac } from 'node:crypto';
import { deriveSlackChatSession, normalizeSessionKeyStrategy, shouldDropSlackEvent } from './slack-chat-session.js';
import { WebhookRateLimitGuard } from '../../triggers/guards/webhook-rate-limit.guard.js';
import { VendorWebhookDeliveries, vendorWebhookRequest } from '../../triggers/services/vendorWebhookDeliveries.service.js';
import { awaitsVendorSecret } from '../../triggers/services/connectorWebhookTriggers.js';

// ---------------------------------------------------------------------------
// Signature verification — Slack Events API scheme
// ---------------------------------------------------------------------------

/**
 * Maximum allowed age (in seconds) for a Slack request timestamp.
 * Requests with a timestamp older than 5 minutes are rejected to prevent
 * replay attacks.
 */
const MAX_TIMESTAMP_AGE_SECONDS = 5 * 60;

/**
 * SECURITY (svc-15-F4): Validate the Slack timestamp BEFORE any DB or Vault
 * work.  The timestamp check requires no secret — it gates expensive work for
 * zero auth bypass risk.  A valid timestamp with a wrong signature still fails
 * after the Vault read; this only fast-rejects obviously-stale/spoofed requests.
 *
 * Returns false if the timestamp is missing, non-numeric, or outside the ±5min
 * replay window.
 */
function isSlackTimestampFresh(timestamp: string, nowSeconds: number = Math.floor(Date.now() / 1000)): boolean {
  const tsSeconds = parseInt(timestamp, 10);
  return !isNaN(tsSeconds) && Math.abs(nowSeconds - tsSeconds) <= MAX_TIMESTAMP_AGE_SECONDS;
}

/**
 * Verify a Slack Events API webhook signature.
 *
 * Slack's signing scheme (https://api.slack.com/authentication/verifying-requests-from-slack):
 *   basestring = "v0:{X-Slack-Request-Timestamp}:{rawBody}"
 *   expected   = "v0=" + HMAC-SHA256(key=signingSecret, data=basestring, encoding=hex)
 *
 * Comparison is performed with `crypto.timingSafeEqual` to avoid timing
 * side-channels. The timestamp replay guard runs BEFORE the HMAC so we
 * avoid computing the HMAC for obviously stale requests.
 *
 * @param rawBody         Raw request body bytes (byte-exact, before any JSON parsing)
 * @param timestamp       Value of X-Slack-Request-Timestamp header (Unix epoch seconds)
 * @param signature       Value of X-Slack-Signature header (e.g. "v0=abc...")
 * @param signingSecret   Per-app Signing Secret from the Slack App dashboard
 * @param nowSeconds      Current time in seconds (injectable for testing)
 */
function verifySlackSignature(rawBody: string, timestamp: string, signature: string, signingSecret: string, nowSeconds: number = Math.floor(Date.now() / 1000)): boolean {
  // 1. Replay guard: reject requests older than 5 minutes (or in the future
  //    by more than 5 minutes, which would indicate clock skew / spoofing).
  const tsSeconds = parseInt(timestamp, 10);
  if (isNaN(tsSeconds) || Math.abs(nowSeconds - tsSeconds) > MAX_TIMESTAMP_AGE_SECONDS) {
    return false;
  }

  // 2. Compute expected signature using Slack's canonical basestring.
  const sigBase = `v0:${timestamp}:${rawBody}`;
  const expectedHex = createHmac('sha256', signingSecret).update(sigBase, 'utf8').digest('hex');
  const expected = `v0=${expectedHex}`;

  // 3. Constant-time comparison (MANDATORY per security spec).
  //    Buffer lengths must match; a length mismatch leaks no bit info since
  //    the expected value is always `v0=` + 64 hex chars = 67 bytes.
  const expectedBuf = Buffer.from(expected, 'utf8');
  const actualBuf = Buffer.from(signature, 'utf8');

  if (expectedBuf.length !== actualBuf.length) {
    return false;
  }

  return timingSafeEqual(expectedBuf, actualBuf);
}

// ---------------------------------------------------------------------------
// Payload normalisation
// ---------------------------------------------------------------------------

interface SlackTriggerConfig {
  eventTypes?: string[];
  [key: string]: unknown;
}

/**
 * The chat trigger's manifest component id, as TriggerSyncService stamps it into
 * `Trigger.config.componentId`. Deciding the chat branch on this rather than on
 * a config field a client can PATCH is what keeps the two branches from being
 * reroutable from outside.
 */
const SLACK_CHAT_TRIGGER_COMPONENT_ID = 'slack.slack_chat_trigger';

/**
 * The events trigger's manifest component id, as TriggerSyncService stamps it into
 * `Trigger.config.componentId`. One of the two positive discriminators the ingress
 * gate uses to decide a delivery actually targets a Slack trigger (slack-4) rather
 * than another connector's array-config trigger that merely resembles one.
 */
const SLACK_EVENTS_TRIGGER_COMPONENT_ID = 'slack.slack_events_trigger';

/**
 * Does this already-signature-verified delivery match the trigger's configured
 * event-type filter? An empty (or absent) array means "accept all".
 *
 * Shared by BOTH ingress branches on purpose. The chat branch used to skip the
 * filter entirely and rely on `shouldDropSlackEvent`'s hardcoded
 * `message`/`app_mention` acceptance, so a chat trigger configured for
 * `['app_mention']` still fired — and spent LLM credits — on every plain
 * channel message.
 *
 * The generic ingress's `matchesEventTypeFilter` additionally honours a legacy
 * singular `eventType` key. It is deliberately NOT adopted here: no Slack
 * authoring path writes that key, and honouring it would NARROW live triggers
 * whose stored config happens to carry a stale scalar. Filtering decides only
 * which VERIFIED deliveries are interesting — never whether one is authentic.
 */
function matchesConfiguredEventTypes(cfg: SlackTriggerConfig, payloadEventType: string): boolean {
  const configured: string[] = Array.isArray(cfg.eventTypes) ? cfg.eventTypes : [];
  return configured.length === 0 || configured.includes(payloadEventType);
}

/**
 * Outcome of claiming one (triggerId, eventId) Slack delivery.
 *
 * - `CLAIMED`             — this request owns the delivery and must process it.
 * - `DUPLICATE_ENQUEUED`  — a sibling delivery already ran `enqueue()` to
 *                           completion; answer 200 so Slack stops retrying.
 * - `RETRY_LATER`         — the claim is held but its owner has NOT confirmed
 *                           the enqueue yet (or the claim vanished under us).
 *                           Answer non-2xx so Slack retries; see
 *                           {@link SlackEventsTriggerController.claimSlackEvent}.
 */
type SlackClaimOutcome = 'CLAIMED' | 'DUPLICATE_ENQUEUED' | 'RETRY_LATER';

/**
 * How long a claim may sit un-confirmed before a retry may take it over.
 *
 * Bounds the crash window: a process that dies between claiming and confirming
 * would otherwise strand the claim until the retention prune (2h) and lose the
 * message.
 *
 * Placed against Slack's actual retry schedule — three attempts, "nearly
 * immediate", then +1 minute, then +5 minutes
 * (https://docs.slack.dev/apis/events-api/). Two minutes sits BETWEEN the
 * second and third: the first two retries of a merely-slow enqueue are asked to
 * come back rather than allowed to take a live claim from under it, and the
 * final retry can still recover a claim whose owner died.
 *
 * The 503s this produces cannot get an app's subscription auto-disabled: Slack
 * disables only when failures exceed 95% of attempts in 60 minutes, and never
 * below 1,000 events/hour.
 */
const CLAIM_TAKEOVER_AFTER = '2 minutes';

/**
 * Normalise a raw Slack Events API payload into the typed trigger output shape
 * that the runner's SlackEventsTrigger.build() expects via `ctx.inputs.data`.
 */
function normalizeSlackPayload(raw: unknown): {
  event: Record<string, unknown>;
  teamId: string;
  raw: unknown;
} {
  const p = raw as Record<string, unknown> | null | undefined;
  const event = (p?.['event'] ?? {}) as Record<string, unknown>;
  const teamId = typeof p?.['team_id'] === 'string' ? p['team_id'] : '';

  return {
    event: {
      type: typeof event['type'] === 'string' ? event['type'] : '',
      user: typeof event['user'] === 'string' ? event['user'] : undefined,
      channel: typeof event['channel'] === 'string' ? event['channel'] : undefined,
      ts: typeof event['ts'] === 'string' ? event['ts'] : undefined,
      text: typeof event['text'] === 'string' ? event['text'] : undefined,
    },
    teamId,
    raw,
  };
}

// ---------------------------------------------------------------------------
// Controller
// ---------------------------------------------------------------------------

/** Channel and ts name a message in a workspace. An event without them can only be told by its event_id. */
function claimKeyOfMessage(envelope: Record<string, unknown>, { channel, ts }: Record<string, unknown>): string | undefined {
  const { team_id: team, event_id: eventId } = envelope;
  if (typeof channel === 'string' && typeof ts === 'string') return `message:${typeof team === 'string' ? team : ''}:${channel}:${ts}`;
  return typeof eventId === 'string' ? eventId : undefined;
}

/**
 * Public Slack Events API webhook ingress. UNAUTHENTICATED at the framework
 * layer — the HMAC-SHA256 signature on the raw request body IS the auth,
 * verified inside this handler before any data is trusted or processed.
 *
 * Route: POST /triggers/slack/events/:triggerId
 *
 * Slack signing scheme (https://api.slack.com/authentication/verifying-requests-from-slack):
 *   basestring = "v0:{X-Slack-Request-Timestamp}:{rawBody}"
 *   expected   = "v0=" + HMAC-SHA256(key=signingSecret, data=basestring, encoding=hex)
 *
 * Replay protection: timestamp must be within ±5 minutes of current clock.
 *
 * url_verification: Slack sends this to confirm the endpoint URL. The
 * controller handles the challenge AFTER signature verification passes.
 * Returns 200 + { challenge } JSON for url_verification events.
 *
 * Response-contract note (C3): this controller answers 200 (not 204) for ALL
 * outcomes, intentionally diverging from the GitHub webhook controller's 204.
 * The reason is the url_verification handshake MUST return a JSON body
 * (`{ challenge }`), and 204 forbids a response body — so a single uniform
 * status across this controller's responses can only be 200. Slack treats any
 * 2xx as a successful delivery, so a 200 for normal (empty-body) events is
 * correct. `@HttpCode` is therefore intentionally omitted (NestJS defaults to
 * 200 for POST handlers that return a value/undefined).
 *
 * On normal events: 200 (after enqueueing a flow run, if the event type
 * matches the trigger config).
 * On signature mismatch or stale timestamp: 401.
 * On unknown triggerId: 401 (uniform — no enumeration).
 * On a VENDOR_MINTED trigger whose operator has not yet supplied the vendor's
 * signing secret: 401, uniform with every other pre-verification reject, with
 * an ERROR log naming the state. See the gate in `ingress`.
 * On a trigger with no signingSecretRef: 401, uniform with every other
 * pre-verification reject. Nothing about it is observable to the caller: a
 * misconfigured trigger and a nonexistent one answer identically, so the 401s
 * cannot be differenced to enumerate which triggerIds exist. The
 * misconfiguration is still surfaced to operators — as an ERROR log, not as a
 * distinguishable status code. Matches the generic ingress, which records the
 * same condition as ERROR and answers 401 (`webhookIngress.service.ts`, the
 * `if (!secret)` branch).
 * On a signingSecretRef that FAILS to resolve: 500 — that is a Vault/transport
 * fault, not a statement about this trigger, and it is reachable identically
 * for any triggerId, so it leaks nothing.
 */
@ApiTags('Webhooks')
@Controller('triggers/slack/events')
@Public()
// SECURITY (XC-webhooks-ingress-F4): apply per-trigger + per-IP rate limiting
// before any DB or Vault work.  The generic webhooks path uses WebhookRateLimitGuard
// (per-trigger fail-open + per-IP fail-closed).  Vendor controllers were missing
// this guard and fell back only on the coarse global 300/min/IP ThrottlerGuard,
// leaving the per-trigger flood cap entirely absent.
@UseGuards(WebhookRateLimitGuard)
export class SlackEventsTriggerController {
  private readonly logger = new Logger(SlackEventsTriggerController.name);

  constructor(
    @InjectRepository(Trigger, 'read') private readonly triggersRead: Repository<Trigger>,
    // Writer repo — used only to stamp `lastTriggeredAt` on accepted deliveries.
    @InjectRepository(Trigger) private readonly triggersWrite: Repository<Trigger>,
    private readonly secrets: SecretRefService,
    private readonly runs: RunsEnqueueService,
    @InjectDataSource() private readonly ds: DataSource,
    private readonly deliveries: VendorWebhookDeliveries,
  ) {}

  @ApiOperation({
    summary: 'Slack Events API webhook ingress (public, HMAC-SHA256 authed)',
    description: [
      '**Public route — no JWT auth.** The HMAC-SHA256 signature on the raw request body is the only auth.',
      '',
      'Slack sends `X-Slack-Signature: v0=<hex>` and `X-Slack-Request-Timestamp: <unix-epoch-seconds>`.',
      '',
      'The signing string is `v0:{timestamp}:{rawBody}`. A 5-minute replay window is enforced.',
      '',
      'For `url_verification` events (Slack endpoint URL confirmation), returns 200 + `{ challenge }` after signature check.',
      '',
      "For all other events, if the event type is in the trigger's eventTypes config (or config is empty = all), enqueues a flow run and returns 200 (Slack treats any 2xx as a successful delivery).",
    ].join('\n'),
  })
  @ApiHeader({ name: 'X-Slack-Signature', required: true, description: 'v0=<hex-encoded-HMAC-SHA256>.' })
  @ApiHeader({ name: 'X-Slack-Request-Timestamp', required: true, description: 'Unix epoch seconds (integer string).' })
  @ApiResponse({ status: 200, description: 'Signature valid. url_verification challenge echoed, or run enqueued (or event-type skipped).' })
  @ApiResponse({ status: 401, description: 'Signature invalid, stale timestamp, unknown trigger, or a trigger with no usable signing secret (all uniform — no enumeration).' })
  @ApiResponse({ status: 503, description: 'A concurrent delivery of the same event_id holds the dedup claim and has not yet confirmed its enqueue. Slack should retry.' })
  @Post(':triggerId')
  async ingress(@Param('triggerId', ParseUUIDPipe) triggerId: string, @Req() req: RawBodyRequest<Request>, @Headers('x-slack-signature') signature: string, @Headers('x-slack-request-timestamp') timestamp: string): Promise<unknown> {
    // Fail fast on missing auth headers — before any DB I/O.
    if (!signature || !timestamp) {
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    // SECURITY (svc-15-F4): reject stale/malformed timestamps BEFORE the DB
    // lookup and Vault read.  The timestamp check requires no secret, so it
    // gates expensive work for zero auth bypass risk.  A fresh-but-wrong
    // signature still fails after the Vault read — this only fast-rejects
    // obviously-replayed/spoofed requests upfront.
    if (!isSlackTimestampFresh(timestamp)) {
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    const request = vendorWebhookRequest(req);
    const rawBody = req.rawBody?.toString('utf8') ?? '';

    // Resolve the trigger row. Public path — look up by triggerId only (no
    // orgId in the URL). The signing secret provides the auth boundary.
    // Uniform 401 on unknown/non-matching triggers — a 404 would let an
    // attacker enumerate which triggerIds exist.
    const trigger = await this.triggersRead.findOne({ where: { triggerId } });
    if (!trigger) {
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    // slack-4: a delivery reaching this Slack-only route must belong to a Slack
    // trigger. `vendor` is the authoritative discriminator —
    // `buildConnectorWebhookSignatureConfig` stamps it onto EVERY connector webhook
    // trigger's config and it is reconciled on every flow save
    // (`CONNECTOR_MANAGED_SIGNATURE_KEYS`), so a real Slack row carries
    // vendor==='slack' while another connector's trigger carries its own vendor.
    // `componentId` is the chat branch's authority and is present on modern rows.
    // The OLD gate keyed only on `Array.isArray(eventTypes)`, but
    // `buildConnectorWebhookExtraConfig` writes `eventTypes:[]` for EVERY connector
    // webhook trigger (ADP included) — so a non-Slack array-config trigger passed
    // this gate and was rejected only later, incidentally, at the HMAC step. Now it
    // is cleanly identified up front and answered with the SAME uniform 401 as every
    // other pre-verification reject (no enumeration oracle).
    const cfg = trigger.config as SlackTriggerConfig;
    const cfgVendor = cfg?.['vendor'];
    const gateComponentId = cfg?.['componentId'];
    const isSlackTrigger =
      cfgVendor === 'slack' ||
      gateComponentId === SLACK_EVENTS_TRIGGER_COMPONENT_ID ||
      gateComponentId === SLACK_CHAT_TRIGGER_COMPONENT_ID ||
      // Legacy chat rows predate both tags: no componentId, a Slack-chat-specific
      // `sessionKeyStrategy` string (no other connector authors that key), so this
      // cannot admit a foreign vendor.
      (gateComponentId == null && typeof cfg?.['sessionKeyStrategy'] === 'string') ||
      // Back-compat for an untagged Slack row carrying ONLY the eventTypes array and
      // NO vendor tag. Every connector webhook trigger stamps a vendor, so this
      // admits only legacy/untagged Slack rows — never another vendor's array-config
      // trigger, which always declares its own (non-slack) vendor.
      (typeof cfgVendor !== 'string' && Array.isArray(cfg?.['eventTypes']));
    if (!isSlackTrigger) {
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    // HIGH-1 fail-closed gate (secslackgate-1-1) — the explicit counterpart of
    // the generic ingress's `awaitsVendorSecret` branch, which this controller
    // bypasses entirely by owning its own verification.
    //
    // Both Slack triggers are VENDOR_MINTED: Slack generates the Signing
    // Secret and the operator pastes it in via `setSigningSecret`. Until that
    // happens the row cannot verify anything, and a row reclassified by the
    // provenance change still carries the platform-minted `signingSecretRefId`
    // it was provisioned with. Without this gate such a row was rejected only
    // because 32 random bytes cannot reproduce Slack's HMAC — true, but an
    // accident of cryptography rather than a rule, and it left the operator
    // staring at a bare 401 with no way to tell "wrong secret" from "no secret
    // has ever been supplied".
    //
    // Placed AHEAD of the ref check and the Vault read so the state is decided
    // by provenance, not by whether a stale ref happens to resolve.
    //
    // The wire response is the SAME uniform 401 as every other reject on this
    // route — an unauthenticated caller must not be able to difference it into
    // an enumeration oracle. The ERROR log is the operator-facing half, and it
    // carries the generic ingress's wording verbatim so one search finds both.
    if (awaitsVendorSecret(trigger.config)) {
      this.logger.error(`Slack trigger ${triggerId} awaits a vendor-minted signing secret; no signature can be verified until it is supplied — rejecting as 401`, {
        triggerId,
        org_id: trigger.organizationId,
      });
      await this.deliveries.refusedUnverified(trigger, request, WebhookDeliveryResultENUM.ERROR, 'Trigger awaits a vendor-minted signing secret; no signature can be verified until it is supplied.');
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    // Resolve signing secret from Vault.
    //
    // SECURITY (roulette 1-3): a trigger with no signing secret is answered
    // with the SAME uniform 401 as an unknown trigger, not a 500. The 500 was
    // an enumeration oracle: it is thrown BEFORE signature verification, so an
    // unauthenticated caller could walk triggerIds with a garbage signature and
    // read "500 vs 401" as "this trigger exists (and is misconfigured) vs it
    // does not". The generic ingress already answers this condition with a
    // uniform 401; vendor controllers must match it. The ERROR log below is how
    // operators still see the misconfiguration.
    if (!trigger.signingSecretRefId) {
      this.logger.error(`Slack trigger ${triggerId} has no signingSecretRefId — cannot verify; rejecting as 401`);
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    let signingSecret: string;
    try {
      signingSecret = await this.secrets.resolve(trigger.organizationId, trigger.signingSecretRefId);
    } catch (err) {
      this.logger.error(`Failed to resolve signing secret for Slack trigger ${triggerId}: ${(err as Error).message}`);
      throw new InternalServerErrorException({ error: 'internal_error' });
    }

    // SECURITY (XC-webhooks-ingress-F2): reject an empty signing secret BEFORE
    // computing the HMAC.  HMAC with an empty key is publicly computable — any
    // caller can forge a valid signature.  The generic ingress enforces this at
    // `webhookIngress.service.ts` (its `if (!secret)` branch); vendor
    // controllers must match it. Named rather than line-numbered: the line
    // numbers this comment used to carry had already drifted by ~200 lines.
    if (!signingSecret) {
      this.logger.error(`Slack trigger ${triggerId} resolved an empty signing secret — rejecting as 401`);
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    // Verify HMAC-SHA256 signature + replay window.
    // SECURITY: constant-time comparison via verifySlackSignature.
    const ok = verifySlackSignature(rawBody, timestamp, signature, signingSecret);
    if (!ok) {
      await this.deliveries.refusedUnverified(trigger, request, WebhookDeliveryResultENUM.SIGNATURE_INVALID, 'Signature did not verify.');
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    // SECURITY (audit follow-up #9): check trigger.enabled AFTER signature
    // verification so that an unauthenticated caller cannot learn whether a
    // trigger is disabled vs unknown (both should appear identical to them).
    // Legitimate Slack deliveries (proven by valid HMAC) receive 410 Gone.
    if (!trigger.enabled) {
      await this.deliveries.refused(trigger, request, WebhookDeliveryResultENUM.TRIGGER_DISABLED, HttpStatus.GONE, null, 'Trigger is disabled.');
      throw new GoneException({ error: 'trigger_disabled' });
    }

    // Parse payload (safe to do post-signature).
    let payload: unknown;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      // Slack always sends valid JSON; log and silently discard.
      this.logger.warn(`Slack trigger ${triggerId}: invalid JSON body after signature passed`);
      return;
    }

    // A body that is valid JSON but not a JSON OBJECT (`null`, a number, a
    // string, an array) is not a Slack envelope. Guarded ONCE here rather than
    // per-dereference: `payload?.['type']` below is optional-chained but the
    // later `p['authorizations']` / `p['event_id']` reads are not, so a `null`
    // body used to survive the handshake check and then TypeError into a 500 —
    // reachable by anyone holding the signing secret, i.e. by Slack itself on a
    // malformed delivery. Answered exactly like the invalid-JSON path above:
    // warn and 200, so a sender that cannot be helped by retrying does not.
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      this.logger.warn(`Slack trigger ${triggerId}: non-object JSON body after signature passed`);
      return undefined;
    }

    const p = payload as Record<string, unknown>;

    // Handle Slack's url_verification handshake ONLY after signature passes.
    // Echo the challenge value back in a 200 JSON response.
    if (p['type'] === 'url_verification') {
      return { challenge: p['challenge'] };
    }

    // Event type from the event_callback envelope — read once, used by both the
    // chat branch and the event branch so the two apply the SAME filter.
    const event = (p['event'] ?? {}) as Record<string, unknown>;
    const payloadEventType = typeof event['type'] === 'string' ? event['type'] : '';

    // ---------------------------------------------------------------------------
    // Chat branch: SlackChatTrigger rows
    // ---------------------------------------------------------------------------
    // `componentId` is the authority. It is written by TriggerSyncService from
    // the vertex's own manifest, is absent from `WebhookTriggerConfigDTO` (so
    // the ValidationPipe whitelists away any client attempt to set it), and is
    // healed onto older rows on every flow save.
    //
    // The presence of `sessionKeyStrategy` remains a FALLBACK, used only for a
    // row carrying no componentId at all — the shape that predates trigger
    // tagging. It must not be the primary test now that the key is a whitelisted
    // DTO field: a client could otherwise PATCH `sessionKeyStrategy` onto their
    // `slack_events_trigger` and silently reroute it into this branch, where its
    // component would be handed a ChatInbound payload it cannot read.
    const cfgUnknown = trigger.config;
    const rawSessionKeyStrategy = cfgUnknown['sessionKeyStrategy'];
    const componentId = cfgUnknown['componentId'];
    // `== null` rather than `=== undefined`: the fallback exists for legacy and
    // hand-written rows, and a hand-written jsonb can carry an explicit null.
    const isChat = componentId === SLACK_CHAT_TRIGGER_COMPONENT_ID || (componentId == null && typeof rawSessionKeyStrategy === 'string');

    if (isChat) {
      // Bot user id from the Slack envelope authorizations[].user_id — needed
      // to drop the bot's own messages and prevent reply loops.
      const auths = Array.isArray(p['authorizations']) ? (p['authorizations'] as Array<Record<string, unknown>>) : [];
      const botUserId = typeof auths[0]?.['user_id'] === 'string' ? auths[0]['user_id'] : undefined;

      // Loop / noise guard: drop the bot's own messages, bot_id messages,
      // edit/delete subtypes, non-message types, empty text.
      if (shouldDropSlackEvent(p, botUserId)) return undefined;

      // The trigger's OWN event-type filter, which this branch used to skip
      // (roulette 1-1). `shouldDropSlackEvent` accepts `message` and
      // `app_mention` unconditionally — that is a loop/noise guard, not the
      // author's subscription — so an `['app_mention']` chat bot fired, and
      // paid an LLM turn, for every plain message in the channel. Applied
      // BEFORE the dedup claim so a filtered-out event does not consume one.
      if (!matchesConfiguredEventTypes(await this.deliveries.filterSettings(trigger, request, payloadEventType), payloadEventType)) {
        await this.deliveries.ignore(trigger, request, payloadEventType);
        // Valid delivery, not subscribed. 200 so Slack does not retry.
        return undefined;
      }

      // Duplicate-delivery guard: one reply per message. Slack sends the message
      // again on a timeout, and sends a mention twice, as `message` and as
      // `app_mention` with an event_id each (svc-042-02), so the message is claimed
      // and not the event. See {@link claimSlackEvent} for the ordering rationale.
      const eventId = claimKeyOfMessage(p, event);
      if (eventId) {
        const outcome = await this.claimSlackEvent(triggerId, eventId);
        if (outcome === 'DUPLICATE_ENQUEUED') return undefined;
        if (outcome === 'RETRY_LATER') throw new ServiceUnavailableException({ error: 'delivery_in_flight' });
      }

      // roulette 1-2: honour the configured strategy. CUSTOM (and any
      // unrecognised value) cannot be evaluated here — see
      // {@link normalizeSessionKeyStrategy} — so it is logged at ERROR and
      // falls back to the schema default rather than silently pretending the
      // stored setting was THREAD all along.
      const { strategy, unsupported } = normalizeSessionKeyStrategy(rawSessionKeyStrategy);
      if (unsupported !== null) {
        this.logger.error(`Slack chat trigger ${triggerId} is configured with sessionKeyStrategy=${unsupported}, which this ingress cannot evaluate — falling back to THREAD. Conversation memory will be thread-scoped, not as configured.`, {
          triggerId,
          org_id: trigger.organizationId,
        });
      }

      const chat = deriveSlackChatSession(p, strategy);
      let flowRunId: string;
      try {
        ({ flowRunId } = await this.runs.enqueue({
          organizationId: trigger.organizationId,
          flowId: trigger.flowId,
          triggeredBy: RunTriggerENUM.WEBHOOK,
          triggerId: trigger.triggerId,
          triggerVertexId: trigger.vertexId,
          sessionId: chat.sessionId,
          principalId: chat.principalId,
          inputs: {
            [trigger.vertexId]: {
              data: JSON.stringify({
                text: chat.text,
                sender: { id: chat.senderId, name: chat.senderId },
                sessionId: chat.sessionId,
                principalId: chat.principalId,
                principalType: chat.principalType,
                channelKind: chat.channelKind,
                channelRef: chat.channelRef,
                raw: payload,
              }),
            },
          },
        }));
      } catch (err) {
        // slack-1: WHERE the enqueue failed decides whether to release the claim.
        if (err instanceof PostCommitEnqueueError) {
          // The FlowRun IS durably committed — only the post-commit queue hand-off
          // failed, and the reconciler (reconcileStaleQueuedRuns) is the
          // guaranteed backstop that re-enqueues it. Releasing the claim here would
          // let Slack's retry create a SECOND run for the same event_id (double
          // LLM/credit spend) while the reconciler independently re-runs the first.
          // So CONFIRM the claim instead (a run exists) and answer 200; Slack's
          // retry then dedups to DUPLICATE_ENQUEUED rather than re-claiming.
          if (eventId) await this.confirmSlackEventEnqueued(triggerId, eventId);
          await this.deliveries.accepted(trigger, request, payloadEventType, err.flowRunId);
          await this.stampLastTriggeredAt(trigger);
          this.logger.warn(`Slack trigger ${triggerId}: run ${err.flowRunId} committed but post-commit enqueue failed — claim confirmed, boot reconciler will re-enqueue; NOT releasing (a release would let a retry duplicate the run)`);
          return undefined;
        }
        // PRE-commit failure: a claim we hold for a run that was NEVER created would
        // strand the message (SVC-BUG-302's failure mode). Release it so Slack's
        // retry can re-claim and create the run.
        if (eventId) await this.releaseSlackEvent(triggerId, eventId);
        await this.deliveries.failed(trigger, request, payloadEventType, err);
        throw err;
      }

      // Confirm the claim (the run exists) so a later retry of the same
      // event_id is answered 200 instead of being told to retry.
      if (eventId) await this.confirmSlackEventEnqueued(triggerId, eventId);
      await this.deliveries.accepted(trigger, request, payloadEventType, flowRunId);
      await this.stampLastTriggeredAt(trigger);

      return undefined;
    }

    // slack-2: only genuine event deliveries start runs on the events branch. Slack
    // also POSTs OTHER signed envelopes to this same URL — most notably
    // `app_rate_limited` — which carry no `event` (so no type to filter on) and no
    // `event_id` (so no dedup claim), and would otherwise start a spurious run under
    // the default accept-all filter. `url_verification` is already handled above and
    // the chat branch is already gated by `shouldDropSlackEvent`'s type check; the
    // events branch needs its own guard. Non-`event_callback` → 200, no run.
    if (p['type'] !== 'event_callback') {
      return undefined;
    }

    // Apply event-type filter from trigger config. An empty array means
    // "accept all event types".
    if (!matchesConfiguredEventTypes(await this.deliveries.filterSettings(trigger, request, payloadEventType), payloadEventType)) {
      await this.deliveries.ignore(trigger, request, payloadEventType);
      // Valid delivery but this trigger is not subscribed to this event type.
      // Return 200 (empty body) so Slack does not retry.
      return undefined;
    }

    // Duplicate-delivery guard for the non-chat event branch (XC-webhooks-ingress-F3).
    // GitHub and the generic path both dedup; the Slack event-trigger branch was
    // the outlier.  Slack retries up to 3× on slow (>3s) or non-2xx responses,
    // re-sending the same event_id — without dedup a successful-but-slow enqueue
    // fires a second run.  Same atomic claim as the chat branch.
    const eventBranchEventId = typeof p['event_id'] === 'string' ? p['event_id'] : undefined;
    if (eventBranchEventId) {
      const outcome = await this.claimSlackEvent(triggerId, eventBranchEventId);
      if (outcome === 'DUPLICATE_ENQUEUED') return undefined;
      if (outcome === 'RETRY_LATER') throw new ServiceUnavailableException({ error: 'delivery_in_flight' });
    }

    // Normalise the payload into the typed trigger output shape.
    const normalized = normalizeSlackPayload(payload);

    let flowRunId: string;
    try {
      ({ flowRunId } = await this.runs.enqueue({
        organizationId: trigger.organizationId,
        flowId: trigger.flowId,
        triggeredBy: RunTriggerENUM.WEBHOOK,
        triggerId: trigger.triggerId,
        triggerVertexId: trigger.vertexId,
        inputs: {
          [trigger.vertexId]: { data: JSON.stringify(normalized) },
        },
      }));
    } catch (err) {
      // slack-1: same pre-commit / post-commit split as the chat branch above.
      if (err instanceof PostCommitEnqueueError) {
        // Run committed; only the post-commit queue hand-off failed. Confirm the
        // claim (not release) so a Slack retry dedups instead of creating a second
        // run, and let the boot reconciler re-enqueue the committed run.
        if (eventBranchEventId) await this.confirmSlackEventEnqueued(triggerId, eventBranchEventId);
        await this.deliveries.accepted(trigger, request, payloadEventType, err.flowRunId);
        await this.stampLastTriggeredAt(trigger);
        this.logger.warn(`Slack trigger ${triggerId}: run ${err.flowRunId} committed but post-commit enqueue failed — claim confirmed, boot reconciler will re-enqueue; NOT releasing (a release would let a retry duplicate the run)`);
        return undefined;
      }
      // PRE-commit failure: the run was never created. Release so Slack's retry can.
      if (eventBranchEventId) await this.releaseSlackEvent(triggerId, eventBranchEventId);
      await this.deliveries.failed(trigger, request, payloadEventType, err);
      throw err;
    }

    if (eventBranchEventId) await this.confirmSlackEventEnqueued(triggerId, eventBranchEventId);
    await this.deliveries.accepted(trigger, request, payloadEventType, flowRunId);
    await this.stampLastTriggeredAt(trigger);

    // Return undefined — NestJS sends 200 with empty body by default.
    // The @HttpCode decorator is intentionally omitted here so url_verification
    // (above) can return 200 + JSON. For normal events, respond 200 (Slack
    // considers any 2xx as successful delivery). See the class-level
    // response-contract note for why this controller uses 200, not 204.
    return undefined;
  }

  /**
   * Stamp `lastTriggeredAt` for an accepted delivery.
   *
   * The generic ingress does this (`webhookIngress.service.ts`, right after the
   * enqueue); the vendor controllers did not, so a working Slack/GitHub trigger
   * read "never fired" in the editor forever.
   *
   * DELIBERATE DIVERGENCE from the generic path, which lets this UPDATE throw:
   * here the run is already enqueued, so a 5xx would tell Slack the delivery
   * failed and provoke a retry for a run that already exists. That is the same
   * argument the generic path itself makes one statement later, for its own
   * `attachRunToClaim` audit write. A failed stamp costs a stale editor
   * timestamp; a failed delivery costs a duplicate reply.
   *
   * Awaited rather than fire-and-forget: an un-awaited rejection here would be
   * an unhandled promise rejection, and the write is a single indexed UPDATE.
   */
  private async stampLastTriggeredAt(trigger: Trigger): Promise<void> {
    try {
      // Belt-and-braces org-scoping, matching every other query on this path:
      // triggerId is the globally-unique PK, and the org is already in hand.
      await this.triggersWrite.update({ triggerId: trigger.triggerId, organizationId: trigger.organizationId }, { lastTriggeredAt: new Date() });
    } catch (err) {
      this.logger.error(`Failed to stamp lastTriggeredAt for Slack trigger ${trigger.triggerId}: ${(err as Error).message}`, { triggerId: trigger.triggerId, org_id: trigger.organizationId });
    }
  }

  /**
   * Atomically claim one (triggerId, eventId) delivery, reporting whether THIS
   * request owns it, whether a sibling delivery already completed it, or
   * whether the caller should ask Slack to come back later.
   *
   * SVC-BUG-301 — the claim is the INSERT, and it happens BEFORE `enqueue()`.
   *
   * The previous shape was check-then-act: `SELECT` → `enqueue()` → `INSERT …
   * ON CONFLICT DO NOTHING`. Slack redelivers the same `event_id` after 3s (and
   * on any non-2xx), so whenever the first handler was still inside `enqueue()`
   * when the retry's `SELECT` ran — realistic under load, budget-gate latency
   * or Redis contention — both observed an empty table, both enqueued, and the
   * two INSERTs collided harmlessly afterwards. Result: two FlowRuns for one
   * Slack event, i.e. a duplicate bot reply posted to the channel and double
   * LLM/credit spend on the chat branch.
   *
   * `INSERT … ON CONFLICT DO NOTHING RETURNING` is the arbiter: the composite
   * PRIMARY KEY ("triggerId","eventId") serializes concurrent deliveries at the
   * row level and `RETURNING` yields a row ONLY to the delivery that actually
   * inserted. There is no window between deciding and claiming because they are
   * the same statement.
   *
   * The ordering this replaces was deliberate (svc-15-F1: insert-first risked
   * losing the message when `enqueue()` threw) — that property is preserved by
   * {@link releaseSlackEvent}, which compensates the claim on the PRE-commit
   * failure path (the run was never created) instead of never taking it. A
   * POST-commit failure ({@link PostCommitEnqueueError}) does the opposite —
   * slack-1: the run IS committed, so the claim is CONFIRMED, not released, and
   * the boot reconciler re-enqueues it; releasing there would let a retry create
   * a duplicate run.
   *
   * The PK is (triggerId, eventId) so each trigger dedupes its own deliveries
   * independently — two triggers in the same workspace receiving the same Slack
   * event_id do not block each other (svc-15-F2).
   *
   * ---------------------------------------------------------------------------
   * WHY THE CLAIM CARRIES STATE (`enqueuedAt`) — roulette 1-4
   * ---------------------------------------------------------------------------
   * Holding the claim is not the same as having enqueued the run, and answering
   * a retry 200 for a claim that is merely HELD lost messages:
   *
   *   1. delivery #1 claims, enters `enqueue()`, and is slow (>3s).
   *   2. Slack times out and retries; delivery #2 loses the claim and — under
   *      the old code — answered 200. Slack considers the event delivered and
   *      schedules no further retry.
   *   3. delivery #1's `enqueue()` throws. It releases the claim and 500s, but
   *      nobody is listening: Slack already accepted #2's 200.
   *
   * Net effect: the compensating release worked perfectly and the message was
   * still lost forever, with no run and no retry. The release can only invite a
   * retry that has not already been answered.
   *
   * `enqueuedAt` closes it. A claim is confirmed only once the run exists
   * ({@link confirmSlackEventEnqueued}), so a losing delivery can tell the two
   * cases apart: confirmed → a genuine duplicate, answer 200; unconfirmed → the
   * outcome is not yet known, answer non-2xx so Slack retries. Slack retries on
   * any non-2xx, and by its next attempt (~1 min) the owner has either
   * confirmed (→ 200) or released (→ the retry claims it and runs).
   *
   * A dead owner cannot strand the delivery either: a claim left unconfirmed
   * for {@link CLAIM_TAKEOVER_AFTER} is taken over by the next retry. The
   * takeover is itself a conditional UPDATE, so two simultaneous retries cannot
   * both win it — the loser sees the bumped `processedAt` and backs off.
   *
   * RESIDUAL, accepted: if the process dies between claiming and confirming AND
   * Slack exhausts its retries inside the takeover window, the message is still
   * lost — but loudly (503s in the delivery logs) rather than silently (a 200
   * for a run that never existed).
   */
  private async claimSlackEvent(triggerId: string, eventId: string): Promise<SlackClaimOutcome> {
    // DataSource.query() returns Promise<any>; cast explicitly to avoid
    // no-unsafe-assignment / no-unsafe-member-access from ESLint.
    const claimed = (await this.ds.query('INSERT INTO slack_processed_events ("triggerId", "eventId") VALUES ($1, $2) ON CONFLICT ("triggerId", "eventId") DO NOTHING RETURNING "eventId"', [triggerId, eventId])) as unknown as Array<unknown>;
    if (claimed.length > 0) return 'CLAIMED';

    // Lost the insert. Take the claim over only if it is BOTH unconfirmed and
    // older than the takeover window — the predicate is the arbiter, so a
    // second retry racing this one finds `processedAt` already bumped and does
    // not also win it.
    //
    // WRAPPED IN A CTE FOR ITS RESULT SHAPE, not for readability. TypeORM's
    // `query()` returns plain rows for a SELECT or an INSERT … RETURNING, but
    // `[rows, rowCount]` for a bare UPDATE … RETURNING — a TWO-element array
    // even when the UPDATE matched nothing. Read with `.length`, that reports
    // "taken over" on every lost claim, which re-enqueues every retry and turns
    // this guard into the duplicate-run bug it exists to prevent. Making the
    // outer command a SELECT restores the plain-rows shape. Verified against
    // real Postgres and pinned by `slackEventClaim.int-spec.ts`; the unit
    // spec's stand-in models the semantics, so it cannot see this.
    const takenOver = (await this.ds.query(
      'WITH taken AS (UPDATE slack_processed_events SET "processedAt" = now() WHERE "triggerId" = $1 AND "eventId" = $2 AND "enqueuedAt" IS NULL AND "processedAt" < now() - $3::interval RETURNING "eventId") SELECT "eventId" FROM taken',
      [triggerId, eventId, CLAIM_TAKEOVER_AFTER],
    )) as unknown as Array<unknown>;
    if (takenOver.length > 0) {
      this.logger.warn(`Slack trigger ${triggerId}: took over an unconfirmed dedup claim for event ${eventId} older than ${CLAIM_TAKEOVER_AFTER} — the previous delivery never confirmed an enqueue`);
      return 'CLAIMED';
    }

    const rows = (await this.ds.query('SELECT "enqueuedAt" FROM slack_processed_events WHERE "triggerId" = $1 AND "eventId" = $2', [triggerId, eventId])) as unknown as Array<{ enqueuedAt: Date | null } | undefined>;
    // A row that vanished between the two statements was released by its owner
    // after a failed enqueue. Treated as RETRY_LATER rather than re-claimed
    // here: Slack's next attempt takes it cleanly, and a retry loop inside a
    // public ingress handler is not worth the rarity of this interleaving.
    if (rows[0]?.enqueuedAt != null) return 'DUPLICATE_ENQUEUED';
    return 'RETRY_LATER';
  }

  /**
   * Confirm a claim once the run exists, so later retries of the same event_id
   * are answered as genuine duplicates rather than told to come back.
   *
   * Best-effort: the run is already enqueued, so a failed UPDATE must not fail
   * the delivery. The cost of swallowing is that a retry of this exact event —
   * which Slack only sends if our 200 was lost — is answered 503 until the
   * takeover window elapses, rather than 200. The cost of NOT swallowing is a
   * duplicate run for a delivery that actually succeeded.
   */
  private async confirmSlackEventEnqueued(triggerId: string, eventId: string): Promise<void> {
    try {
      await this.ds.query('UPDATE slack_processed_events SET "enqueuedAt" = now() WHERE "triggerId" = $1 AND "eventId" = $2', [triggerId, eventId]);
    } catch (err) {
      this.logger.error(`Failed to confirm Slack dedup claim trigger=${triggerId} event=${eventId} — retries of this event will be asked to come back until the takeover window elapses: ${(err as Error).message}`);
    }
  }

  /**
   * Compensating release for a claim whose enqueue failed BEFORE the FlowRun row
   * was committed (slack-1: a PRE-commit failure — the run was never created), so
   * Slack's retry re-claims and creates it rather than being silently swallowed.
   *
   * A POST-commit failure ({@link PostCommitEnqueueError}) deliberately does NOT
   * reach here: the run IS durably committed and the boot reconciler is its
   * backstop, so the caller CONFIRMS the claim ({@link confirmSlackEventEnqueued})
   * instead — releasing there would let Slack's retry create a duplicate run.
   *
   * Best-effort: a failed DELETE is logged, not thrown — the caller is already
   * unwinding with the enqueue's own error, which is the more useful one to
   * surface, and a leaked claim self-heals when the retention prune runs.
   */
  private async releaseSlackEvent(triggerId: string, eventId: string): Promise<void> {
    try {
      await this.ds.query('DELETE FROM slack_processed_events WHERE "triggerId" = $1 AND "eventId" = $2', [triggerId, eventId]);
    } catch (err) {
      this.logger.error(`Failed to release Slack dedup claim trigger=${triggerId} event=${eventId} — the retry will be suppressed until the prune window elapses: ${(err as Error).message}`);
    }
  }
}
