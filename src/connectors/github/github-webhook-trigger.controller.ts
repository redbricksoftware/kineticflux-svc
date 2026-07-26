import { Controller, GoneException, Headers, HttpCode, HttpStatus, Inject, InternalServerErrorException, Logger, Param, ParseUUIDPipe, Post, Req, UnauthorizedException, UseGuards } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import { ApiHeader, ApiNoContentResponse, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { InjectRepository } from '@nestjs/typeorm';
import { Trigger, RunTriggerENUM } from '@kineticflux/shared-dto';
import type { Request } from 'express';
import type { Redis } from 'ioredis';
import { Repository } from 'typeorm';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { RunsEnqueueService } from '../../runs/services/runsEnqueue.service.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';
import { verifyGitHubWebhook } from './github-webhook-verifier.js';
import { GITHUB_DELIVERY_DEDUP_KEY_PREFIX, GITHUB_DELIVERY_DEDUP_TTL_SECONDS } from './github-webhook.constants.js';
import { Public } from '../../auth/decorators/public.decorator.js';
import { WebhookRateLimitGuard } from '../../triggers/guards/webhook-rate-limit.guard.js';

interface GitHubTriggerConfig {
  eventType?: string;
  [key: string]: unknown;
}

/**
 * Normalize a raw GitHub webhook payload into the typed trigger output shape.
 *
 * Mirrors GitHubWebhookTrigger.normalize() from runner. Inlined here because
 * the GitHub connector dist may not yet be installed in the runner package.
 *
 * GitHub sends `X-GitHub-Event` as the top-level event type; for events that
 * have sub-actions (pull_request, issues, issue_comment), the combined event
 * type is `<event>.<action>`.
 */
function normalizeGitHubPayload(args: { eventType: string; raw: unknown }): {
  eventType: string;
  action: string | null;
  repository: string | null;
  sender: string | null;
  raw: unknown;
} {
  const r = args.raw as Record<string, unknown> | null | undefined;

  const action = typeof r?.['action'] === 'string' ? r['action'] : null;
  const repo = r?.['repository'] as Record<string, unknown> | undefined;
  const repository = typeof repo?.['full_name'] === 'string' ? repo['full_name'] : null;
  const senderObj = r?.['sender'] as Record<string, unknown> | undefined;
  const sender = typeof senderObj?.['login'] === 'string' ? senderObj['login'] : null;

  return {
    eventType: args.eventType,
    action,
    repository,
    sender,
    raw: args.raw,
  };
}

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
 * RunsEnqueueService and returns 204.
 * On signature mismatch: 401.
 * On unknown triggerId: 401 (uniform with signature failure — no enumeration).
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
    private readonly secrets: SecretRefService,
    private readonly runs: RunsEnqueueService,
    @Inject(IB_REDIS_CLIENT) private readonly redis: Redis,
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
      'If the resolved event type does not match the trigger config, the delivery is accepted (204) but no run is enqueued.',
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

    const cfg = trigger.config as GitHubTriggerConfig;
    if (!cfg?.['eventType']) {
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    // Resolve signing secret.
    if (!trigger.signingSecretRefId) {
      this.logger.error(`GitHub trigger ${triggerId} has no signingSecretRefId — cannot verify`);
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
      this.logger.error(`GitHub trigger ${triggerId} resolved an empty signing secret — rejecting as 401`);
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    // Verify HMAC-SHA256 signature.
    const ok = verifyGitHubWebhook({ rawBody, signature, secret: signingSecret });
    if (!ok) {
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    // SECURITY (audit follow-up #9): check trigger.enabled AFTER signature
    // verification so that an unauthenticated caller cannot learn whether a
    // trigger is disabled vs unknown (both should appear identical to them).
    // Legitimate GitHub deliveries (proven by valid HMAC) receive 410 Gone.
    if (!trigger.enabled) {
      throw new GoneException({ error: 'trigger_disabled' });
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
    if (deliveryId) {
      const dedupKey = `${GITHUB_DELIVERY_DEDUP_KEY_PREFIX}${triggerId}:${deliveryId}`;
      const claimed = await this.redis.set(dedupKey, '1', 'EX', GITHUB_DELIVERY_DEDUP_TTL_SECONDS, 'NX');
      if (claimed !== 'OK') {
        this.logger.debug(`GitHub trigger ${triggerId}: duplicate delivery ${deliveryId} ignored (already processed).`);
        return;
      }
    }

    // Parse payload (safe to do post-signature).
    let payload: unknown;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      // GitHub always sends valid JSON; log and silently discard.
      this.logger.warn(`GitHub trigger ${triggerId}: invalid JSON body after signature passed`);
      return;
    }

    // Build combined event type from header + action field.
    const payloadEventType = buildEventType(githubEvent, payload);
    const cfgEventType = cfg.eventType;

    if (cfgEventType !== payloadEventType) {
      // Valid delivery but this trigger is not subscribed to this event type.
      // Return 204 so GitHub does not retry.
      return;
    }

    // Normalize the payload into the typed trigger output shape.
    const normalized = normalizeGitHubPayload({ eventType: payloadEventType, raw: payload });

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
  }
}
