/**
 * Unit tests for TokenWebhookController (SVC-TEST-007) — the inbound
 * alert/billing webhook payload-mapping logic that the signature guard
 * (already covered by token-webhook-signature.guard.spec.ts) protects:
 * the cutoff/warning kind+severity mapping, the cents->USD title formatting,
 * the AlertService.create call shape, and both token_webhook.*.received
 * event emissions.
 *
 * Strategy: mock AlertService + KFEventEmitterV2; bypass guards; call
 * controller methods directly (same pattern as admin-token-svc.controller.spec.ts).
 */
import { Test, TestingModule } from '@nestjs/testing';
import { AlertKindENUM, AlertSeverityENUM, AlertSourceENUM } from '@kineticflux/shared-dto';
import { AlertService } from '../../alerts/services/alerts.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { TokenWebhookSignatureGuard } from '../guards/token-webhook-signature.guard.js';
import { TokenWebhookController } from './token-webhook.controller.js';

describe('TokenWebhookController', () => {
  let controller: TokenWebhookController;
  let alertServiceMock: jest.Mocked<Pick<AlertService, 'create'>>;
  let eventsMock: { emit: jest.Mock };

  const ORG_ID = '00000000-0000-0000-0000-000000000001';

  beforeEach(async () => {
    alertServiceMock = { create: jest.fn().mockResolvedValue(null) };
    eventsMock = { emit: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [TokenWebhookController],
      providers: [
        { provide: AlertService, useValue: alertServiceMock },
        { provide: KFEventEmitterV2, useValue: eventsMock },
      ],
    })
      .overrideGuard(TokenWebhookSignatureGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = module.get(TokenWebhookController);
  });

  describe('receiveAlert', () => {
    const basePayload = {
      orgId: ORG_ID,
      periodType: 'month' as const,
      periodStart: '2026-06-01',
      periodEnd: '2026-06-30',
      thresholdKind: 'cutoff' as const,
      currentCents: '10000',
      capCents: '10000',
      currency: 'USD',
    };

    it('maps thresholdKind=cutoff to BUDGET_THRESHOLD_CUTOFF + CRITICAL', async () => {
      await controller.receiveAlert(ORG_ID, basePayload);

      expect(alertServiceMock.create).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: ORG_ID,
          kind: AlertKindENUM.BUDGET_THRESHOLD_CUTOFF,
          severity: AlertSeverityENUM.CRITICAL,
        }),
      );
    });

    it('maps thresholdKind=warning to BUDGET_THRESHOLD_WARNING + WARNING', async () => {
      await controller.receiveAlert(ORG_ID, { ...basePayload, thresholdKind: 'warning' });

      expect(alertServiceMock.create).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: AlertKindENUM.BUDGET_THRESHOLD_WARNING,
          severity: AlertSeverityENUM.WARNING,
        }),
      );
    });

    it('formats currentCents/capCents as USD in the title', async () => {
      await controller.receiveAlert(ORG_ID, { ...basePayload, currentCents: '123456', capCents: '150000' });

      const currentUsdMatcher: unknown = expect.stringContaining('$1234.56');
      expect(alertServiceMock.create).toHaveBeenCalledWith(expect.objectContaining({ title: currentUsdMatcher }));

      const capUsdMatcher: unknown = expect.stringContaining('cap $1500.00');
      expect(alertServiceMock.create).toHaveBeenCalledWith(expect.objectContaining({ title: capUsdMatcher }));
    });

    it('sets source=SYSTEM, sourceId=null, and a 5-minute debounce', async () => {
      await controller.receiveAlert(ORG_ID, basePayload);

      expect(alertServiceMock.create).toHaveBeenCalledWith(
        expect.objectContaining({
          source: AlertSourceENUM.SYSTEM,
          sourceId: null,
          debounceMs: 5 * 60 * 1000,
        }),
      );
    });

    it('carries the impact fields through from the payload', async () => {
      await controller.receiveAlert(ORG_ID, basePayload);

      expect(alertServiceMock.create).toHaveBeenCalledWith(
        expect.objectContaining({
          impact: {
            periodType: basePayload.periodType,
            periodStart: basePayload.periodStart,
            periodEnd: basePayload.periodEnd,
            thresholdKind: basePayload.thresholdKind,
            currentCents: basePayload.currentCents,
            capCents: basePayload.capCents,
            currency: basePayload.currency,
          },
        }),
      );
    });

    it('emits token_webhook.alert.received with the mapped fields', async () => {
      await controller.receiveAlert(ORG_ID, basePayload);

      expect(eventsMock.emit).toHaveBeenCalledWith('token_webhook.alert.received', {
        organizationId: ORG_ID,
        periodType: basePayload.periodType,
        thresholdKind: basePayload.thresholdKind,
        currentCents: basePayload.currentCents,
        capCents: basePayload.capCents,
      });
    });

    it('returns { received: true }', async () => {
      await expect(controller.receiveAlert(ORG_ID, basePayload)).resolves.toEqual({ received: true });
    });

    it('a non-numeric currentCents produces a "$NaN" title rather than throwing (negative path — no DTO validation on this plain interface)', async () => {
      await expect(controller.receiveAlert(ORG_ID, { ...basePayload, currentCents: 'not-a-number' })).resolves.toEqual({ received: true });

      const nanTitleMatcher: unknown = expect.stringContaining('$NaN');
      expect(alertServiceMock.create).toHaveBeenCalledWith(expect.objectContaining({ title: nanTitleMatcher }));
    });
  });

  describe('receiveBilling', () => {
    const billingPayload = {
      orgId: ORG_ID,
      currency: 'USD',
      period: { start: '2026-06-01', end: '2026-06-30' },
      totalCents: '500000',
      eventCount: '42',
      breakdownByModel: [
        {
          llm: 'anthropic',
          model: 'claude-opus-4-7',
          inputTokens: '1000',
          outputTokens: '500',
          cacheWriteTokens: '0',
          cacheReadTokens: '0',
          costCents: '500000',
        },
      ],
      lineItemsUrl: 'https://example.com/line-items.csv',
    };

    it('emits token_webhook.billing.received with the full payload shape', async () => {
      await controller.receiveBilling(ORG_ID, billingPayload);

      expect(eventsMock.emit).toHaveBeenCalledWith('token_webhook.billing.received', {
        organizationId: ORG_ID,
        currency: billingPayload.currency,
        period: billingPayload.period,
        totalCents: billingPayload.totalCents,
        eventCount: billingPayload.eventCount,
        breakdownByModel: billingPayload.breakdownByModel,
        lineItemsUrl: billingPayload.lineItemsUrl,
      });
    });

    it('does not call AlertService (billing has no Alert row in v1)', async () => {
      await controller.receiveBilling(ORG_ID, billingPayload);
      expect(alertServiceMock.create).not.toHaveBeenCalled();
    });

    it('returns { received: true }', async () => {
      await expect(controller.receiveBilling(ORG_ID, billingPayload)).resolves.toEqual({ received: true });
    });
  });
});
