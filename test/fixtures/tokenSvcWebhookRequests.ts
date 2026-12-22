/**
 * Webhook requests as token-svc sends them, recorded with a local HTTP server from its
 * own CreditAlertDeliveryService and BillingDeliveryService at commit 98434c9. Record
 * them again when token-svc changes its payload or its signature; do not edit them.
 */
export const TOKEN_SVC_ORG_ID = '11111111-1111-4111-8111-111111111111';
export const TOKEN_SVC_ALERT_SECRET = 'test-alert-secret';
export const TOKEN_SVC_BILLING_SECRET = 'test-billing-secret';

export const TOKEN_SVC_REQUESTS = {
  PCT_80: {
    path: '/webhooks/token-svc/11111111-1111-4111-8111-111111111111/alert',
    headers: { 'content-type': 'application/json', 'x-kf-signature': 'sha256=3629c97c1101b595be12989516f80bd68c752d4b3a7c193ecd1e38a15301d98c' },
    body: '{"orgId":"11111111-1111-4111-8111-111111111111","periodKey":"2026-12","thresholdKind":"PCT_80","spentCredits":"800","allotmentCredits":"1000","percent":80}',
  },
  CUTOFF: {
    path: '/webhooks/token-svc/11111111-1111-4111-8111-111111111111/alert',
    headers: { 'content-type': 'application/json', 'x-kf-signature': 'sha256=1334ad7ba7932031279cdca682fd4a2bc912daa1e1eca28785a3c1cff564ce06' },
    body: '{"orgId":"11111111-1111-4111-8111-111111111111","periodKey":"2026-12","thresholdKind":"CUTOFF","spentCredits":"1000","allotmentCredits":"1000"}',
  },
  OVERAGE_STARTED: {
    path: '/webhooks/token-svc/11111111-1111-4111-8111-111111111111/alert',
    headers: { 'content-type': 'application/json', 'x-kf-signature': 'sha256=8d3523641132705a2fbfa9cb2b15edb18c267e658b2c0008ca51dd686fe2a58e' },
    body: '{"orgId":"11111111-1111-4111-8111-111111111111","periodKey":"2026-12","thresholdKind":"OVERAGE_STARTED","spentCredits":"1000","allotmentCredits":"1000"}',
  },
  OVERAGE_CAP: {
    path: '/webhooks/token-svc/11111111-1111-4111-8111-111111111111/alert',
    headers: { 'content-type': 'application/json', 'x-kf-signature': 'sha256=e94f2a000663d85a1f8c5c109f89f17dd419db58c0f8d3d0fa046e3c5b726935' },
    body: '{"orgId":"11111111-1111-4111-8111-111111111111","periodKey":"2026-12","thresholdKind":"OVERAGE_CAP","spentCredits":"1500","allotmentCredits":"1000"}',
  },
  billing: {
    path: '/webhooks/token-svc/11111111-1111-4111-8111-111111111111/billing',
    headers: { 'content-type': 'application/json', 'x-kf-signature': 'sha256=bae0025fe1910195c821778fef4cb7bca8c11630278d99aacd1221287f104cc7' },
    body: '{"orgId":"11111111-1111-4111-8111-111111111111","currency":"USD","period":{"start":"2026-11-01T00:00:00.000Z","end":"2026-12-01T00:00:00.000Z"},"totalCents":"1234","eventCount":"42","breakdownByModel":[{"llm":"anthropic","model":"claude-opus-4-7","inputTokens":"1000","outputTokens":"500","cacheWriteTokens":"0","cacheReadTokens":"0","costCents":"1234"}],"lineItemsUrl":"https://tokens.example.com/v1/admin/organizations/11111111-1111-4111-8111-111111111111/exports/22222222-2222-4222-8222-222222222222.csv?sig=url-signature"}',
  },
};
