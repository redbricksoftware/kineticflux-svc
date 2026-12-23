import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { AlertKindENUM, AlertSeverityENUM } from '@kineticflux/shared-dto';
import express, { type Request } from 'express';
import request from 'supertest';
import { AlertService, type CreateAlertInput } from '../../alerts/services/alerts.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SHARED_REDIS_CLIENT } from '../../shared/shared.constants.js';
import { TokenWebhookConfig } from '../entities/token-webhook-config.entity.js';
import { TokenWebhookController } from './token-webhook.controller.js';
import { TOKEN_SVC_ALERT_SECRET, TOKEN_SVC_BILLING_SECRET, TOKEN_SVC_ORG_ID, TOKEN_SVC_REQUESTS, TOKEN_SVC_SENT_AT } from '../../../test/fixtures/tokenSvcWebhookRequests.js';

/** What token-svc really sends, over HTTP and through the real guard (svc-111-01, svc-112-01). */
describe('webhooks from token-svc', () => {
  let app: INestApplication;
  const create = jest.fn<Promise<unknown>, [CreateAlertInput]>();
  const emit = jest.fn();
  const known = new Set<string>();
  const set = jest.fn((key: string) => Promise.resolve(known.has(key) ? null : (known.add(key), 'OK')));

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [TokenWebhookController],
      providers: [
        { provide: AlertService, useValue: { create } },
        { provide: KFEventEmitterV2, useValue: { emit } },
        { provide: SHARED_REDIS_CLIENT, useValue: { set } },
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
    known.clear();
    set.mockClear();
    jest.spyOn(Date, 'now').mockReturnValue(TOKEN_SVC_SENT_AT + 2_000);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.TOKEN_SVC_WEBHOOK_REQUIRE_V2;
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

  describe('a recorded request that is sent again (svc-931-01)', () => {
    type Sent = { path: string; headers: Record<string, string>; body: string };
    /** As a token-svc sends it that signs the body only. */
    const oldForm = ({ headers, ...rest }: Sent): Sent => ({ ...rest, headers: { 'content-type': headers['content-type'], 'x-kf-signature': headers['x-kf-signature'] } });
    const { PCT_80, billing } = TOKEN_SVC_REQUESTS;
    const at = (minutes: number) => jest.spyOn(Date, 'now').mockReturnValue(TOKEN_SVC_SENT_AT + minutes * 60_000);

    it.each([6, -6])('is refused %i minutes from its time', async (minutes) => {
      at(minutes);
      await send(PCT_80).expect(401);
      await send(billing).expect(401);
      expect(create).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
    });

    it('is confirmed and does nothing more within its time', async () => {
      await send(billing).expect(200, { received: true });
      await send(billing).expect(200, { received: true });
      expect(emit).toHaveBeenCalledTimes(1);
    });

    it('counts as new when Redis does not answer', async () => {
      set.mockRejectedValueOnce(new Error('Command timed out'));
      await send(billing).expect(200, { received: true });
      expect(emit).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['another time', { 'x-kf-timestamp': String(TOKEN_SVC_SENT_AT / 1000 + 1) }],
      ['another event id', { 'x-kf-event-id': '33333333-3333-4333-8333-333333333333' }],
      ['no event id', { 'x-kf-event-id': '' }],
      ['no signature of the new form', { 'x-kf-signature-v2': '' }],
    ])('is refused with %s, although the signature of its body is right', async (_what, headers) => {
      await send({ ...billing, headers: { ...billing.headers, ...headers } }).expect(401);
      expect(emit).not.toHaveBeenCalled();
    });

    it('is accepted in the old form until that is switched off', async () => {
      at(600);
      await send(oldForm(PCT_80)).expect(200);
      await send(oldForm(billing)).expect(200);
      expect(set).not.toHaveBeenCalled();

      process.env.TOKEN_SVC_WEBHOOK_REQUIRE_V2 = 'true';
      await send(oldForm(PCT_80)).expect(401);
      await send(oldForm(billing)).expect(401);
      at(0);
      await send(PCT_80).expect(200);
    });
  });
});
