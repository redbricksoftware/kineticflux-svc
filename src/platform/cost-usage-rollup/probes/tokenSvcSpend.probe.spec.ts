// svc/src/platform/cost-usage-rollup/probes/tokenSvcSpend.probe.spec.ts
import type { TokenSvcClientService } from '../../../token-svc/services/token-svc-client.service.js';
import { TokenSvcSpendProbe } from './tokenSvcSpend.probe.js';

interface ClientMock {
  adminGetCrossOrgCostSummary: jest.Mock;
}

describe('TokenSvcSpendProbe', () => {
  it('delegates to TokenSvcClientService.adminGetCrossOrgCostSummary', async () => {
    const items = [{ orgId: 'a', spend24hCents: '100', spend7dCents: '500', eventCount24h: '2', eventCount7d: '5', lastEventAt: 'X' }];
    const client: ClientMock = { adminGetCrossOrgCostSummary: jest.fn().mockResolvedValue({ items, nextCursor: null, asOf: 'Y' }) };
    const probe = new TokenSvcSpendProbe(client as unknown as TokenSvcClientService);
    expect(await probe.probe()).toEqual(items);
    expect(client.adminGetCrossOrgCostSummary).toHaveBeenCalledTimes(1);
    expect(client.adminGetCrossOrgCostSummary).toHaveBeenCalledWith();
  });

  it('propagates rejection — no fallback', async () => {
    const err = new Error('upstream down');
    const client: ClientMock = { adminGetCrossOrgCostSummary: jest.fn().mockRejectedValue(err) };
    await expect(new TokenSvcSpendProbe(client as unknown as TokenSvcClientService).probe()).rejects.toBe(err);
  });
});
