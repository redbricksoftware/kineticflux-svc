import { WebhookDeliveryResultENUM, type WebhookDelivery } from '@kineticflux/shared-dto';
import type { Repository } from 'typeorm';
import { VendorBreakdownProbe } from './vendorBreakdown.probe.js';

describe('VendorBreakdownProbe', () => {
  function makeRepo(rows: Array<{ userAgent: string | null; result: string; n: string }>): Repository<WebhookDelivery> {
    return { query: jest.fn().mockResolvedValue(rows) } as unknown as Repository<WebhookDelivery>;
  }

  it('folds UA into vendor buckets with topRejectReason and Unknown last', async () => {
    const probe = new VendorBreakdownProbe(
      makeRepo([
        { userAgent: 'Stripe/1.0', result: 'ACCEPTED', n: '6' },
        { userAgent: 'Stripe/1.0', result: 'SIGNATURE_INVALID', n: '2' },
        // SVC-BUG-231: real Slack Events API UA — the old fixture used a
        // fabricated 'Slack-Webhook/1.0' that matched only the (also fabricated)
        // 'slack-' map prefix.
        { userAgent: 'Slackbot 1.0 (+https://api.slack.com/robots)', result: 'NOT_FOUND', n: '1' },
        { userAgent: 'curl/7.84', result: 'BAD_REQUEST', n: '1' },
        { userAgent: null, result: 'NOT_FOUND', n: '1' },
      ]),
    );
    const result = await probe.probe();

    expect(result).toHaveLength(3);
    expect(result[0]).toEqual({
      vendor: 'Stripe',
      total: 8,
      accepted: 6,
      rejected: 2,
      topRejectReason: WebhookDeliveryResultENUM.SIGNATURE_INVALID,
    });
    expect(result[1].vendor).toBe('Slack');
    expect(result[1].total).toBe(1);
    expect(result[1].topRejectReason).toBe(WebhookDeliveryResultENUM.NOT_FOUND);
    expect(result[2].vendor).toBe('Unknown');
    expect(result[2].total).toBe(2);
  });

  it('breaks topRejectReason ties by enum-string ascending order', async () => {
    const probe = new VendorBreakdownProbe(
      makeRepo([
        { userAgent: 'Stripe/1.0', result: 'SIGNATURE_INVALID', n: '1' },
        { userAgent: 'Stripe/1.0', result: 'NOT_FOUND', n: '1' },
      ]),
    );
    const result = await probe.probe();
    // NOT_FOUND < SIGNATURE_INVALID alphabetically
    expect(result[0].topRejectReason).toBe(WebhookDeliveryResultENUM.NOT_FOUND);
  });

  it('returns null topRejectReason when no rejects', async () => {
    const probe = new VendorBreakdownProbe(makeRepo([{ userAgent: 'Stripe/1.0', result: 'ACCEPTED', n: '3' }]));
    const result = await probe.probe();
    expect(result[0].topRejectReason).toBeNull();
  });

  // CHALLENGE-AUDIT-TRAIL: a CHALLENGE row is a successfully-answered vendor
  // handshake, not a run-path delivery — it must not surface as a vendor's
  // topRejectReason, and must not inflate `total` or `rejected`. This
  // exercises the JS-side defense-in-depth guard, since the mocked repo
  // bypasses the SQL `result != 'CHALLENGE'` exclusion.
  it('excludes CHALLENGE and EVENT_NOT_SELECTED rows entirely — never counted, never the topRejectReason', async () => {
    const probe = new VendorBreakdownProbe(
      makeRepo([
        { userAgent: 'Stripe/1.0', result: 'ACCEPTED', n: '3' },
        { userAgent: 'Stripe/1.0', result: 'SIGNATURE_INVALID', n: '1' },
        // Deliberately the LARGEST count, so if the guard were missing this
        // would win topRejectReason and inflate total/rejected — proving the
        // assertions below are not vacuous.
        { userAgent: 'Stripe/1.0', result: 'CHALLENGE', n: '50' },
        { userAgent: 'Stripe/1.0', result: 'EVENT_NOT_SELECTED', n: '50' },
      ]),
    );
    const result = await probe.probe();

    expect(result[0]).toEqual({
      vendor: 'Stripe',
      total: 4,
      accepted: 3,
      rejected: 1,
      topRejectReason: WebhookDeliveryResultENUM.SIGNATURE_INVALID,
    });
  });
});
