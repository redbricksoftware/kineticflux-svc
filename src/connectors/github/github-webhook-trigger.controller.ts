import { Controller, GoneException, Headers, HttpCode, HttpStatus, Inject, InternalServerErrorException, Logger, Param, ParseUUIDPipe, Post, Req, UnauthorizedException, UseGuards } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import { ApiHeader, ApiNoContentResponse, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { InjectRepository } from '@nestjs/typeorm';
import { Trigger, RunTriggerENUM, WebhookDeliveryResultENUM } from '@kineticflux/shared-dto';
import type { Request } from 'express';
import type { Redis } from 'ioredis';
import { Repository } from 'typeorm';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { PostCommitEnqueueError } from '../../runs/exceptions/postCommitEnqueue.exception.js';
import { RunsEnqueueService } from '../../runs/services/runsEnqueue.service.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';
import { verifyGitHubWebhook } from './github-webhook-verifier.js';
import { GITHUB_DELIVERY_DEDUP_KEY_PREFIX, GITHUB_DELIVERY_DEDUP_TTL_SECONDS } from './github-webhook.constants.js';
import { Public } from '../../auth/decorators/public.decorator.js';
import { WebhookRateLimitGuard } from '../../triggers/guards/webhook-rate-limit.guard.js';
import { VendorWebhookDeliveries, vendorWebhookRequest } from '../../triggers/services/vendorWebhookDeliveries.service.js';
import { awaitsVendorSecret, matchesEventTypeFilter } from '../../triggers/services/connectorWebhookTriggers.js';

/**
 * The componentId `TriggerSyncService` stamps onto every GitHub webhook trigger
 * row, and the discriminator that decides a delivery belongs on THIS route.
 *
 * WHY NOT `eventType` (the previous discriminator)
 * ------------------------------------------------
 * This gate used to be `if (!cfg.eventType) throw 401`, which conflated two
 * unrelated questions: "is this row a GitHub trigger?" and "did the author
 * narrow it to one event?". `eventType` answers only the second, and
 * `buildConnectorWebhookExtraConfig` writes it ONLY when the canvas authored
 * one — which the flow editor never does today. So every real GitHub trigger
 * 401'd on its first delivery, and the author-facing symptom (a trigger that
 * silently never fires) pointed nowhere near the cause.
 *
 * `componentId` answers the identity question directly and is not
 * client-settable: it is absent from `WebhookTriggerConfigDTO`, and svc's
 * global ValidationPipe runs `whitelist` + `forbidNonWhitelisted`, so a
 * `FLOW_EDIT` PATCH cannot forge it onto some other vendor's row and route
 * that row's secret through this verifier.
 *
 * KEEPING A DISCRIMINATOR MATTERS. It is not the auth boundary — the HMAC is —
 * but it is what stops cross-vendor route confusion: without it, a trigger
 * provisioned for a DIFFERENT vendor could be driven through this endpoint and
 * verified under GitHub's scheme instead of its own, which would also sidestep
 * the HIGH-1 "awaiting a vendor-minted secret" fail-closed gate that lives on
 * the generic ingress.
 *
 * Rows provisioned before componentId tagging existed (svc `8b2f5486`,
 * 2026-05-30 — after this controller shipped) carry no componentId and will
 * 401 here until their flow is saved once; `TriggerSyncService` heals the field
 * on that save. Pre-launch there is no production data, which is the same
 * verdict MED-4 reached for the rest of this config slice.
 */
const GITHUB_TRIGGER_COMPONENT_ID = 'github.github_webhook_trigger';

/**
 * Build the combined event type from the X-GitHub-Event header and payload action.
 * For events with an action field (pull_request, issues, issue_comment), returns
 * `<event>.<action>` (e.g. `pull_request.opened`). For push and others without
 * a meaningful action, returns just `<event>`.
 */
function buildEventType(githubEvent: string, payload: unknown): string {
  const p = payload as Record<string, unknown> | null | undefined;
  const action = typeof p?.['action'] === 'string' ? p['action'] : null;

  if (action && githubEvent !== 'push') {
    return `${githubEvent}.${action}`;
  }
  return githubEvent;
}

/** The JSON of a delivery. A webhook with GitHub's other content type has it in the form field `payload`. */
function payloadJson(rawBody: string, contentType: string | undefined): string {
  return /^application\/x-www-form-urlencoded\b/i.test(contentType ?? '') ? (new URLSearchParams(rawBody).get('payload') ?? '') : rawBody;
}

/**
 * Public GitHub webhook ingress. UNAUTHENTICATED at the framework layer —
 * the HMAC-SHA256 signature in `X-Hub-Signature-256` IS the auth, verified
 * inside this handler before any data is trusted or processed.
 *
 * Route: POST /triggers/github/events/:triggerId
 *
 * GitHub signs with: HMAC-SHA256(key=webhookSecret, data=rawBody)
 * encoded as hex: `sha256=<hex-digest>`.
 *
 * Note: GitHub does NOT include a timestamp in its signature scheme, unlike
 * Zendesk. Replay protection relies on the unique payload content
 * (delivery ID, event-specific payload) rather than a time window. The
 * `X-GitHub-Delivery` UUID is additionally deduped via a short-TTL Redis key
 * (claimed post-signature) so a GitHub redelivery does not enqueue a duplicate
 * run.
 *
 * On valid signature + matching eventType: enqueues a FlowRun via
 * RunsEnqueueService and returns 204. A trigger with NO selected event type
 * accepts every event type (see the accept-all note on the filter below).
 * On signature mismatch: 401.
 * On unknown triggerId, a row that is not a GitHub trigger, a row awaiting a
 * vendor-minted signing secret, or a trigger with no signingSecretRef: 401
 * (all uniform with signature failure — no enumeration). A signingSecretRef that FAILS to resolve is still 500: that is
 * a Vault/transport fault, reachable identically for any triggerId, so it says
 * nothing about this trigger.
 * On valid signature but eventType mismatch: 204 with no enqueue (accepted
 * delivery, no work to do — GitHub expects 2xx to stop retrying).
 */
@ApiTags('Webhooks')
@Controller('triggers/github/events')
// Own auth (controller-scoped guard) or unauthenticated — exempt from the global auth pipeline.
@Public()
// SECURITY (XC-webhooks-ingress-F4): per-trigger + per-IP rate limiting before
// any DB or Vault work (mirroring the generic webhooks path).
@UseGuards(WebhookRateLimitGuard)
export class GitHubWebhookTriggerController {
  private readonly logger = new Logger(GitHubWebhookTriggerController.name);

  constructor(
    @InjectRepository(Trigger, 'read') private readonly triggersRead: Repository<Trigger>,
    // Writer repo — used only to stamp `lastTriggeredAt` on accepted deliveries.
    @InjectRepository(Trigger) private readonly triggersWrite: Repository<Trigger>,
    private readonly secrets: SecretRefService,
    private readonly runs: RunsEnqueueService,
    @Inject(IB_REDIS_CLIENT) private readonly redis: Redis,
    private readonly deliveries: VendorWebhookDeliveries,
  ) {}

  @ApiOperation({
    summary: 'GitHub webhook ingress (public, HMAC-SHA256 authed)',
    description: [
      '**Public route — no JWT auth.** The HMAC-SHA256 signature on the raw request body is the only auth.',
      '',
      'GitHub sends `X-Hub-Signature-256: sha256=<hex>` and `X-GitHub-Event: <event-type>`.',
      '',
      'The signing string is just the raw body — no timestamp.',
      '',
      'Both content types of GitHub work: `application/json`, and `application/x-www-form-urlencoded` with the JSON in the field `payload`. A `ping` is accepted and starts no run.',
      '',
      'If event types are selected in the published version and this is not one of them, the delivery is accepted (204) but no run is enqueued.',
      '',
      'A trigger without selected event types accepts every event.',
    ].join('\n'),
  })
  @ApiHeader({ name: 'X-Hub-Signature-256', required: true, description: 'HMAC-SHA256 signature as sha256=<hex>.' })
  @ApiHeader({ name: 'X-GitHub-Event', required: true, description: 'GitHub event type (push, pull_request, issues, etc.).' })
  @ApiHeader({ name: 'X-GitHub-Delivery', required: false, description: 'Per-delivery UUID. Used to dedup retries so a redelivered event does not enqueue a duplicate run.' })
  @ApiNoContentResponse({ description: 'Signature valid. Run enqueued (or event-type skipped / duplicate delivery ignored).' })
  @ApiResponse({ status: 401, description: 'Signature invalid or unknown trigger.' })
  @Post(':triggerId')
  @HttpCode(HttpStatus.NO_CONTENT)
  async ingress(
    @Param('triggerId', ParseUUIDPipe) triggerId: string,
    @Req() req: RawBodyRequest<Request>,
    @Headers('x-hub-signature-256') signature: string,
    @Headers('x-github-event') githubEvent: string,
    @Headers('x-github-delivery') deliveryId?: string,
  ): Promise<void> {
    // Fail fast on missing auth header — before any DB I/O.
    if (!signature) {
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    if (!githubEvent) {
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

    // Route discriminator — see GITHUB_TRIGGER_COMPONENT_ID. Uniform 401 with
    // every other reject on this path so an unauthenticated caller cannot tell
    // "wrong trigger kind" from "bad signature".
    if (trigger.config?.['componentId'] !== GITHUB_TRIGGER_COMPONENT_ID) {
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    // HIGH-1 fail-closed gate (secslackgate-1-1, in-class with the Slack
    // ingress) — the explicit counterpart of the generic ingress's
    // `awaitsVendorSecret` branch, which this controller bypasses by owning its
    // own verification.
    //
    // DORMANT TODAY, AND DELIBERATELY SO. GitHub declares no `secretProvenance`
    // in `CONNECTOR_WEBHOOK_SIGNATURE_OVERRIDES`, so every row this route sees
    // is platform-minted and the predicate is false for all of them. It is here
    // because the invariant belongs to the ROUTE, not to today's classification:
    // the moment a vendor is reclassified VENDOR_MINTED (as both Slack triggers
    // were), its existing rows keep a platform-minted `signingSecretRefId` that
    // provably cannot verify, and the only thing rejecting them would be the
    // arithmetic accident that random bytes do not reproduce the vendor's HMAC.
    // Pinned by a negative-control test asserting the live platform-minted path
    // still passes.
    //
    // Placed AHEAD of the ref check and the Vault read so the state is decided
    // by provenance, not by whether a stale ref happens to resolve. The wire
    // response is the same uniform 401 as every other reject on this route; the
    // ERROR log is the operator-facing half.
    if (awaitsVendorSecret(trigger.config)) {
      this.logger.error(`GitHub trigger ${triggerId} awaits a vendor-minted signing secret; no signature can be verified until it is supplied — rejecting as 401`, {
        triggerId,
        org_id: trigger.organizationId,
      });
      await this.deliveries.refusedUnverified(trigger, request, WebhookDeliveryResultENUM.ERROR, 'Trigger awaits a vendor-minted signing secret; no signature can be verified until it is supplied.');
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    // Resolve signing secret.
    //
    // SECURITY (roulette 1-3, in-class with the Slack ingress): a trigger with
    // no signing secret is answered with the SAME uniform 401 as an unknown
    // trigger, not a 500. The 500 was thrown BEFORE signature verification, so
    // an unauthenticated caller could walk triggerIds with a garbage signature
    // and read "500 vs 401" as "this trigger exists (and is misconfigured) vs
    // it does not". The generic ingress already answers this condition with a
    // uniform 401; vendor controllers must match it. The ERROR log below is how
    // operators still see the misconfiguration.
    if (!trigger.signingSecretRefId) {
      this.logger.error(`GitHub trigger ${triggerId} has no signingSecretRefId — cannot verify; rejecting as 401`);
      throw new UnauthorizedException({ error: 'unauthorized' });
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
    // `webhookIngress.service.ts` (its `if (!secret)` branch); vendor
    // controllers must match it. Named rather than line-numbered: the line
    // numbers this comment used to carry had already drifted by ~200 lines.
    if (!signingSecret) {
      this.logger.error(`GitHub trigger ${triggerId} resolved an empty signing secret — rejecting as 401`);
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    // Verify HMAC-SHA256 signature.
    const ok = verifyGitHubWebhook({ rawBody, signature, secret: signingSecret });
    if (!ok) {
      this.logger.warn(`GitHub trigger ${triggerId}: the signature does not match — the webhook at GitHub has to use the secret of this trigger; rejecting as 401`, { triggerId, org_id: trigger.organizationId });
      await this.deliveries.refusedUnverified(trigger, request, WebhookDeliveryResultENUM.SIGNATURE_INVALID, 'Signature did not verify.');
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    // SECURITY (audit follow-up #9): check trigger.enabled AFTER signature
    // verification so that an unauthenticated caller cannot learn whether a
    // trigger is disabled vs unknown (both should appear identical to them).
    // Legitimate GitHub deliveries (proven by valid HMAC) receive 410 Gone.
    if (!trigger.enabled) {
      await this.deliveries.refused(trigger, request, WebhookDeliveryResultENUM.TRIGGER_DISABLED, HttpStatus.GONE, null, 'Trigger is disabled.');
      throw new GoneException({ error: 'trigger_disabled' });
    }

    // GitHub's greeting to a new webhook, which nothing happened for: no run, also without a filter. (svc-027-02)
    if (githubEvent === 'ping') return;

    // Parse payload (safe to do post-signature).
    let payload: unknown;
    try {
      payload = JSON.parse(payloadJson(rawBody, req.headers['content-type']));
    } catch {
      // GitHub always sends valid JSON; log and silently discard.
      this.logger.warn(`GitHub trigger ${triggerId}: invalid JSON body after signature passed`);
      return;
    }

    // Build combined event type from header + action field.
    const payloadEventType = buildEventType(githubEvent, payload);

    // ABSENT OR EMPTY FILTER MEANS ACCEPT-ALL (ruling 2026-08-06). The
    // `eventTypes` array is the primary key — same shape as Slack/ADP — with
    // the legacy single `eventType` honored when the array carries no filter.
    // See `matchesEventTypeFilter` for why both keys exist and why precedence
    // is array-first. The signature check above still gates every delivery;
    // this decides only which VERIFIED deliveries are interesting.
    //
    // Before the dedup claim below: once the author has selected the type, the same
    // delivery sent again must start a run (svc-1001-03).
    if (!matchesEventTypeFilter(await this.deliveries.filterSettings(trigger, request, payloadEventType), payloadEventType)) {
      await this.deliveries.ignore(trigger, request, payloadEventType);
      // 204 so GitHub does not retry.
      return;
    }

    // W10 — replay/redelivery dedup. GitHub re-sends the SAME X-GitHub-Delivery
    // UUID when it retries a delivery; without this guard a retry after a
    // successful-but-lost response would enqueue a duplicate run. We claim the
    // delivery id atomically (SET NX EX) AFTER signature verification, so an
    // unauthenticated caller cannot poison the dedup cache with forged ids.
    // A failed NX (key already present) means we've already accepted this exact
    // delivery — return 2xx (204) with no re-enqueue; GitHub expects a 2xx to
    // stop retrying. If the header is absent (should not happen for real GitHub
    // traffic), we skip dedup rather than block the delivery.
    const dedupKey = deliveryId ? `${GITHUB_DELIVERY_DEDUP_KEY_PREFIX}${triggerId}:${deliveryId}` : null;
    if (dedupKey) {
      try {
        const claimed = await this.redis.set(dedupKey, '1', 'EX', GITHUB_DELIVERY_DEDUP_TTL_SECONDS, 'NX');
        if (claimed !== 'OK') {
          this.logger.debug(`GitHub trigger ${triggerId}: duplicate delivery ${deliveryId} ignored (already processed).`);
          return;
        }
      } catch (err) {
        // Go on without dedup rather than fail the delivery. ioredis does not
        // withdraw a timed-out command: this SET can still be applied when Redis
        // recovers, and GitHub's redelivery would then be dropped as a duplicate
        // of an event that never ran.
        this.logger.warn(`GitHub trigger ${triggerId}: dedup check failed; enqueuing without dedup: ${(err as Error).message}`);
      }
    }

    // The runner's GitHubWebhookTrigger normalizes. It gets GitHub's payload as
    // it came, plus the one thing the body lacks: the event type, which is in a
    // header. GitHub's payloads have no `eventType` of their own.
    const seed = { ...(payload as Record<string, unknown>), eventType: payloadEventType };

    let flowRunId: string;
    try {
      ({ flowRunId } = await this.runs.enqueue({
        organizationId: trigger.organizationId,
        flowId: trigger.flowId,
        triggeredBy: RunTriggerENUM.WEBHOOK,
        triggerId: trigger.triggerId,
        triggerVertexId: trigger.vertexId,
        inputs: {
          [trigger.vertexId]: { data: JSON.stringify(seed) },
        },
      }));
    } catch (err) {
      if (!(err instanceof PostCommitEnqueueError)) {
        // No run was created: release the claim so a redelivery can create it.
        if (dedupKey) await this.redis.del(dedupKey).catch(() => undefined);
        await this.deliveries.failed(trigger, request, payloadEventType, err);
        throw err;
      }
      // The run exists and the runs reconciler re-enqueues it. Answering 5xx or
      // releasing the claim would let a redelivery create a second one.
      this.logger.warn(`GitHub trigger ${triggerId}: run ${err.flowRunId} committed but its queue hand-off failed; the reconciler will enqueue it`);
      flowRunId = err.flowRunId;
    }

    await this.deliveries.accepted(trigger, request, payloadEventType, flowRunId);
    await this.stampLastTriggeredAt(trigger);
  }

  /**
   * Stamp `lastTriggeredAt` for an accepted delivery (roulette 1-5, in-class
   * with the Slack ingress).
   *
   * The generic ingress does this (`webhookIngress.service.ts`, right after the
   * enqueue); the vendor controllers did not, so a working GitHub trigger read
   * "never fired" in the editor forever.
   *
   * DELIBERATE DIVERGENCE from the generic path, which lets this UPDATE throw:
   * here the run is already enqueued, so a 5xx would tell GitHub the delivery
   * failed and provoke a redelivery for a run that already exists. That is the
   * same argument the generic path itself makes one statement later, for its
   * own `attachRunToClaim` audit write. Awaited rather than fire-and-forget so
   * a failure cannot surface as an unhandled promise rejection.
   */
  private async stampLastTriggeredAt(trigger: Trigger): Promise<void> {
    try {
      // Belt-and-braces org-scoping, matching every other query on this path.
      await this.triggersWrite.update({ triggerId: trigger.triggerId, organizationId: trigger.organizationId }, { lastTriggeredAt: new Date() });
    } catch (err) {
      this.logger.error(`Failed to stamp lastTriggeredAt for GitHub trigger ${trigger.triggerId}: ${(err as Error).message}`, { triggerId: trigger.triggerId, org_id: trigger.organizationId });
    }
  }
}
