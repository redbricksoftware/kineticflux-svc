import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { AlertKindENUM, AlertSeverityENUM } from '@kineticflux/shared-dto';
import express, { type Request } from 'express';
import request from 'supertest';
import { AlertService, type CreateAlertInput } from '../../alerts/services/alerts.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { TokenWebhookConfig } from '../entities/token-webhook-config.entity.js';
import { TokenWebhookController } from './token-webhook.controller.js';
import { TOKEN_SVC_ALERT_SECRET, TOKEN_SVC_BILLING_SECRET, TOKEN_SVC_ORG_ID, TOKEN_SVC_REQUESTS } from '../../../test/fixtures/tokenSvcWebhookRequests.js';

/** What token-svc really sends, over HTTP and through the real guard (svc-111-01, svc-112-01). */
describe('webhooks from token-svc', () => {
  let app: INestApplication;
  const create = jest.fn<Promise<unknown>, [CreateAlertInput]>();
  const emit = jest.fn();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [TokenWebhookController],
      providers: [
        { provide: AlertService, useValue: { create } },
        { provide: KFEventEmitterV2, useValue: { emit } },
        { provide: getRepositoryToken(TokenWebhookConfig, 'read'), useValue: { findOne: () => Promise.resolve({ organizationId: TOKEN_SVC_ORG_ID, alertWebhookSecretRefId: 'alert', billingWebhookSecretRefId: 'billing' }) } },
        { provide: SecretRefService, useValue: { resolve: (_org: string, ref: string) => Promise.resolve(ref === 'alert' ? TOKEN_SVC_ALERT_SECRET : TOKEN_SVC_BILLING_SECRET) } },
      ],
    }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false });
    // As in main.ts.
    app.use(express.json({ verify: (req, _res, buf) => void ((req as Request & { rawBody?: Buffer }).rawBody = Buffer.from(buf)) }));
    await app.init();
  });
  afterAll(() => app.close());
  beforeEach(() => {
    create.mockReset().mockResolvedValue({ alertId: 'a1' });
    emit.mockReset();
  });

  const send = (r: { path: string; headers: Record<string, string>; body: string }, body = r.body) =>
    request(app.getHttpServer() as Parameters<typeof request>[0])
      .post(r.path)
      .set(r.headers)
      .send(body);

  it.each([
    ['PCT_80', AlertKindENUM.BUDGET_THRESHOLD_WARNING, AlertSeverityENUM.WARNING, '80% of the credits of this period are used', '800 of 1000'],
    ['CUTOFF', AlertKindENUM.BUDGET_THRESHOLD_CUTOFF, AlertSeverityENUM.CRITICAL, 'The credit limit of this period is reached, AI usage is stopped', '1000 of 1000'],
    ['OVERAGE_STARTED', AlertKindENUM.BUDGET_THRESHOLD_WARNING, AlertSeverityENUM.WARNING, 'All credits of this period are used, usage continues as overage', '1000 of 1000'],
    ['OVERAGE_CAP', AlertKindENUM.BUDGET_THRESHOLD_CUTOFF, AlertSeverityENUM.CRITICAL, 'The overage limit of this period is reached, AI usage is stopped', '1500 of 1000'],
  ] as const)('%s becomes an alert that says what happened', async (which, kind, severity, title, spent) => {
    await send(TOKEN_SVC_REQUESTS[which]).expect(200, { received: true });

    expect(create).toHaveBeenCalledTimes(1);
    const alert = create.mock.calls[0][0];
    expect(alert).toMatchObject({ organizationId: TOKEN_SVC_ORG_ID, kind, severity, title, sourceId: `credit:2026-12:${which}`, once: true });
    expect(alert.body).toBe(`Period 2026-12: ${spent} credits used.`);
    expect(JSON.stringify(alert)).not.toMatch(/NaN|undefined/);
    expect(emit).toHaveBeenCalledWith('token_webhook.alert.received', expect.objectContaining({ organizationId: TOKEN_SVC_ORG_ID, periodKey: '2026-12', thresholdKind: which }));
  });

  it('an alert that svc already has is confirmed and does nothing more', async () => {
    create.mockResolvedValue(null);
    await send(TOKEN_SVC_REQUESTS.PCT_80).expect(200, { received: true });
    expect(emit).not.toHaveBeenCalled();
  });

  it('takes the billing export', async () => {
    await send(TOKEN_SVC_REQUESTS.billing).expect(200, { received: true });
    expect(emit).toHaveBeenCalledWith('token_webhook.billing.received', expect.objectContaining({ organizationId: TOKEN_SVC_ORG_ID, totalCents: '1234', eventCount: '42' }));
  });

  it('refuses a changed body and the secret of the other webhook', async () => {
    const { PCT_80, billing } = TOKEN_SVC_REQUESTS;
    await send(PCT_80, PCT_80.body.replace('800', '900')).expect(401);
    await send({ ...PCT_80, path: billing.path }).expect(401);
    expect(create).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });
});
