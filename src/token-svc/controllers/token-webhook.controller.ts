import { Body, Controller, HttpCode, HttpStatus, Inject, Logger, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Redis } from 'ioredis';
import { AlertKindENUM, AlertSeverityENUM, AlertSourceENUM } from '@kineticflux/shared-dto';
import type { BillingExportLateUsageDTO, BillingExportNotBilledDTO, TokenSvcWebhookEventDTO } from '@redbricksoftware/token-svc-sdk/types';
import { AlertService } from '../../alerts/services/alerts.service.js';
import { NotificationService } from '../../notifications-center/services/notification.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SHARED_REDIS_CLIENT } from '../../shared/shared.constants.js';
import { type TokenWebhookRequest, TokenWebhookSignatureGuard, WebhookKindAlert, WebhookKindBilling } from '../guards/token-webhook-signature.guard.js';
import { tokenAlertText } from '../tokenWebhookAlert.js';
import { Public } from '../../auth/decorators/public.decorator.js';

/** Well beyond the nine hours in which token-svc repeats a billing request. */
const KNOWN_BILLING_EVENT_SECONDS = 3 * 24 * 60 * 60;

/** Inbound billing webhook payload shape emitted by token-svc. */
interface BillingWebhookPayload {
  orgId: string;
  currency: string;
  period: { start: string; end: string };
  totalCents: string;
  eventCount: string;
  breakdownByModel: Array<{
    llm: string;
    model: string;
    inputTokens: string;
    outputTokens: string;
    cacheWriteTokens: string;
    cacheReadTokens: string;
    costCents: string;
  }>;
  /** Late usage of earlier months, in the total. (D97) */
  lateUsage?: BillingExportLateUsageDTO[];
  /** Not in the total: on the org's own key, or waived. (D101) */
  notBilled?: BillingExportNotBilledDTO[];
  lineItemsUrl: string;
}

/**
 * Receives HMAC-signed inbound webhooks from token-svc.
 *
 * Routes are NOT user-facing and carry no JWT auth. Authentication is purely
 * the HMAC-SHA256 signature verified by TokenWebhookSignatureGuard.
 *
 * @see meta/docs/superpowers/plans/2026-05-09-svc-token-webhook-ingress.md
 */
@ApiExcludeController()
@Controller('webhooks/token-svc')
// Own auth (controller-scoped guard) or unauthenticated — exempt from the global auth pipeline.
@Public()
export class TokenWebhookController {
  private readonly log = new Logger(TokenWebhookController.name);

  constructor(
    private readonly alertService: AlertService,
    private readonly notifications: NotificationService,
    private readonly events: KFEventEmitterV2,
    @Inject(SHARED_REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  /**
   * POST /webhooks/token-svc/:orgId/alert
   *
   * A limit or a warning level of credits or of a meter is reached: people are told in the
   * app and by mail, and the alert appears in the feed of the organization.
   *
   * token-svc repeats a request until it is confirmed, and staff can send an old one again.
   * The alert is written last and kept, so it marks the event as done. After a crash before
   * that, the claims of the notifications see to it that nobody is told twice.
   */
  @Post(':orgId/alert')
  @HttpCode(HttpStatus.OK)
  @WebhookKindAlert()
  @UseGuards(TokenWebhookSignatureGuard)
  async receiveAlert(@Param('orgId', ParseUUIDPipe) orgId: string, @Body() event: TokenSvcWebhookEventDTO, @Req() req: TokenWebhookRequest): Promise<{ received: true }> {
    const eventId = req.tokenWebhookEventId!;
    this.log.log(`token-svc alert webhook: org=${orgId} type=${event.eventType} event=${eventId}`);
    const text = tokenAlertText(event);
    if (!text) return { received: true };

    const about = {
      organizationId: orgId,
      kind: text.stopped ? AlertKindENUM.BUDGET_THRESHOLD_CUTOFF : AlertKindENUM.BUDGET_THRESHOLD_WARNING,
      source: AlertSourceENUM.SYSTEM,
      sourceId: `token-svc:${eventId}`,
    };
    if (await this.alertService.exists(about)) {
      this.log.log(`token-svc alert webhook: org=${orgId} event=${eventId} was received before`);
      return { received: true };
    }

    const { orgId: _orgId, occurredAt: _occurredAt, ...details } = event;
    await this.notifications.emitBillingEvent({ organizationId: orgId, eventId, type: text.notification, title: text.title, body: text.body, data: { ...details } });
    const alert = await this.alertService.create({ ...about, severity: text.stopped ? AlertSeverityENUM.CRITICAL : AlertSeverityENUM.WARNING, title: text.title, body: text.body, once: true, impact: { ...details } });
    if (alert) this.events.emit('token_webhook.alert.received', { organizationId: orgId, eventId, ...details });

    return { received: true };
  }

  /**
   * POST /webhooks/token-svc/:orgId/billing
   *
   * Fires once a month with the org's billing export. Emits a domain event
   * for downstream consumers (billing UI, finance integrations). No entity
   * stored in svc v1 — token-svc is the source of truth. A request that
   * token-svc repeats, or someone else, is confirmed and does nothing more.
   */
  @Post(':orgId/billing')
  @HttpCode(HttpStatus.OK)
  @WebhookKindBilling()
  @UseGuards(TokenWebhookSignatureGuard)
  async receiveBilling(@Param('orgId', ParseUUIDPipe) orgId: string, @Body() payload: BillingWebhookPayload, @Req() req: TokenWebhookRequest): Promise<{ received: true }> {
    this.log.log(`token-svc billing webhook: org=${orgId} period=${payload.period.start}→${payload.period.end} totalCents=${payload.totalCents}`);

    if (await this.isKnownBillingEvent(orgId, req.tokenWebhookEventId!)) {
      this.log.log(`token-svc billing webhook: org=${orgId} event=${req.tokenWebhookEventId} was received before`);
      return { received: true };
    }

    this.events.emit('token_webhook.billing.received', {
      organizationId: orgId,
      currency: payload.currency,
      period: payload.period,
      totalCents: payload.totalCents,
      eventCount: payload.eventCount,
      breakdownByModel: payload.breakdownByModel,
      ...(payload.lateUsage ? { lateUsage: payload.lateUsage } : {}),
      ...(payload.notBilled ? { notBilled: payload.notBilled } : {}),
      lineItemsUrl: payload.lineItemsUrl,
    });

    return { received: true };
  }

  /** Remembers the event. Without Redis it counts as new: a second audit line is better than none. */
  private async isKnownBillingEvent(orgId: string, eventId: string): Promise<boolean> {
    try {
      return (await this.redis.set(`kf:token-webhook:billing:${orgId}:${eventId}`, '1', 'EX', KNOWN_BILLING_EVENT_SECONDS, 'NX')) === null;
    } catch (err) {
      this.log.warn(`token-svc billing webhook: cannot tell whether org=${orgId} event=${eventId} is a repetition: ${(err as Error).message}`);
      return false;
    }
  }
}
