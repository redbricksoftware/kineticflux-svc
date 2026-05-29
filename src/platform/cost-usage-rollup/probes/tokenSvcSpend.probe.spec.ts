// svc/src/platform/cost-usage-rollup/probes/tokenSvcSpend.probe.spec.ts
import { TokenSvcSpendProbe } from './tokenSvcSpend.probe.js';

describe('TokenSvcSpendProbe', () => {
  it('delegates to TokenSvcClientService.adminGetCrossOrgCostSummary', async () => {
    const rows = [{ orgId: 'a', spend24hCents: '100', spend7dCents: '500', eventCount24h: '2', eventCount7d: '5', lastEventAt: 'X' }];
    const client = { adminGetCrossOrgCostSummary: jest.fn().mockResolvedValue({ rows, asOf: 'Y' }) } as any;
    const probe = new TokenSvcSpendProbe(client);
    expect(await probe.probe()).toEqual(rows);
    expect(client.adminGetCrossOrgCostSummary).toHaveBeenCalledTimes(1);
    expect(client.adminGetCrossOrgCostSummary).toHaveBeenCalledWith();
  });

  it('propagates rejection — no fallback', async () => {
    const err = new Error('upstream down');
    const client = { adminGetCrossOrgCostSummary: jest.fn().mockRejectedValue(err) } as any;
    await expect(new TokenSvcSpendProbe(client).probe()).rejects.toBe(err);
  });
});
