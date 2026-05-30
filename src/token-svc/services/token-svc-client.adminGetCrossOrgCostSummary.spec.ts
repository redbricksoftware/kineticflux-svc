// svc/src/token-svc/services/token-svc-client.adminGetCrossOrgCostSummary.spec.ts
import { TokenSvcClientService } from './token-svc-client.service.js';

describe('TokenSvcClientService.adminGetCrossOrgCostSummary', () => {
  function build() {
    const cfg = { get: jest.fn((k: string) => (k === 'TOKEN_SVC_BASE_URL' ? 'http://localhost:3001' : k === 'TOKEN_SVC_ADMIN_KEY' ? 'k' : '10000')) } as any;
    const svc = new TokenSvcClientService(cfg);
    (svc as any).adminGet = jest.fn().mockResolvedValue({ rows: [], asOf: '2026-05-24T12:00:00.000Z' });
    return svc;
  }

  it('calls /v1/admin/cost/cross-org-summary with no params when asOf omitted', async () => {
    const svc = build();
    await svc.adminGetCrossOrgCostSummary();
    expect((svc as any).adminGet).toHaveBeenCalledWith('/v1/admin/cost/cross-org-summary', { asOf: undefined });
  });

  it('passes ISO asOf when supplied', async () => {
    const svc = build();
    const at = new Date('2026-05-24T12:00:00.000Z');
    await svc.adminGetCrossOrgCostSummary(at);
    expect((svc as any).adminGet).toHaveBeenCalledWith('/v1/admin/cost/cross-org-summary', { asOf: '2026-05-24T12:00:00.000Z' });
  });
});
