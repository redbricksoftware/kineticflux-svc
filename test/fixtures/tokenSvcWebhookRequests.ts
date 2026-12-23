/**
 * Webhook requests as token-svc sends them, recorded with a local HTTP server from its
 * own CreditAlertDeliveryService and BillingDeliveryService with both signatures
 * (svc-931-01). Record them again when token-svc changes its payload or its signatures;
 * do not edit them. A token-svc before that change sends the same requests without
 * `x-kf-timestamp`, `x-kf-event-id` and `x-kf-signature-v2`.
 */
export const TOKEN_SVC_ORG_ID = '11111111-1111-4111-8111-111111111111';
export const TOKEN_SVC_ALERT_SECRET = 'test-alert-secret';
export const TOKEN_SVC_BILLING_SECRET = 'test-billing-secret';

/** `x-kf-timestamp` of all of them, in milliseconds. */
export const TOKEN_SVC_SENT_AT = 1797985306000;

export const TOKEN_SVC_REQUESTS = {
  PCT_80: {
    path: '/webhooks/token-svc/11111111-1111-4111-8111-111111111111/alert',
    headers: {
      'content-type': 'application/json',
      'x-kf-signature': 'sha256=3629c97c1101b595be12989516f80bd68c752d4b3a7c193ecd1e38a15301d98c',
      'x-kf-timestamp': '1797985306',
      'x-kf-event-id': '504d09ff-0397-5f9b-9810-c628c674a901',
      'x-kf-signature-v2': 'sha256=1fc559f5f6d23a03a6971bf17cf504fa893d64e82526cdd72cf93e4715bdad02',
    },
    body: '{"orgId":"11111111-1111-4111-8111-111111111111","periodKey":"2026-12","thresholdKind":"PCT_80","spentCredits":"800","allotmentCredits":"1000","percent":80}',
  },
  CUTOFF: {
    path: '/webhooks/token-svc/11111111-1111-4111-8111-111111111111/alert',
    headers: {
      'content-type': 'application/json',
      'x-kf-signature': 'sha256=1334ad7ba7932031279cdca682fd4a2bc912daa1e1eca28785a3c1cff564ce06',
      'x-kf-timestamp': '1797985306',
      'x-kf-event-id': '51f95934-8d2b-52b1-a043-7f2670dc1beb',
      'x-kf-signature-v2': 'sha256=c004dea6a59e9300e77880eadd99863f78d562b43ac7504e49f4f1ae64923d3f',
    },
    body: '{"orgId":"11111111-1111-4111-8111-111111111111","periodKey":"2026-12","thresholdKind":"CUTOFF","spentCredits":"1000","allotmentCredits":"1000"}',
  },
  OVERAGE_STARTED: {
    path: '/webhooks/token-svc/11111111-1111-4111-8111-111111111111/alert',
    headers: {
      'content-type': 'application/json',
      'x-kf-signature': 'sha256=8d3523641132705a2fbfa9cb2b15edb18c267e658b2c0008ca51dd686fe2a58e',
      'x-kf-timestamp': '1797985306',
      'x-kf-event-id': '4a66bf82-105c-5c97-ada3-06b5bcad9baa',
      'x-kf-signature-v2': 'sha256=13fb08f8fad9a0548a9ec9099e21c0e63c251374cf7fab427a86a99c07703831',
    },
    body: '{"orgId":"11111111-1111-4111-8111-111111111111","periodKey":"2026-12","thresholdKind":"OVERAGE_STARTED","spentCredits":"1000","allotmentCredits":"1000"}',
  },
  OVERAGE_CAP: {
    path: '/webhooks/token-svc/11111111-1111-4111-8111-111111111111/alert',
    headers: {
      'content-type': 'application/json',
      'x-kf-signature': 'sha256=e94f2a000663d85a1f8c5c109f89f17dd419db58c0f8d3d0fa046e3c5b726935',
      'x-kf-timestamp': '1797985306',
      'x-kf-event-id': '95111c42-3f90-5905-a838-8661fc137cdb',
      'x-kf-signature-v2': 'sha256=c139b0f3063c1cee21dc13b9807455c7203cc067cf26f5fe27cbbd898cd72ed6',
    },
    body: '{"orgId":"11111111-1111-4111-8111-111111111111","periodKey":"2026-12","thresholdKind":"OVERAGE_CAP","spentCredits":"1500","allotmentCredits":"1000"}',
  },
  billing: {
    path: '/webhooks/token-svc/11111111-1111-4111-8111-111111111111/billing',
    headers: {
      'content-type': 'application/json',
      'x-kf-signature': 'sha256=bae0025fe1910195c821778fef4cb7bca8c11630278d99aacd1221287f104cc7',
      'x-kf-timestamp': '1797985306',
      'x-kf-event-id': 'c963db86-f64b-536b-b605-7179d17df3f5',
      'x-kf-signature-v2': 'sha256=06f06f52ffac110cc77b9f4851085937acec8f5d0e44143f5cb60ed673d96c4c',
    },
    body: '{"orgId":"11111111-1111-4111-8111-111111111111","currency":"USD","period":{"start":"2026-11-01T00:00:00.000Z","end":"2026-12-01T00:00:00.000Z"},"totalCents":"1234","eventCount":"42","breakdownByModel":[{"llm":"anthropic","model":"claude-opus-4-7","inputTokens":"1000","outputTokens":"500","cacheWriteTokens":"0","cacheReadTokens":"0","costCents":"1234"}],"lineItemsUrl":"https://tokens.example.com/v1/admin/organizations/11111111-1111-4111-8111-111111111111/exports/22222222-2222-4222-8222-222222222222.csv?sig=url-signature"}',
  },
};
