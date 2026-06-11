import { Controller, GoneException, Headers, HttpCode, HttpStatus, InternalServerErrorException, Logger, Param, ParseUUIDPipe, Post, Req, UnauthorizedException } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import { ApiHeader, ApiNoContentResponse, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { InjectRepository } from '@nestjs/typeorm';
import { Trigger, RunTriggerENUM } from '@kineticflux/shared-dto';
import type { Request } from 'express';
import { Repository } from 'typeorm';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { RunsEnqueueService } from '../../runs/services/runsEnqueue.service.js';
import { verifyZendeskWebhook } from './zendesk-webhook-verifier.js';
import { Public } from '../../auth/decorators/public.decorator.js';

interface ZendeskTriggerConfig {
  eventType?: string;
  [key: string]: unknown;
}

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
 * RunsEnqueueService and returns 204.
 * On signature mismatch or expired timestamp: 401.
 * On unknown triggerId: 401 (uniform with signature failure — no enumeration).
 * On valid signature but eventType mismatch: 204 with no enqueue (accepted
 * delivery, no work to do — Zendesk expects 2xx to stop retrying).
 */
@ApiTags('Webhooks')
@Controller('triggers/zendesk/events')
// Own auth (controller-scoped guard) or unauthenticated — exempt from the global auth pipeline.
@Public()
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
      'If the event type in the payload does not match the trigger config, the delivery is accepted (204) but no run is enqueued.',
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

    // Zendesk triggers are identified by having a config.eventType field.
    // A generic KF webhook trigger does not carry this field.
    const cfg = trigger.config as ZendeskTriggerConfig;
    if (!cfg?.['eventType']) {
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    // Resolve signing secret.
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

    const cfgEventType = cfg.eventType;
    const payloadEventType = inferEventType(payload);

    if (cfgEventType !== payloadEventType) {
      // Valid delivery but this trigger is not subscribed to this event type.
      // Return 204 so Zendesk does not retry.
      return;
    }

    // Normalize the payload into the typed trigger output shape.
    const normalized = normalizeZendeskPayload({ eventType: payloadEventType, raw: payload });

    await this.runs.enqueue({
      organizationId: trigger.organizationId,
      flowId: trigger.flowId,
      triggeredBy: RunTriggerENUM.WEBHOOK,
      triggerId: trigger.triggerId,
      inputs: {
        [trigger.vertexId]: { data: JSON.stringify(normalized) },
      },
    });
  }
}
