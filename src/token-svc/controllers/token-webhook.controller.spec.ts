/**
 * Unit tests for TokenWebhookController (SVC-TEST-007) — the inbound
 * alert/billing webhook payload-mapping logic that the signature guard
 * (already covered by token-webhook-signature.guard.spec.ts) protects:
 * the AlertService.create call shape, and both token_webhook.*.received
 * event emissions. What each threshold kind becomes is covered with recorded
 * requests in token-webhook.ingress.spec.ts.
 *
 * Strategy: mock AlertService + KFEventEmitterV2; bypass guards; call
 * controller methods directly (same pattern as admin-token-svc.controller.spec.ts).
 */
import { Test, TestingModule } from '@nestjs/testing';
import { Alert, AlertKindENUM, AlertSeverityENUM, AlertSourceENUM } from '@kineticflux/shared-dto';
import { AlertService } from '../../alerts/services/alerts.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SHARED_REDIS_CLIENT } from '../../shared/shared.constants.js';
import { TokenWebhookSignatureGuard } from '../guards/token-webhook-signature.guard.js';
import { TokenWebhookController } from './token-webhook.controller.js';

describe('TokenWebhookController', () => {
  let controller: TokenWebhookController;
  let alertServiceMock: jest.Mocked<Pick<AlertService, 'create'>>;
  let eventsMock: { emit: jest.Mock };

  const ORG_ID = '00000000-0000-0000-0000-000000000001';
  const REQUEST = { params: { orgId: ORG_ID }, headers: {} };

  beforeEach(async () => {
    alertServiceMock = { create: jest.fn().mockResolvedValue(null) };
    eventsMock = { emit: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [TokenWebhookController],
      providers: [
        { provide: AlertService, useValue: alertServiceMock },
        { provide: KFEventEmitterV2, useValue: eventsMock },
        { provide: SHARED_REDIS_CLIENT, useValue: {} },
      ],
    })
      .overrideGuard(TokenWebhookSignatureGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = module.get(TokenWebhookController);
  });

  describe('receiveAlert', () => {
    const basePayload = { orgId: ORG_ID, periodKey: '2026-06', thresholdKind: 'CUTOFF', spentCredits: '10000', allotmentCredits: '10000' };

    it('sets source=SYSTEM and carries the payload in the impact', async () => {
      await controller.receiveAlert(ORG_ID, { ...basePayload, thresholdKind: 'PCT_50', percent: 50 });

      expect(alertServiceMock.create).toHaveBeenCalledWith(
        expect.objectContaining({
          source: AlertSourceENUM.SYSTEM,
          impact: { periodKey: '2026-06', thresholdKind: 'PCT_50', spentCredits: '10000', allotmentCredits: '10000', percent: 50 },
        }),
      );
    });

    it('emits token_webhook.alert.received with the mapped fields', async () => {
      alertServiceMock.create.mockResolvedValue({} as Alert);
      await controller.receiveAlert(ORG_ID, basePayload);

      expect(eventsMock.emit).toHaveBeenCalledWith('token_webhook.alert.received', { organizationId: ORG_ID, periodKey: '2026-06', thresholdKind: 'CUTOFF', spentCredits: '10000', allotmentCredits: '10000' });
    });

    it('names a kind that it does not know yet, as a warning', async () => {
      await expect(controller.receiveAlert(ORG_ID, { ...basePayload, thresholdKind: 'NEW_KIND' })).resolves.toEqual({ received: true });

      expect(alertServiceMock.create).toHaveBeenCalledWith(expect.objectContaining({ kind: AlertKindENUM.BUDGET_THRESHOLD_WARNING, severity: AlertSeverityENUM.WARNING, title: 'Credit threshold NEW_KIND of this period is reached' }));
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
      await controller.receiveBilling(ORG_ID, billingPayload, REQUEST);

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

    it('passes late usage and what is not billed on (D97, D101)', async () => {
      const lateUsage = [{ month: '2026-05', totalCents: '20', eventCount: '1', breakdownByModel: [] }];
      const notBilled = [{ kind: 'own_key' as const, costCents: '7', eventCount: '1' }];
      await controller.receiveBilling(ORG_ID, { ...billingPayload, lateUsage, notBilled }, REQUEST);
      expect(eventsMock.emit).toHaveBeenCalledWith('token_webhook.billing.received', expect.objectContaining({ lateUsage, notBilled }));
    });

    it('does not call AlertService (billing has no Alert row in v1)', async () => {
      await controller.receiveBilling(ORG_ID, billingPayload, REQUEST);
      expect(alertServiceMock.create).not.toHaveBeenCalled();
    });

    it('returns { received: true }', async () => {
      await expect(controller.receiveBilling(ORG_ID, billingPayload, REQUEST)).resolves.toEqual({ received: true });
    });
  });
});
