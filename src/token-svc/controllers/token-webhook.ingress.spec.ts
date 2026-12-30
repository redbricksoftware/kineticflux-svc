import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { AlertKindENUM, AlertSeverityENUM, AlertSourceENUM, NotificationTypeENUM } from '@kineticflux/shared-dto';
import { WebhookEventTypeENUM as E } from '@redbricksoftware/token-svc-sdk/types';
import express, { type Request } from 'express';
import request from 'supertest';
import { AlertService, type CreateAlertInput } from '../../alerts/services/alerts.service.js';
import type { BillingEvent } from '../../notifications-center/billingEvent.js';
import { NotificationService } from '../../notifications-center/services/notification.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SHARED_REDIS_CLIENT } from '../../shared/shared.constants.js';
import { TokenWebhookConfig } from '../entities/token-webhook-config.entity.js';
import { TokenWebhookController } from './token-webhook.controller.js';
import { BILLING, PCT_80, TOKEN_SVC_ALERT_SECRET, TOKEN_SVC_BILLING_SECRET, TOKEN_SVC_ORG_ID, TOKEN_SVC_SENT_AT, creditAlert, meterAlert, signed, type SentWebhook } from '../../../test/fixtures/tokenSvcWebhookRequests.js';

const { BUDGET_THRESHOLD_WARNING, BUDGET_THRESHOLD_CUTOFF } = AlertKindENUM;
const { CREDIT_THRESHOLD, CREDIT_CUTOFF, CREDIT_OVERAGE } = NotificationTypeENUM;

/** Over HTTP and through the real guard (svc-111-01, svc-112-01). */
describe('webhooks from token-svc', () => {
  let app: INestApplication;
  const create = jest.fn<Promise<unknown>, [CreateAlertInput]>();
  const exists = jest.fn<Promise<boolean>, [object]>();
  const notify = jest.fn<Promise<unknown>, [BillingEvent]>();
  const emit = jest.fn();
  const known = new Set<string>();
  const set = jest.fn((key: string) => Promise.resolve(known.has(key) ? null : (known.add(key), 'OK')));

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [TokenWebhookController],
      providers: [
        { provide: AlertService, useValue: { create, exists } },
        { provide: NotificationService, useValue: { emitBillingEvent: notify } },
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
    exists.mockReset().mockResolvedValue(false);
    notify.mockReset().mockResolvedValue({ created: 1 });
    emit.mockReset();
    known.clear();
    set.mockClear();
    jest.spyOn(Date, 'now').mockReturnValue(TOKEN_SVC_SENT_AT + 2_000);
  });
  afterEach(() => jest.restoreAllMocks());

  const send = (r: SentWebhook, body = r.body) =>
    request(app.getHttpServer() as Parameters<typeof request>[0])
      .post(r.path)
      .set(r.headers)
      .send(body);

  it.each([
    [creditAlert(E.CREDIT_THRESHOLD_REACHED, 'PCT_80', { percent: 80 }), BUDGET_THRESHOLD_WARNING, CREDIT_THRESHOLD, '80% of the credits of this period are used'],
    [creditAlert(E.CREDIT_HARD_CAP_REACHED, 'CUTOFF'), BUDGET_THRESHOLD_CUTOFF, CREDIT_CUTOFF, 'The credit limit of this period is reached, AI usage is stopped'],
    [creditAlert(E.CREDIT_SOFT_CAP_REACHED, 'DAILY_WARN_2026-12-23', { window: 'DAY' }), BUDGET_THRESHOLD_WARNING, CREDIT_THRESHOLD, 'The daily credit warning level is reached'],
    [creditAlert(E.CREDIT_SOFT_CAP_REACHED, 'WEEKLY_WARN_2026-W52', { window: 'WEEK' }), BUDGET_THRESHOLD_WARNING, CREDIT_THRESHOLD, 'The weekly credit warning level is reached'],
    [creditAlert(E.CREDIT_VELOCITY_CUTOFF_REACHED, 'DAILY_CUTOFF_2026-12-23', { window: 'DAY' }), BUDGET_THRESHOLD_CUTOFF, CREDIT_CUTOFF, 'The daily credit limit is reached, AI usage is stopped until 00:00 UTC'],
    [creditAlert(E.CREDIT_VELOCITY_CUTOFF_REACHED, 'WEEKLY_CUTOFF_2026-W52', { window: 'WEEK' }), BUDGET_THRESHOLD_CUTOFF, CREDIT_CUTOFF, 'The weekly credit limit is reached, AI usage is stopped until Monday 00:00 UTC'],
    [creditAlert(E.CREDIT_OVERAGE_STARTED, 'OVERAGE_STARTED'), BUDGET_THRESHOLD_WARNING, CREDIT_OVERAGE, 'All credits of this period are used, usage continues as overage'],
    [creditAlert(E.CREDIT_OVERAGE_CAP_REACHED, 'OVERAGE_CAP'), BUDGET_THRESHOLD_CUTOFF, CREDIT_CUTOFF, 'The overage limit of this period is reached, AI usage is stopped'],
  ])('tells about $thresholdKind', async (event, kind, type, title) => {
    await send(signed('alert', event)).expect(200, { received: true });

    const body = 'Period 2026-12: 800 of 1000 credits used.';
    const { orgId: _orgId, occurredAt: _occurredAt, ...details } = event;
    expect(create.mock.calls).toEqual([
      [
        {
          organizationId: TOKEN_SVC_ORG_ID,
          kind,
          severity: kind === BUDGET_THRESHOLD_CUTOFF ? AlertSeverityENUM.CRITICAL : AlertSeverityENUM.WARNING,
          source: AlertSourceENUM.SYSTEM,
          sourceId: 'token-svc:alert-event',
          title,
          body,
          once: true,
          impact: details,
        },
      ],
    ]);
    expect(notify.mock.calls).toEqual([[{ organizationId: TOKEN_SVC_ORG_ID, eventId: 'alert-event', type, title, body, data: details }]]);
    expect(emit).toHaveBeenCalledWith('token_webhook.alert.received', { organizationId: TOKEN_SVC_ORG_ID, eventId: 'alert-event', ...details });
  });

  it.each([
    [meterAlert(E.METER_THRESHOLD_REACHED, 'PCT_80', { percent: 80 }), BUDGET_THRESHOLD_WARNING, CREDIT_THRESHOLD, '80% of the limit for flow-compute is used'],
    [meterAlert(E.METER_SOFT_CAP_REACHED, 'SOFT_CAP'), BUDGET_THRESHOLD_WARNING, CREDIT_THRESHOLD, 'The warning level for flow-compute is reached'],
    [meterAlert(E.METER_HARD_CAP_REACHED, 'HARD_CAP', { dimensionKey: 'flowId', dimensionValue: 'f1' }), BUDGET_THRESHOLD_CUTOFF, CREDIT_CUTOFF, 'The limit for flow-compute (flowId: f1) is reached'],
  ])('tells about $thresholdKind of a meter', async (event, kind, type, title) => {
    await send(signed('alert', event)).expect(200);
    expect(create.mock.calls[0][0]).toMatchObject({ kind, title, body: '2026-12-23: 8 of 10 used.' });
    expect(notify.mock.calls[0][0]).toMatchObject({ type, title });
  });

  it('cuts a title that is longer than its column, so that somebody is told', async () => {
    await send(signed('alert', meterAlert(E.METER_HARD_CAP_REACHED, 'HARD_CAP', { meterSlug: 'm'.repeat(64), dimensionKey: 'k'.repeat(128), dimensionValue: '😀'.repeat(100) }))).expect(200);
    const { title } = notify.mock.calls[0][0] as unknown as { title: string };
    expect(title.length).toBeLessThanOrEqual(255);
    expect(title).toMatch(/^The limit for m{64} \(k{128}: .*…$/u);
    // No half of an emoji.
    expect(Buffer.from(title).toString()).toBe(title);
  });

  it('confirms a test and tells nobody', async () => {
    await send(signed('alert', { eventType: E.WEBHOOK_TEST, occurredAt: '', orgId: TOKEN_SVC_ORG_ID, message: 'hello' })).expect(200, { received: true });
    expect(create).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('does not lose a kind that it does not know yet', async () => {
    await send(signed('alert', { eventType: 'credit.new_kind', orgId: TOKEN_SVC_ORG_ID })).expect(200);
    expect(create.mock.calls[0][0]).toMatchObject({ kind: BUDGET_THRESHOLD_WARNING, title: 'The token service reports credit.new_kind' });
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('an alert that svc already has is confirmed and does nothing more', async () => {
    exists.mockResolvedValue(true);
    await send(PCT_80).expect(200, { received: true });
    expect(exists).toHaveBeenCalledWith(expect.objectContaining({ sourceId: 'token-svc:alert-event' }));
    expect(notify).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it('writes the alert only after people were told, so that token-svc sends it again if that failed', async () => {
    notify.mockRejectedValue(new Error('db down'));
    await send(PCT_80).expect(500);
    expect(create).not.toHaveBeenCalled();
  });

  it('takes the billing export', async () => {
    await send(BILLING).expect(200, { received: true });
    expect(emit).toHaveBeenCalledWith('token_webhook.billing.received', expect.objectContaining({ organizationId: TOKEN_SVC_ORG_ID, totalCents: '1234', eventCount: '42' }));
  });

  it('refuses a changed body and the secret of the other webhook', async () => {
    await send(PCT_80, PCT_80.body.replace('800', '900')).expect(401);
    await send({ ...PCT_80, path: BILLING.path }).expect(401);
    expect(create).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  describe('a recorded request that is sent again (svc-931-01)', () => {
    it.each([6, -6])('is refused %i minutes from its time', async (minutes) => {
      jest.spyOn(Date, 'now').mockReturnValue(TOKEN_SVC_SENT_AT + minutes * 60_000);
      await send(PCT_80).expect(401);
      await send(BILLING).expect(401);
      expect(create).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
    });

    it('is confirmed and does nothing more within its time', async () => {
      await send(BILLING).expect(200, { received: true });
      await send(BILLING).expect(200, { received: true });
      expect(emit).toHaveBeenCalledTimes(1);
    });

    it('counts as new when Redis does not answer', async () => {
      set.mockRejectedValueOnce(new Error('Command timed out'));
      await send(BILLING).expect(200, { received: true });
      expect(emit).toHaveBeenCalledTimes(1);
    });

    const { 'x-tokensvc-signature-v2': _v2, ...onlyOldSignature } = BILLING.headers;
    it.each([
      ['another time', { ...BILLING.headers, 'x-tokensvc-timestamp': String(TOKEN_SVC_SENT_AT / 1000 + 1) }],
      ['another event id', { ...BILLING.headers, 'x-tokensvc-event-id': 'other' }],
      ['no event id', { ...BILLING.headers, 'x-tokensvc-event-id': '' }],
      ['an empty signature', { ...BILLING.headers, 'x-tokensvc-signature-v2': '' }],
      ['only the signature of the body, which is good for ever', onlyOldSignature],
    ])('is refused with %s', async (_what, headers) => {
      await send({ ...BILLING, headers }).expect(401);
      expect(emit).not.toHaveBeenCalled();
    });
  });
});
