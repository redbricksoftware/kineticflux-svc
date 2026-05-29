import { OutboundDlqProbe } from './outboundDlq.probe.js';

describe('OutboundDlqProbe', () => {
  function makeRepo(rows: any[]) {
    return { query: jest.fn().mockResolvedValue(rows) } as any;
  }

  it('returns DLQ rows shaped for the DTO', async () => {
    const repo = makeRepo([
      {
        webhookDeliveryId: 'd1',
        organizationId: 'o1',
        organizationName: 'Acme',
        flowId: 'f1',
        flowName: 'My flow',
        flowRunId: 'r1',
        status: 500,
        result: 'ERROR',
        errorMessage: 'boom',
        receivedAt: new Date('2026-05-24T10:00:00Z'),
      },
    ]);
    const probe = new OutboundDlqProbe(repo);
    const result = await probe.probe();
    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({
      webhookDeliveryId: 'd1',
      organizationId: 'o1',
      organizationName: 'Acme',
      flowId: 'f1',
      flowName: 'My flow',
      flowRunId: 'r1',
      status: 500,
      result: 'ERROR',
      errorMessage: 'boom',
      receivedAt: '2026-05-24T10:00:00.000Z',
    });
  });

  it('passes nullable joins through unchanged', async () => {
    const repo = makeRepo([
      {
        webhookDeliveryId: 'd2',
        organizationId: 'o2',
        organizationName: null,
        flowId: null,
        flowName: null,
        flowRunId: null,
        status: 502,
        result: 'ERROR',
        errorMessage: null,
        receivedAt: new Date('2026-05-24T11:00:00Z'),
      },
    ]);
    const probe = new OutboundDlqProbe(repo);
    const result = await probe.probe();
    expect(result[0].organizationName).toBeNull();
    expect(result[0].flowName).toBeNull();
    expect(result[0].flowRunId).toBeNull();
  });

  it('sends the right SQL with 7d filter, ACCEPTED exclusion, ORDER + LIMIT 50', async () => {
    const repo = makeRepo([]);
    await new OutboundDlqProbe(repo).probe();
    const sql = (repo.query as jest.Mock).mock.calls[0][0] as string;
    expect(sql).toMatch(/d\.direction\s*=\s*'outbound'/);
    expect(sql).toMatch(/d\.result\s*<>\s*'ACCEPTED'/);
    expect(sql).toMatch(/interval\s*'7 days'/);
    expect(sql).toMatch(/ORDER BY d\."receivedAt" DESC/);
    expect(sql).toMatch(/LIMIT 50/);
  });
});
