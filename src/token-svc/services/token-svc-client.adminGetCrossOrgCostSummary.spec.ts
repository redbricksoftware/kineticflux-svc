// svc/src/token-svc/services/token-svc-client.adminGetCrossOrgCostSummary.spec.ts
import type { ConfigService } from '@nestjs/config';
import { TokenSvcClientService } from './token-svc-client.service.js';

describe('TokenSvcClientService.adminGetCrossOrgCostSummary', () => {
  function build() {
    const cfg = {
      get: jest.fn((k: string) => (k === 'TOKEN_SVC_BASE_URL' ? 'http://localhost:3001' : k === 'TOKEN_SVC_ADMIN_KEY' ? 'k' : '10000')),
    };
    const svc = new TokenSvcClientService(cfg as unknown as ConfigService);
    const adminGet = jest.spyOn(svc, 'adminGet').mockResolvedValue({ rows: [], asOf: '2026-05-24T12:00:00.000Z' });
    return { svc, adminGet };
  }

  it('calls /v1/admin/cost/cross-org-summary with no params when asOf omitted', async () => {
    const { svc, adminGet } = build();
    await svc.adminGetCrossOrgCostSummary();
    expect(adminGet).toHaveBeenCalledWith('/v1/admin/cost/cross-org-summary', { asOf: undefined });
  });

  it('passes ISO asOf when supplied', async () => {
    const { svc, adminGet } = build();
    const at = new Date('2026-05-24T12:00:00.000Z');
    await svc.adminGetCrossOrgCostSummary(at);
    expect(adminGet).toHaveBeenCalledWith('/v1/admin/cost/cross-org-summary', { asOf: '2026-05-24T12:00:00.000Z' });
  });
});
