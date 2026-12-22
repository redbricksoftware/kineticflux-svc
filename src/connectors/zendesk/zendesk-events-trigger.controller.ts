import { Controller, GoneException, Headers, HttpCode, HttpStatus, InternalServerErrorException, Logger, Param, ParseUUIDPipe, Post, Req, UnauthorizedException, UseGuards } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import { ApiHeader, ApiNoContentResponse, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { InjectRepository } from '@nestjs/typeorm';
import { Trigger, RunTriggerENUM } from '@kineticflux/shared-dto';
import type { Request } from 'express';
import { Repository } from 'typeorm';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { PostCommitEnqueueError } from '../../runs/exceptions/postCommitEnqueue.exception.js';
import { RunsEnqueueService } from '../../runs/services/runsEnqueue.service.js';
import { verifyZendeskWebhook } from './zendesk-webhook-verifier.js';
import { Public } from '../../auth/decorators/public.decorator.js';
import { WebhookRateLimitGuard } from '../../triggers/guards/webhook-rate-limit.guard.js';
import { awaitsVendorSecret, matchesEventTypeFilter } from '../../triggers/services/connectorWebhookTriggers.js';

/**
 * SECURITY (svc-15-F4): Validate the Zendesk timestamp BEFORE any DB or Vault
 * work.  Zendesk's 60-second replay window means a stale timestamp is an
 * obvious sign of a spoofed or replayed delivery — there is no need to incur
 * DB + Vault cost for it.  This check needs no secret and is cheap.
 *
 * Returns false if the timestamp is missing, unparseable, or outside the ±60s
 * replay window.
 */
const ZENDESK_MAX_AGE_SEC = 60;

function isZendeskTimestampFresh(timestamp: string, now: Date = new Date()): boolean {
  const ts = new Date(timestamp).getTime();
  if (Number.isNaN(ts)) return false;
  return Math.abs(now.getTime() - ts) / 1000 <= ZENDESK_MAX_AGE_SEC;
}

interface ZendeskTriggerConfig {
  componentId?: string;
  /** Primary filter. Absent or empty = accept-all. */
  eventTypes?: string[];
  /** Legacy single-value filter (interim web UI); honored only when `eventTypes` carries none. */
  eventType?: string;
  [key: string]: unknown;
}

/**
 * The componentId `TriggerSyncService` stamps onto every Zendesk webhook
 * trigger row, and the discriminator that decides a delivery belongs on THIS
 * route.
 *
 * Replaces the previous `if (!cfg.eventType) throw 401` gate, which conflated
 * "is this row a Zendesk trigger?" with "did the author narrow it to one
 * event?". `buildConnectorWebhookExtraConfig` writes `eventType` only when the
 * canvas authored one — which the flow editor never does today — so every real
 * Zendesk trigger 401'd on its first delivery.
 *
 * `componentId` is not client-settable: it is absent from
 * `WebhookTriggerConfigDTO` and svc's global ValidationPipe runs `whitelist` +
 * `forbidNonWhitelisted`, so a `FLOW_EDIT` PATCH cannot forge it onto another
 * vendor's row to route that row's secret through this verifier. The
 * discriminator is not the auth boundary — the HMAC is — but it is what
 * prevents cross-vendor route confusion, including sidestepping the HIGH-1
 * "awaiting a vendor-minted secret" gate on the generic ingress.
 *
 * Rows provisioned before componentId tagging existed (svc `8b2f5486`,
 * 2026-05-30 — after this controller shipped) 401 here until their flow is
 * saved once, which heals the field. See the matching note in the GitHub
 * controller.
 */
const ZENDESK_TRIGGER_COMPONENT_ID = 'zendesk.zendesk_events_trigger';

function inferEventType(p: unknown): string {
  // Zendesk webhook v2 payload type is like 'zen:event-type:ticket.created'
  // Strip the prefix to get 'ticket.created'.
  const rawType = (p as Record<string, unknown> | undefined | null)?.['type'];
  const t = typeof rawType === 'string' ? rawType : '';
  return t.startsWith('zen:event-type:') ? t.slice('zen:event-type:'.length) : t;
}

/**
 * Normalize a raw Zendesk webhook payload into the typed trigger output shape.
 *
 * Mirrors ZendeskEventsTrigger.normalize() from runner. Inlined here because
 * the Zendesk connector dist is not yet built in the installed runner package.
 */
function normalizeZendeskPayload(args: { eventType: string; raw: unknown }): {
  eventType: string;
  eventId: string;
  subject: string;
  ticketId: number | null;
  occurredAt: string;
  raw: unknown;
} {
  const r = args.raw as Record<string, unknown> | undefined | null;
  const ticketEvent = r?.['ticket_event'] as Record<string, unknown> | undefined;
  const ticket = ticketEvent?.['ticket'] as Record<string, unknown> | undefined;

  const ticketId = typeof ticket?.['id'] === 'number' ? ticket['id'] : null;
  const subject = ticketId !== null ? `ticket:${ticketId}` : '';

  const occurredAt = (typeof ticket?.['created_at'] === 'string' ? ticket['created_at'] : undefined) ?? (typeof ticket?.['updated_at'] === 'string' ? ticket['updated_at'] : undefined) ?? new Date().toISOString();

  const rawEventId = r?.['event_id'];
  const eventId = typeof rawEventId === 'string' ? rawEventId : '';

  return {
    eventType: args.eventType,
    eventId,
    subject,
    ticketId,
    occurredAt,
    raw: args.raw,
  };
}

/**
 * Public Zendesk webhook ingress. UNAUTHENTICATED at the framework layer —
 * the HMAC-SHA256 signature header IS the auth, verified inside this handler
 * before any data is trusted or processed.
 *
 * Route: POST /triggers/zendesk/events/:triggerId
 *
 * Zendesk signs with: HMAC-SHA256(key=signingSecret, data=timestamp+rawBody)
 * (direct concatenation, no separator) encoded as base64.
 *
 * On valid signature + matching eventType: enqueues a FlowRun via
 * RunsEnqueueService and returns 204. A trigger with NO `config.eventType`
 * accepts every event type (see the accept-all note on the filter below).
 * On signature mismatch or expired timestamp: 401.
 * On unknown triggerId, a row that is not a Zendesk trigger, or a row awaiting
 * a vendor-minted signing secret: 401 (uniform with signature failure — no
 * enumeration).
 * On valid signature but eventType mismatch: 204 with no enqueue (accepted
 * delivery, no work to do — Zendesk expects 2xx to stop retrying).
 */
@ApiTags('Webhooks')
@Controller('triggers/zendesk/events')
// Own auth (controller-scoped guard) or unauthenticated — exempt from the global auth pipeline.
@Public()
// SECURITY (XC-webhooks-ingress-F4): per-trigger + per-IP rate limiting before
// any DB or Vault work (mirroring the generic webhooks path).
@UseGuards(WebhookRateLimitGuard)
export class ZendeskEventsTriggerController {
  private readonly logger = new Logger(ZendeskEventsTriggerController.name);

  constructor(
    @InjectRepository(Trigger, 'read') private readonly triggersRead: Repository<Trigger>,
    private readonly secrets: SecretRefService,
    private readonly runs: RunsEnqueueService,
  ) {}

  @ApiOperation({
    summary: 'Zendesk webhook ingress (public, HMAC-SHA256 authed)',
    description: [
      '**Public route — no JWT auth.** The HMAC-SHA256 signature on the raw request body is the only auth.',
      '',
      'Zendesk sends `x-zendesk-webhook-signature` (base64) and `x-zendesk-webhook-signature-timestamp` (ISO 8601).',
      '',
      'The signing string is `timestamp + rawBody` (direct concatenation, no separator). A 60-second replay window is enforced.',
      '',
      'If the trigger config sets `eventType` and the payload event type does not match it, the delivery is accepted (204) but no run is enqueued.',
      '',
      'A trigger with no `eventType` filter accepts every event type.',
    ].join('\n'),
  })
  @ApiHeader({ name: 'x-zendesk-webhook-signature', required: true, description: 'Base64-encoded HMAC-SHA256 signature.' })
  @ApiHeader({ name: 'x-zendesk-webhook-signature-timestamp', required: true, description: 'ISO 8601 timestamp of the delivery.' })
  @ApiNoContentResponse({ description: 'Signature valid. Run enqueued (or event-type skipped).' })
  @ApiResponse({ status: 401, description: 'Signature invalid or timestamp outside replay window.' })
  @Post(':triggerId')
  @HttpCode(HttpStatus.NO_CONTENT)
  async ingress(@Param('triggerId', ParseUUIDPipe) triggerId: string, @Req() req: RawBodyRequest<Request>, @Headers('x-zendesk-webhook-signature') signature: string, @Headers('x-zendesk-webhook-signature-timestamp') timestamp: string): Promise<void> {
    // Fail fast on missing auth headers — before any DB I/O.
    if (!signature || !timestamp) {
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    // SECURITY (svc-15-F4): reject stale/unparseable timestamps BEFORE the DB
    // lookup and Vault read.  The timestamp check requires no secret, so it
    // gates expensive work for zero auth bypass risk.  A fresh-but-wrong
    // signature still fails after the Vault read — this only fast-rejects
    // obviously-replayed/spoofed requests upfront.
    if (!isZendeskTimestampFresh(timestamp)) {
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    const rawBody = req.rawBody?.toString('utf8') ?? '';

    // Resolve the trigger row. Public path — we look up by triggerId only
    // (no orgId in the URL). The signing secret is the auth layer.
    // Uniform 401 on unknown/non-matching triggers — a 404 here would let an
    // attacker enumerate which triggerIds exist. The signing secret is the
    // auth boundary; absence of a matching trigger is indistinguishable from a
    // bad signature to an unauthenticated caller.
    const trigger = await this.triggersRead.findOne({ where: { triggerId } });
    if (!trigger) {
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    // Route discriminator — see ZENDESK_TRIGGER_COMPONENT_ID. Uniform 401 with
    // every other reject on this path so an unauthenticated caller cannot tell
    // "wrong trigger kind" from "bad signature".
    const cfg = trigger.config as ZendeskTriggerConfig;
    if (cfg?.['componentId'] !== ZENDESK_TRIGGER_COMPONENT_ID) {
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    // HIGH-1 fail-closed gate (secslackgate-1-1, in-class with the Slack and
    // GitHub ingresses) — the explicit counterpart of the generic ingress's
    // `awaitsVendorSecret` branch, which this controller bypasses by owning its
    // own verification.
    //
    // DORMANT TODAY, AND DELIBERATELY SO. Zendesk declares no
    // `secretProvenance` in `CONNECTOR_WEBHOOK_SIGNATURE_OVERRIDES`, so every
    // row this route sees is platform-minted and the predicate is false for all
    // of them. It is here because the invariant belongs to the ROUTE, not to
    // today's classification: the moment a vendor is reclassified VENDOR_MINTED
    // (as both Slack triggers were), its existing rows keep a platform-minted
    // `signingSecretRefId` that provably cannot verify, and the only thing
    // rejecting them would be the arithmetic accident that random bytes do not
    // reproduce the vendor's HMAC. Pinned by a negative-control test asserting
    // the live platform-minted path still passes.
    //
    // Placed AHEAD of the ref check and the Vault read so the state is decided
    // by provenance, not by whether a stale ref happens to resolve.
    if (awaitsVendorSecret(trigger.config)) {
      this.logger.error(`Zendesk trigger ${triggerId} awaits a vendor-minted signing secret; no signature can be verified until it is supplied — rejecting as 401`, {
        triggerId,
        org_id: trigger.organizationId,
      });
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    // Resolve signing secret.
    //
    // NOTE (reported, deliberately NOT changed here): this branch still answers
    // 500 where the Slack and GitHub ingresses now answer a uniform 401. It is
    // thrown BEFORE signature verification, so "500 vs 401" tells an
    // unauthenticated caller that a triggerId exists — the same enumeration
    // oracle roulette 1-3 closed on the other two controllers, whose in-class
    // sweep missed this third one. Left alone because changing it is a change
    // to this route's error contract (and its tests) that belongs to that
    // finding's class, not to the fail-closed gate above.
    if (!trigger.signingSecretRefId) {
      this.logger.error(`Zendesk trigger ${triggerId} has no signingSecretRefId — cannot verify`);
      throw new InternalServerErrorException({ error: 'internal_error' });
    }

    let signingSecret: string;
    try {
      signingSecret = await this.secrets.resolve(trigger.organizationId, trigger.signingSecretRefId);
    } catch (err) {
      this.logger.error(`Failed to resolve signing secret for trigger ${triggerId}: ${(err as Error).message}`);
      throw new InternalServerErrorException({ error: 'internal_error' });
    }

    // SECURITY (XC-webhooks-ingress-F2): reject an empty signing secret BEFORE
    // computing the HMAC.  HMAC with an empty key is publicly computable — any
    // caller can forge a valid signature.  The generic ingress enforces this at
    // webhookIngress.service.ts:285-306; vendor controllers must match it.
    if (!signingSecret) {
      this.logger.error(`Zendesk trigger ${triggerId} resolved an empty signing secret — rejecting as 401`);
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    // Verify HMAC signature + replay window.
    const ok = verifyZendeskWebhook({ rawBody, timestamp, signature, signingSecret, now: new Date() });
    if (!ok) {
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    // SECURITY (audit follow-up #9): check trigger.enabled AFTER signature
    // verification so that an unauthenticated caller cannot learn whether a
    // trigger is disabled vs unknown (both should appear identical to them).
    // Legitimate Zendesk deliveries (proven by valid HMAC) receive 410 Gone.
    if (!trigger.enabled) {
      throw new GoneException({ error: 'trigger_disabled' });
    }

    // Parse payload (safe to do post-signature).
    let payload: unknown;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      // Zendesk always sends valid JSON; log and silently discard.
      this.logger.warn(`Zendesk trigger ${triggerId}: invalid JSON body after signature passed`);
      return;
    }

    const payloadEventType = inferEventType(payload);

    // ABSENT OR EMPTY FILTER MEANS ACCEPT-ALL (ruling 2026-08-06). The
    // `eventTypes` array is the primary key — same shape as Slack/ADP — with
    // the legacy single `eventType` honored when the array carries no filter.
    // See `matchesEventTypeFilter` for why both keys exist and why precedence
    // is array-first. The signature + replay-window checks above still gate
    // every delivery; this decides only which VERIFIED deliveries are
    // interesting.
    if (!matchesEventTypeFilter(cfg, payloadEventType)) {
      // Valid delivery but this trigger is not subscribed to this event type.
      // Return 204 so Zendesk does not retry.
      return;
    }

    // Normalize the payload into the typed trigger output shape.
    const normalized = normalizeZendeskPayload({ eventType: payloadEventType, raw: payload });

    // svc-15-F5 at-least-once contract: Zendesk retries on timeout/non-2xx so
    // duplicate FlowRuns are possible when a delivery is slow or drops the
    // response.  The Zendesk payload carries a stable event_id (normalized.eventId)
    // that could be used for per-(trigger,eventId) dedup (same pattern as the
    // Slack chat branch).  Dedup is deferred to a follow-up migration so flow
    // authors should treat Zendesk triggers as at-least-once; idempotent
    // downstream flows are the recommended mitigation today.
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
      if (!(err instanceof PostCommitEnqueueError)) throw err;
      // The run exists and the runs reconciler re-enqueues it. Answering 5xx
      // would make Zendesk redeliver and create a second one.
      this.logger.warn(`Zendesk trigger ${triggerId}: run ${err.flowRunId} committed but its queue hand-off failed; the reconciler will enqueue it`);
    }
  }
}
