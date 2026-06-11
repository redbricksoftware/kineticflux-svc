// svc/src/platform/cost-usage-rollup/probes/tokenSvcSpend.probe.spec.ts
import type { TokenSvcClientService } from '../../../token-svc/services/token-svc-client.service.js';
import { TokenSvcSpendProbe } from './tokenSvcSpend.probe.js';

interface ClientMock {
  adminGetCrossOrgCostSummary: jest.Mock;
}

function makeRow(orgId: string) {
  return { orgId, spend24hCents: '100', spend7dCents: '500', eventCount24h: '2', eventCount7d: '5', lastEventAt: 'X' };
}

describe('TokenSvcSpendProbe', () => {
  it('returns items from a single page when nextCursor is null', async () => {
    const items = [makeRow('a'), makeRow('b')];
    const client: ClientMock = { adminGetCrossOrgCostSummary: jest.fn().mockResolvedValue({ items, nextCursor: null, asOf: 'Y' }) };
    const probe = new TokenSvcSpendProbe(client as unknown as TokenSvcClientService);
    expect(await probe.probe()).toEqual(items);
    expect(client.adminGetCrossOrgCostSummary).toHaveBeenCalledTimes(1);
    expect(client.adminGetCrossOrgCostSummary).toHaveBeenCalledWith(undefined, undefined);
  });

  it('follows nextCursor until exhausted — returns all pages concatenated (svc-24-F2)', async () => {
    // Three pages; the probe must follow the cursor chain and return all rows.
    const page1 = [makeRow('a'), makeRow('b')];
    const page2 = [makeRow('c'), makeRow('d')];
    const page3 = [makeRow('e')];
    const client: ClientMock = {
      adminGetCrossOrgCostSummary: jest
        .fn()
        .mockResolvedValueOnce({ items: page1, nextCursor: 'cursor-2', asOf: 'T' })
        .mockResolvedValueOnce({ items: page2, nextCursor: 'cursor-3', asOf: 'T' })
        .mockResolvedValueOnce({ items: page3, nextCursor: null, asOf: 'T' }),
    };
    const probe = new TokenSvcSpendProbe(client as unknown as TokenSvcClientService);
    const result = await probe.probe();

    expect(result).toEqual([...page1, ...page2, ...page3]);
    expect(client.adminGetCrossOrgCostSummary).toHaveBeenCalledTimes(3);
    // Each call passes the cursor from the previous response.
    expect(client.adminGetCrossOrgCostSummary).toHaveBeenNthCalledWith(1, undefined, undefined);
    expect(client.adminGetCrossOrgCostSummary).toHaveBeenNthCalledWith(2, undefined, 'cursor-2');
    expect(client.adminGetCrossOrgCostSummary).toHaveBeenNthCalledWith(3, undefined, 'cursor-3');
  });

  it('propagates rejection on the first page — no fallback', async () => {
    const err = new Error('upstream down');
    const client: ClientMock = { adminGetCrossOrgCostSummary: jest.fn().mockRejectedValue(err) };
    await expect(new TokenSvcSpendProbe(client as unknown as TokenSvcClientService).probe()).rejects.toBe(err);
  });

  it('propagates rejection mid-pagination', async () => {
    const err = new Error('page 2 failed');
    const client: ClientMock = {
      adminGetCrossOrgCostSummary: jest
        .fn()
        .mockResolvedValueOnce({ items: [makeRow('a')], nextCursor: 'c2', asOf: 'T' })
        .mockRejectedValueOnce(err),
    };
    await expect(new TokenSvcSpendProbe(client as unknown as TokenSvcClientService).probe()).rejects.toBe(err);
  });
});
