import { Body, Controller, HttpCode, HttpStatus, Inject, Logger, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Redis } from 'ioredis';
import { AlertKindENUM, AlertSeverityENUM, AlertSourceENUM } from '@kineticflux/shared-dto';
import type { BillingExportLateUsageDTO, BillingExportNotBilledDTO } from '@kineticflux/shared-dto/token-svc/billingExport.dto';
import { AlertService } from '../../alerts/services/alerts.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SHARED_REDIS_CLIENT } from '../../shared/shared.constants.js';
import { type TokenWebhookRequest, TokenWebhookSignatureGuard, WebhookKindAlert, WebhookKindBilling } from '../guards/token-webhook-signature.guard.js';
import { Public } from '../../auth/decorators/public.decorator.js';

/** Inbound alert webhook payload shape emitted by token-svc (CreditAlertDeliveryService). */
interface AlertWebhookPayload {
  orgId: string;
  /** The billing period, e.g. `2026-12`. */
  periodKey: string;
  /** `PCT_<n>`, `CUTOFF`, `OVERAGE_STARTED` or `OVERAGE_CAP`. Fires once per org and period. */
  thresholdKind: string;
  spentCredits: string;
  allotmentCredits: string;
  /** Only with `PCT_<n>`. */
  percent?: number;
}

/** Kinds that mean that token-svc refuses further usage; all others only warn. */
const STOPPED_TITLES: Record<string, string> = {
  CUTOFF: 'The credit limit of this period is reached, AI usage is stopped',
  OVERAGE_CAP: 'The overage limit of this period is reached, AI usage is stopped',
};

function warningTitle({ thresholdKind, percent }: AlertWebhookPayload): string {
  if (thresholdKind === 'OVERAGE_STARTED') return 'All credits of this period are used, usage continues as overage';
  if (percent !== undefined) return `${percent}% of the credits of this period are used`;
  return `Credit threshold ${thresholdKind} of this period is reached`;
}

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
    private readonly events: KFEventEmitterV2,
    @Inject(SHARED_REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  /**
   * POST /webhooks/token-svc/:orgId/alert
   *
   * Fires when an org crosses a credit threshold. Creates an `Alert` row via
   * `AlertService` so the threshold crossing appears in the org's alert feed.
   * Also emits `token_webhook.alert.received` for any downstream consumers.
   */
  @Post(':orgId/alert')
  @HttpCode(HttpStatus.OK)
  @WebhookKindAlert()
  @UseGuards(TokenWebhookSignatureGuard)
  async receiveAlert(@Param('orgId', ParseUUIDPipe) orgId: string, @Body() payload: AlertWebhookPayload): Promise<{ received: true }> {
    const { periodKey, thresholdKind, spentCredits, allotmentCredits, percent } = payload;
    this.log.log(`token-svc alert webhook: org=${orgId} period=${periodKey} kind=${thresholdKind}`);

    const stoppedTitle = STOPPED_TITLES[thresholdKind];
    const alert = await this.alertService.create({
      organizationId: orgId,
      kind: stoppedTitle ? AlertKindENUM.BUDGET_THRESHOLD_CUTOFF : AlertKindENUM.BUDGET_THRESHOLD_WARNING,
      severity: stoppedTitle ? AlertSeverityENUM.CRITICAL : AlertSeverityENUM.WARNING,
      title: stoppedTitle ?? warningTitle(payload),
      body: `Period ${periodKey}: ${spentCredits} of ${allotmentCredits} credits used.`,
      source: AlertSourceENUM.SYSTEM,
      // token-svc repeats a request whose answer it did not get. A threshold fires once
      // per period, so this is what its event id is made of; older ones send no id.
      sourceId: `credit:${periodKey}:${thresholdKind}`,
      once: true,
      impact: { periodKey, thresholdKind, spentCredits, allotmentCredits, ...(percent === undefined ? {} : { percent }) },
    });
    if (!alert) {
      this.log.log(`token-svc alert webhook: org=${orgId} period=${periodKey} kind=${thresholdKind} was received before`);
      return { received: true };
    }

    this.events.emit('token_webhook.alert.received', { organizationId: orgId, periodKey, thresholdKind, spentCredits, allotmentCredits });

    return { received: true };
  }

  /**
   * POST /webhooks/token-svc/:orgId/billing
   *
   * Fires once a month with the org's billing export. Emits a domain event
   * for downstream consumers (billing UI, finance integrations). No entity
   * stored in svc v1 — token-svc is the source of truth. A request that
   * token-svc repeats, or someone else, is confirmed and does nothing more; one of the
   * old form has no event id and adds a second line to the audit log.
   */
  @Post(':orgId/billing')
  @HttpCode(HttpStatus.OK)
  @WebhookKindBilling()
  @UseGuards(TokenWebhookSignatureGuard)
  async receiveBilling(@Param('orgId', ParseUUIDPipe) orgId: string, @Body() payload: BillingWebhookPayload, @Req() req: TokenWebhookRequest): Promise<{ received: true }> {
    this.log.log(`token-svc billing webhook: org=${orgId} period=${payload.period.start}→${payload.period.end} totalCents=${payload.totalCents}`);

    if (req.tokenWebhookEventId && (await this.isKnownBillingEvent(orgId, req.tokenWebhookEventId))) {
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
