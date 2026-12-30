import { createHmac } from 'node:crypto';
import { MeterCapWindowENUM, WebhookEventTypeENUM, type CreditAlertWebhookEventDTO, type MeterAlertWebhookEventDTO } from '@redbricksoftware/token-svc-sdk/types';

/**
 * Webhook requests as token-svc sends them. That the real service sends just these is
 * tested in test/token-svc-contract/webhooks.contract-spec.ts.
 */
export const TOKEN_SVC_ORG_ID = '11111111-1111-4111-8111-111111111111';
export const TOKEN_SVC_ALERT_SECRET = 'test-alert-secret';
export const TOKEN_SVC_BILLING_SECRET = 'test-billing-secret';
/** `X-TokenSvc-Timestamp` of all of them, in milliseconds. */
export const TOKEN_SVC_SENT_AT = 1797985306000;

export interface SentWebhook {
  path: string;
  headers: Record<string, string>;
  body: string;
}

export function signed(kind: 'alert' | 'billing', payload: object, eventId = `${kind}-event`): SentWebhook {
  const body = JSON.stringify(payload);
  const secret = kind === 'alert' ? TOKEN_SVC_ALERT_SECRET : TOKEN_SVC_BILLING_SECRET;
  const timestamp = String(TOKEN_SVC_SENT_AT / 1000);
  const hmac = (text: string) => `sha256=${createHmac('sha256', secret).update(text).digest('hex')}`;
  return {
    path: `/webhooks/token-svc/${TOKEN_SVC_ORG_ID}/${kind}`,
    headers: { 'content-type': 'application/json', 'x-tokensvc-signature': hmac(body), 'x-tokensvc-timestamp': timestamp, 'x-tokensvc-event-id': eventId, 'x-tokensvc-signature-v2': hmac(`v2.${timestamp}.${eventId}.${body}`) },
    body,
  };
}

const common = { occurredAt: '2026-12-23T00:21:46.000Z', orgId: TOKEN_SVC_ORG_ID };

export const creditAlert = (eventType: CreditAlertWebhookEventDTO['eventType'], thresholdKind: string, more: Partial<CreditAlertWebhookEventDTO> = {}): CreditAlertWebhookEventDTO => ({
  ...common,
  eventType,
  periodKey: '2026-12',
  thresholdKind,
  spentCredits: '800',
  allotmentCredits: '1000',
  window: 'PERIOD',
  ...more,
});

export const meterAlert = (eventType: MeterAlertWebhookEventDTO['eventType'], thresholdKind: string, more: Partial<MeterAlertWebhookEventDTO> = {}): MeterAlertWebhookEventDTO => ({
  ...common,
  eventType,
  capId: '22222222-2222-4222-8222-222222222222',
  meterSlug: 'flow-compute',
  window: MeterCapWindowENUM.DAY,
  windowKey: '2026-12-23',
  thresholdKind,
  dimensionKey: null,
  dimensionValue: null,
  usedMicro: '8000000',
  limitMicro: '10000000',
  usedDecimal: '8',
  limitDecimal: '10',
  ...more,
});

export const PCT_80 = signed('alert', creditAlert(WebhookEventTypeENUM.CREDIT_THRESHOLD_REACHED, 'PCT_80', { percent: 80 }));

export const BILLING = signed('billing', {
  orgId: TOKEN_SVC_ORG_ID,
  currency: 'USD',
  period: { start: '2026-11-01T00:00:00.000Z', end: '2026-12-01T00:00:00.000Z' },
  totalCents: '1234',
  eventCount: '42',
  breakdownByModel: [{ llm: 'anthropic', model: 'claude-opus-4-7', inputTokens: '1000', outputTokens: '500', cacheWriteTokens: '0', cacheReadTokens: '0', costCents: '1234' }],
  lineItemsUrl: `https://tokens.example.com/v1/admin/organizations/${TOKEN_SVC_ORG_ID}/exports/22222222-2222-4222-8222-222222222222.csv?sig=url-signature`,
});
