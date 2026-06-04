import { ConfigService } from '@nestjs/config';
import { BadGatewayException } from '@nestjs/common';
import nock from 'nock';
import { TokenSvcClientService, type ReserveBudgetResponse } from './token-svc-client.service.js';

/**
 * ASMISC-2 — wire-contract tests for the atomic budget reserve/release client
 * methods. These pin the EXACT paths + body shapes the parallel token-svc PR
 * must implement:
 *   POST /v1/admin/organizations/:orgId/budget/reserve  body { estimatedCostCents }
 *   POST /v1/admin/organizations/:orgId/budget/release  body { reservationId }
 */
describe('TokenSvcClientService budget reserve/release', () => {
  const baseUrl = 'http://token-svc.test';
  const adminKey = 'admin-test-key';
  let svc: TokenSvcClientService;

  beforeAll(() => nock.disableNetConnect());
  afterAll(() => {
    nock.enableNetConnect();
    nock.cleanAll();
  });
  beforeEach(() => {
    const config = {
      get: (k: string) => {
        if (k === 'TOKEN_SVC_BASE_URL') return baseUrl;
        if (k === 'TOKEN_SVC_ADMIN_KEY') return adminKey;
        if (k === 'TOKEN_SVC_TIMEOUT_MS') return '10000';
        return undefined;
      },
    } as unknown as ConfigService;
    svc = new TokenSvcClientService(config);
  });
  afterEach(() => nock.cleanAll());

  const RESERVE_RESPONSE: ReserveBudgetResponse = {
    configured: true,
    canProceed: true,
    reservationId: 'res-abc',
    blockedBy: null,
    warningTriggered: false,
    currency: 'USD',
    remaining: { day: '500', week: '3000', month: '10000', year: '50000' },
  };

  it('reserveBudget POSTs to /v1/admin/organizations/:orgId/budget/reserve with X-Admin-Key and { estimatedCostCents }', async () => {
    const scope = nock(baseUrl)
      .post('/v1/admin/organizations/org-1/budget/reserve', (body: Record<string, unknown>) => body.estimatedCostCents === '250')
      .matchHeader('x-admin-key', adminKey)
      .reply(200, RESERVE_RESPONSE);

    const res = await svc.reserveBudget('org-1', '250');
    expect(res.reservationId).toBe('res-abc');
    expect(res.canProceed).toBe(true);
    expect(scope.isDone()).toBe(true);
  });

  it('over-cap is a 200 with canProceed:false (NOT a 4xx) — BudgetGate maps it to the exception', async () => {
    // Contract: token-svc signals over-cap in-band via the 200 body so the svc
    // BudgetGate can render the block toast. A 4xx is reserved for malformed
    // requests / auth failures, not the normal "cap reached" path.
    nock(baseUrl)
      .post('/v1/admin/organizations/org-1/budget/reserve')
      .reply(200, { ...RESERVE_RESPONSE, canProceed: false, reservationId: null, blockedBy: 'DAY', remaining: { day: '0', week: '3000', month: '10000', year: '50000' } });

    const res = await svc.reserveBudget('org-1', '250');
    expect(res.canProceed).toBe(false);
    expect(res.reservationId).toBeNull();
    expect(res.blockedBy).toBe('DAY');
  });

  it('reserveBudget rethrows a token-svc 5xx as BadGatewayException', async () => {
    nock(baseUrl).post('/v1/admin/organizations/org-1/budget/reserve').reply(503, { message: 'down' });
    await expect(svc.reserveBudget('org-1', '250')).rejects.toBeInstanceOf(BadGatewayException);
  });

  it('releaseBudget POSTs to /v1/admin/organizations/:orgId/budget/release with { reservationId }', async () => {
    const scope = nock(baseUrl)
      .post('/v1/admin/organizations/org-1/budget/release', (body: Record<string, unknown>) => body.reservationId === 'res-abc')
      .matchHeader('x-admin-key', adminKey)
      .reply(200, {});

    await svc.releaseBudget('org-1', 'res-abc');
    expect(scope.isDone()).toBe(true);
  });
});
