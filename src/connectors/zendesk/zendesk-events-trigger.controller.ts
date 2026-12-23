import { Controller, GoneException, Headers, HttpCode, HttpStatus, InternalServerErrorException, Logger, Param, ParseUUIDPipe, Post, Req, UnauthorizedException, UseGuards } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import { ApiHeader, ApiNoContentResponse, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { InjectRepository } from '@nestjs/typeorm';
import { Trigger, RunTriggerENUM, WebhookDeliveryResultENUM } from '@kineticflux/shared-dto';
import type { Request } from 'express';
import { Repository } from 'typeorm';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { TriggerMessageIngest } from '../../triggers/services/triggerMessageIngest.service.js';
import { verifyZendeskWebhook } from './zendesk-webhook-verifier.js';
import { Public } from '../../auth/decorators/public.decorator.js';
import { WebhookRateLimitGuard } from '../../triggers/guards/webhook-rate-limit.guard.js';
import { VendorWebhookDeliveries, vendorWebhookRequest } from '../../triggers/services/vendorWebhookDeliveries.service.js';
import { awaitsVendorSecret, matchesEventTypeFilter, normalizeEventType, normalizeEventTypes } from '../../triggers/services/connectorWebhookTriggers.js';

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

/**
 * What a flow saved with version 2 of the trigger or earlier may hold: names that Zendesk
 * never sends, with the types they stand for. The same as FORMER_EVENT_TYPES of the runner's
 * trigger. A list and not "starts with ticket.", for with a type that the runner does
 * not know the run would have empty outputs.
 * https://developer.zendesk.com/api-reference/webhooks/event-types/ticket-events/
 */
const FORMER_EVENT_TYPES: ReadonlyMap<string, readonly string[]> = new Map([
  ['comment.created', ['ticket.comment_added']],
  [
    'ticket.updated',
    [
      'ticket.comment_added',
      'ticket.status_changed',
      'ticket.agent_assignment_changed',
      'ticket.attachment_linked_to_comment',
      'ticket.attachment_redacted_from_comment',
      'ticket.brand_changed',
      'ticket.comment_made_private',
      'ticket.comment_redacted',
      'ticket.csat_received',
      'ticket.csat_requested',
      'ticket.custom_field_changed',
      'ticket.custom_status_changed',
      'ticket.description_changed',
      'ticket.email_ccs_changed',
      'ticket.external_id_changed',
      'ticket.followers_changed',
      'ticket.form_changed',
      'ticket.group_assignment_changed',
      'ticket.marked_as_spam',
      'ticket.merged',
      'ticket.next_sla_breach_changed',
      'ticket.ola_policy_changed',
      'ticket.organization_changed',
      'ticket.permanently_deleted',
      'ticket.priority_changed',
      'ticket.problem_link_changed',
      'ticket.requester_changed',
      'ticket.schedule_changed',
      'ticket.sla_policy_changed',
      'ticket.soft_deleted',
      'ticket.subject_changed',
      'ticket.submitter_changed',
      'ticket.tags_changed',
      'ticket.task_due_at_changed',
      'ticket.type_changed',
      'ticket.undeleted',
    ],
  ],
]);

function withCurrentEventTypes(config: ZendeskTriggerConfig): ZendeskTriggerConfig {
  const selected = normalizeEventTypes(config.eventTypes);
  const single = normalizeEventType(config.eventType);
  if (selected.length === 0 && single !== null) selected.push(single);
  return { ...config, eventTypes: [...new Set(selected.flatMap((type) => FORMER_EVENT_TYPES.get(type) ?? type))] };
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

const ZENDESK_EVENT_TYPE_PREFIX = 'zen:event-type:';

/** True for a body Zendesk makes itself, false for one that a customer wrote for a trigger or automation. */
function isZendeskEvent(p: unknown): boolean {
  const type = (p as Record<string, unknown> | undefined | null)?.['type'];
  return typeof type === 'string' && type.startsWith(ZENDESK_EVENT_TYPE_PREFIX);
}

function inferEventType(p: unknown): string {
  // Zendesk webhook v2 payload type is like 'zen:event-type:ticket.created'
  // Strip the prefix to get 'ticket.created'.
  const rawType = (p as Record<string, unknown> | undefined | null)?.['type'];
  const t = typeof rawType === 'string' ? rawType : '';
  return t.startsWith(ZENDESK_EVENT_TYPE_PREFIX) ? t.slice(ZENDESK_EVENT_TYPE_PREFIX.length) : t;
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
    private readonly ingest: TriggerMessageIngest,
    private readonly deliveries: VendorWebhookDeliveries,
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
      'If event types are selected in the published version and this is not one of them, the delivery is accepted (204) but no run is enqueued.',
      '',
      'A trigger without selected event types accepts every event.',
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

    const request = vendorWebhookRequest(req);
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
    if (trigger.config?.['componentId'] !== ZENDESK_TRIGGER_COMPONENT_ID) {
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    // HIGH-1 fail-closed gate (secslackgate-1-1, in-class with the Slack and
    // GitHub ingresses) — the explicit counterpart of the generic ingress's
    // `awaitsVendorSecret` branch, which this controller bypasses by owning its
    // own verification.
    //
    // Zendesk generates the signing secret, so a trigger that the operator has
    // not given it yet cannot verify anything. A row from before Zendesk was
    // declared VENDOR_MINTED holds a platform-minted `signingSecretRefId` that can
    // never match; it gets the declaration, and so this gate, on the next flow save.
    //
    // Placed AHEAD of the ref check and the Vault read so the state is decided
    // by provenance, not by whether a stale ref happens to resolve.
    if (awaitsVendorSecret(trigger.config)) {
      this.logger.error(`Zendesk trigger ${triggerId} awaits a vendor-minted signing secret; no signature can be verified until it is supplied — rejecting as 401`, {
        triggerId,
        org_id: trigger.organizationId,
      });
      await this.deliveries.refusedUnverified(trigger, request, WebhookDeliveryResultENUM.ERROR, 'Trigger awaits a vendor-minted signing secret; no signature can be verified until it is supplied.');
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
      await this.deliveries.refusedUnverified(trigger, request, WebhookDeliveryResultENUM.SIGNATURE_INVALID, 'Signature did not verify.');
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    // SECURITY (audit follow-up #9): check trigger.enabled AFTER signature
    // verification so that an unauthenticated caller cannot learn whether a
    // trigger is disabled vs unknown (both should appear identical to them).
    // Legitimate Zendesk deliveries (proven by valid HMAC) receive 410 Gone.
    if (!trigger.enabled) {
      await this.deliveries.refused(trigger, request, WebhookDeliveryResultENUM.TRIGGER_DISABLED, HttpStatus.GONE, null, 'Trigger is disabled.');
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
    if (!matchesEventTypeFilter(withCurrentEventTypes(await this.deliveries.filterSettings(trigger, request, payloadEventType)), payloadEventType)) {
      await this.deliveries.ignore(trigger, request, payloadEventType);
      // 204 so Zendesk does not retry.
      return;
    }

    // One run per event: a retry has the same `id`, a replay also the same signature. Only
    // Zendesk's own events have an event id; in a body written by the customer, `id` can be
    // the ticket's (svc-915-01).
    const eventId = (payload as Record<string, unknown> | null)?.['id'];
    const messageId = isZendeskEvent(payload) && typeof eventId === 'string' && eventId ? eventId : signature;
    // The runner's ZendeskEventsTrigger normalizes, so it gets the body as it came.
    let ingested: Awaited<ReturnType<TriggerMessageIngest['ingestWithRun']>>;
    try {
      ingested = await this.ingest.ingestWithRun(trigger, { id: messageId, body: rawBody }, RunTriggerENUM.WEBHOOK, { inputs: { [trigger.vertexId]: { data: rawBody } } });
    } catch (err) {
      await this.deliveries.failed(trigger, request, payloadEventType, err);
      throw err;
    }
    // A repeat of an event that has its run is no news.
    if (ingested.outcome === 'ENQUEUED') await this.deliveries.accepted(trigger, request, payloadEventType, ingested.flowRunId);
  }
}
