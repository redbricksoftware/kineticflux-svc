import { Body, Controller, HttpCode, HttpStatus, Logger, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { AlertKindENUM, AlertSeverityENUM, AlertSourceENUM } from '@kineticflux/shared-dto';
import { AlertService } from '../../alerts/services/alerts.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { TokenWebhookSignatureGuard, WebhookKindAlert, WebhookKindBilling } from '../guards/token-webhook-signature.guard.js';
import { Public } from '../../auth/decorators/public.decorator.js';

/** Inbound alert webhook payload shape emitted by token-svc. */
interface AlertWebhookPayload {
  orgId: string;
  periodType: 'day' | 'week' | 'month' | 'year';
  periodStart: string;
  periodEnd: string;
  thresholdKind: 'warning' | 'cutoff';
  currentCents: string;
  capCents: string;
  currency: string;
}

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
  ) {}

  /**
   * POST /webhooks/token-svc/:orgId/alert
   *
   * Fires when an org crosses a budget threshold. Creates an `Alert` row via
   * `AlertService` so the threshold crossing appears in the org's alert feed.
   * Also emits `token_webhook.alert.received` for any downstream consumers.
   */
  @Post(':orgId/alert')
  @HttpCode(HttpStatus.OK)
  @WebhookKindAlert()
  @UseGuards(TokenWebhookSignatureGuard)
  async receiveAlert(@Param('orgId', ParseUUIDPipe) orgId: string, @Body() payload: AlertWebhookPayload): Promise<{ received: true }> {
    this.log.log(`token-svc alert webhook: org=${orgId} period=${payload.periodType} kind=${payload.thresholdKind}`);

    const isCutoff = payload.thresholdKind === 'cutoff';
    const kind = isCutoff ? AlertKindENUM.BUDGET_THRESHOLD_CUTOFF : AlertKindENUM.BUDGET_THRESHOLD_WARNING;
    const severity = isCutoff ? AlertSeverityENUM.CRITICAL : AlertSeverityENUM.WARNING;
    const thresholdLabel = isCutoff ? 'cutoff' : 'warning';
    const currentUsd = (Number(payload.currentCents) / 100).toFixed(2);
    const capUsd = (Number(payload.capCents) / 100).toFixed(2);

    await this.alertService.create({
      organizationId: orgId,
      kind,
      severity,
      title: `Budget ${thresholdLabel} reached: ${payload.periodType} spend is $${currentUsd} (cap $${capUsd})`,
      body: `Period: ${payload.periodStart} – ${payload.periodEnd}. Threshold kind: ${payload.thresholdKind}.`,
      source: AlertSourceENUM.SYSTEM,
      sourceId: null,
      impact: {
        periodType: payload.periodType,
        periodStart: payload.periodStart,
        periodEnd: payload.periodEnd,
        thresholdKind: payload.thresholdKind,
        currentCents: payload.currentCents,
        capCents: payload.capCents,
        currency: payload.currency,
      },
      // Debounce per (org, kind) so rapid threshold re-crossings merge.
      debounceMs: 5 * 60 * 1000,
    });

    this.events.emit('token_webhook.alert.received', {
      organizationId: orgId,
      periodType: payload.periodType,
      thresholdKind: payload.thresholdKind,
      currentCents: payload.currentCents,
      capCents: payload.capCents,
    });

    return { received: true };
  }

  /**
   * POST /webhooks/token-svc/:orgId/billing
   *
   * Fires once a month with the org's billing export. Emits a domain event
   * for downstream consumers (billing UI, finance integrations). No entity
   * stored in svc v1 — token-svc is the source of truth.
   */
  @Post(':orgId/billing')
  @HttpCode(HttpStatus.OK)
  @WebhookKindBilling()
  @UseGuards(TokenWebhookSignatureGuard)
  receiveBilling(@Param('orgId', ParseUUIDPipe) orgId: string, @Body() payload: BillingWebhookPayload): Promise<{ received: true }> {
    this.log.log(`token-svc billing webhook: org=${orgId} period=${payload.period.start}→${payload.period.end} totalCents=${payload.totalCents}`);

    this.events.emit('token_webhook.billing.received', {
      organizationId: orgId,
      currency: payload.currency,
      period: payload.period,
      totalCents: payload.totalCents,
      eventCount: payload.eventCount,
      breakdownByModel: payload.breakdownByModel,
      lineItemsUrl: payload.lineItemsUrl,
    });

    return Promise.resolve({ received: true });
  }
}
