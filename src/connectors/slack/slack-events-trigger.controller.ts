import { Controller, GoneException, Headers, InternalServerErrorException, Logger, Param, ParseUUIDPipe, Post, Req, UnauthorizedException, UseGuards } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { Trigger, RunTriggerENUM } from '@kineticflux/shared-dto';
import type { Request } from 'express';
import { DataSource, Repository } from 'typeorm';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { RunsEnqueueService } from '../../runs/services/runsEnqueue.service.js';
import { Public } from '../../auth/decorators/public.decorator.js';
import { timingSafeEqual, createHmac } from 'node:crypto';
import { deriveSlackChatSession, shouldDropSlackEvent } from './slack-chat-session.js';
import { WebhookRateLimitGuard } from '../../triggers/guards/webhook-rate-limit.guard.js';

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
 * On valid signature but no matching signingSecretRef: 500 (config error).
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
    private readonly secrets: SecretRefService,
    private readonly runs: RunsEnqueueService,
    @InjectDataSource() private readonly ds: DataSource,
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
  @ApiResponse({ status: 401, description: 'Signature invalid, stale timestamp, or unknown trigger.' })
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

    const rawBody = req.rawBody?.toString('utf8') ?? '';

    // Resolve the trigger row. Public path — look up by triggerId only (no
    // orgId in the URL). The signing secret provides the auth boundary.
    // Uniform 401 on unknown/non-matching triggers — a 404 would let an
    // attacker enumerate which triggerIds exist.
    const trigger = await this.triggersRead.findOne({ where: { triggerId } });
    if (!trigger) {
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    // Slack triggers are identified by having a config.eventTypes field (array,
    // possibly empty). A generic KF webhook trigger does not carry this field.
    const cfg = trigger.config as SlackTriggerConfig;
    if (!Array.isArray(cfg?.['eventTypes'])) {
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    // Resolve signing secret from Vault.
    if (!trigger.signingSecretRefId) {
      this.logger.error(`Slack trigger ${triggerId} has no signingSecretRefId — cannot verify`);
      throw new InternalServerErrorException({ error: 'internal_error' });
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
    // webhookIngress.service.ts:285-306; vendor controllers must match it.
    if (!signingSecret) {
      this.logger.error(`Slack trigger ${triggerId} resolved an empty signing secret — rejecting as 401`);
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    // Verify HMAC-SHA256 signature + replay window.
    // SECURITY: constant-time comparison via verifySlackSignature.
    const ok = verifySlackSignature(rawBody, timestamp, signature, signingSecret);
    if (!ok) {
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    // SECURITY (audit follow-up #9): check trigger.enabled AFTER signature
    // verification so that an unauthenticated caller cannot learn whether a
    // trigger is disabled vs unknown (both should appear identical to them).
    // Legitimate Slack deliveries (proven by valid HMAC) receive 410 Gone.
    if (!trigger.enabled) {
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

    const p = payload as Record<string, unknown>;

    // Handle Slack's url_verification handshake ONLY after signature passes.
    // Echo the challenge value back in a 200 JSON response.
    if (p?.['type'] === 'url_verification') {
      return { challenge: p['challenge'] };
    }

    // ---------------------------------------------------------------------------
    // Chat branch: triggers with config.sessionKeyStrategy (SlackChatTrigger)
    // ---------------------------------------------------------------------------
    const cfgUnknown = trigger.config;
    const isChat = typeof cfgUnknown['sessionKeyStrategy'] === 'string';

    if (isChat) {
      // Bot user id from the Slack envelope authorizations[].user_id — needed
      // to drop the bot's own messages and prevent reply loops.
      const auths = Array.isArray(p['authorizations']) ? (p['authorizations'] as Array<Record<string, unknown>>) : [];
      const botUserId = typeof auths[0]?.['user_id'] === 'string' ? auths[0]['user_id'] : undefined;

      // Loop / noise guard: drop the bot's own messages, bot_id messages,
      // edit/delete subtypes, non-message types, empty text.
      if (shouldDropSlackEvent(p, botUserId)) return undefined;

      // Duplicate-delivery guard: Slack retries on timeout. Dedupe on event_id
      // so we never post a second reply for the same delivery attempt.
      // See {@link claimSlackEvent} for the ordering rationale.
      const eventId = typeof p['event_id'] === 'string' ? p['event_id'] : undefined;
      if (eventId && !(await this.claimSlackEvent(triggerId, eventId))) {
        return undefined; // another delivery of this event holds the claim
      }

      const chat = deriveSlackChatSession(p);
      try {
        await this.runs.enqueue({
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
        });
      } catch (err) {
        // Compensate: a claim we hold for a run that was never created would
        // strand the message (SVC-BUG-302's failure mode).
        if (eventId) await this.releaseSlackEvent(triggerId, eventId);
        throw err;
      }

      return undefined;
    }

    // Extract the event type from the event_callback envelope.
    const event = (p?.['event'] ?? {}) as Record<string, unknown>;
    const payloadEventType = typeof event['type'] === 'string' ? event['type'] : '';

    // Apply event-type filter from trigger config. An empty array means
    // "accept all event types".
    const configuredEventTypes: string[] = Array.isArray(cfg.eventTypes) ? cfg.eventTypes : [];
    if (configuredEventTypes.length > 0 && !configuredEventTypes.includes(payloadEventType)) {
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
    if (eventBranchEventId && !(await this.claimSlackEvent(triggerId, eventBranchEventId))) {
      return undefined; // another delivery of this event holds the claim
    }

    // Normalise the payload into the typed trigger output shape.
    const normalized = normalizeSlackPayload(payload);

    try {
      await this.runs.enqueue({
        organizationId: trigger.organizationId,
        flowId: trigger.flowId,
        triggeredBy: RunTriggerENUM.WEBHOOK,
        triggerId: trigger.triggerId,
        triggerVertexId: trigger.vertexId,
        inputs: {
          [trigger.vertexId]: { data: JSON.stringify(normalized) },
        },
      });
    } catch (err) {
      if (eventBranchEventId) await this.releaseSlackEvent(triggerId, eventBranchEventId);
      throw err;
    }

    // Return undefined — NestJS sends 200 with empty body by default.
    // The @HttpCode decorator is intentionally omitted here so url_verification
    // (above) can return 200 + JSON. For normal events, respond 200 (Slack
    // considers any 2xx as successful delivery). See the class-level
    // response-contract note for why this controller uses 200, not 204.
    return undefined;
  }

  /**
   * Atomically claim one (triggerId, eventId) delivery. Returns true when THIS
   * request won the claim and must therefore process the event; false when
   * another delivery of the same Slack event already holds it.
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
   * {@link releaseSlackEvent}, which compensates the claim on the failure path
   * instead of never taking it. The residual exposure is a process death
   * between the claim and the enqueue failure; the retention prune (default 2h)
   * clears such a stranded claim, and Slack's own retries are exhausted well
   * before that either way.
   *
   * The PK is (triggerId, eventId) so each trigger dedupes its own deliveries
   * independently — two triggers in the same workspace receiving the same Slack
   * event_id do not block each other (svc-15-F2).
   */
  private async claimSlackEvent(triggerId: string, eventId: string): Promise<boolean> {
    // DataSource.query() returns Promise<any>; cast explicitly to avoid
    // no-unsafe-assignment / no-unsafe-member-access from ESLint.
    const claimed = (await this.ds.query('INSERT INTO slack_processed_events ("triggerId", "eventId") VALUES ($1, $2) ON CONFLICT ("triggerId", "eventId") DO NOTHING RETURNING "eventId"', [triggerId, eventId])) as unknown as Array<unknown>;
    return claimed.length > 0;
  }

  /**
   * Compensating release for a claim whose enqueue failed, so Slack's retry of
   * the same `event_id` is processed rather than silently swallowed.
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
