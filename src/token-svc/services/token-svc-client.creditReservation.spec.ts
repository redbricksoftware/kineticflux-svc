import { ConfigService } from '@nestjs/config';
import { BadGatewayException } from '@nestjs/common';
import type { AxiosInstance, AxiosResponse } from 'axios';
import nock from 'nock';
import { TokenSvcClientService, type ReserveCreditResponse } from './token-svc-client.service.js';

/**
 * WS-D/R4 — wire-contract tests for the credit reservation lifecycle client
 * methods. These pin the EXACT paths + body shapes token-svc `c6ff162` serves:
 *   POST /v1/admin/organizations/:orgId/credit/reserve  body { amountCreditsMicro, idempotencyKey? }
 *   POST /v1/admin/organizations/:orgId/credit/extend   body { reservationId }
 *   POST /v1/admin/organizations/:orgId/credit/consume  body { reservationId }
 *   POST /v1/admin/organizations/:orgId/credit/release  body { reservationId }
 *
 * Two contract details are load-bearing and asserted here rather than trusted:
 *  - refusals are in-band 200s with `canProceed:false` (never 4xx), exactly like
 *    the budget reserve path;
 *  - `consume`/`extend` distinguish `'expired'` from `'noop'`. `'expired'` means
 *    the reaper handed the capacity back and it may already be re-reserved, so
 *    the caller must re-gate rather than treat it as a benign duplicate.
 */
describe('TokenSvcClientService credit reservation lifecycle', () => {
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

  const RESERVE_RESPONSE: ReserveCreditResponse = {
    configured: true,
    canProceed: true,
    reservationId: '11111111-1111-4111-8111-111111111111',
    blockedBy: null,
    billingMode: 'PREPAID',
    allotmentCredits: '1000',
    grantedCredits: '1000',
    spentCredits: '10',
    heldCredits: '60',
    remainingCredits: '930',
    overageCapCredits: null,
    effectiveLimitCredits: '1000',
  };

  describe('reserveCredits', () => {
    it('POSTs { amountCreditsMicro } to /credit/reserve with X-Admin-Key and omits idempotencyKey when absent', async () => {
      const scope = nock(baseUrl)
        .post('/v1/admin/organizations/org-1/credit/reserve', (body: Record<string, unknown>) => body.amountCreditsMicro === '60000000' && !('idempotencyKey' in body))
        .matchHeader('x-admin-key', adminKey)
        .reply(200, RESERVE_RESPONSE);

      const res = await svc.reserveCredits('org-1', '60000000');
      expect(res.reservationId).toBe('11111111-1111-4111-8111-111111111111');
      expect(res.canProceed).toBe(true);
      expect(scope.isDone()).toBe(true);
    });

    it('forwards idempotencyKey in the body when supplied', async () => {
      const scope = nock(baseUrl)
        .post('/v1/admin/organizations/org-1/credit/reserve', (body: Record<string, unknown>) => body.idempotencyKey === 'diag-42')
        .reply(200, RESERVE_RESPONSE);

      await svc.reserveCredits('org-1', '60000000', 'diag-42');
      expect(scope.isDone()).toBe(true);
    });

    it('an over-allotment refusal is a 200 with canProceed:false + reservationId:null (NOT a 4xx)', async () => {
      nock(baseUrl)
        .post('/v1/admin/organizations/org-1/credit/reserve')
        .reply(200, { ...RESERVE_RESPONSE, canProceed: false, reservationId: null, blockedBy: 'CREDITS', remainingCredits: '0' });

      const res = await svc.reserveCredits('org-1', '60000000');
      expect(res.canProceed).toBe(false);
      expect(res.reservationId).toBeNull();
      expect(res.blockedBy).toBe('CREDITS');
    });

    it.each(['IDEMPOTENCY_REPLAYED', 'IDEMPOTENCY_MISMATCH', 'STALE_PERIOD'])('surfaces the %s blocker verbatim (credit-reserve-only values absent from TokenBudgetBlockerENUM)', async (blocker) => {
      nock(baseUrl)
        .post('/v1/admin/organizations/org-1/credit/reserve')
        .reply(200, { ...RESERVE_RESPONSE, canProceed: false, reservationId: null, blockedBy: blocker });

      const res = await svc.reserveCredits('org-1', '60000000', 'dup-key');
      expect(res.blockedBy).toBe(blocker);
    });

    it('rethrows a token-svc 5xx as BadGatewayException', async () => {
      nock(baseUrl).post('/v1/admin/organizations/org-1/credit/reserve').reply(503, { message: 'down' });
      await expect(svc.reserveCredits('org-1', '60000000')).rejects.toBeInstanceOf(BadGatewayException);
    });
  });

  describe('extendCredits', () => {
    it('POSTs { reservationId } to /credit/extend and returns the slid expiry', async () => {
      const scope = nock(baseUrl)
        .post('/v1/admin/organizations/org-1/credit/extend', (body: Record<string, unknown>) => body.reservationId === 'res-1')
        .matchHeader('x-admin-key', adminKey)
        .reply(200, { extended: true, status: 'extended', expiresAt: '2026-07-26T12:15:00.000Z' });

      const res = await svc.extendCredits('org-1', 'res-1');
      expect(res.status).toBe('extended');
      expect(res.expiresAt).toBe('2026-07-26T12:15:00.000Z');
      expect(scope.isDone()).toBe(true);
    });

    it('reports status:expired for a hold the reaper already reclaimed (not revivable)', async () => {
      nock(baseUrl).post('/v1/admin/organizations/org-1/credit/extend').reply(200, { extended: false, status: 'expired', expiresAt: null });
      const res = await svc.extendCredits('org-1', 'res-1');
      expect(res.status).toBe('expired');
      expect(res.extended).toBe(false);
    });

    it('reports status:noop for an unknown / released / consumed hold', async () => {
      nock(baseUrl).post('/v1/admin/organizations/org-1/credit/extend').reply(200, { extended: false, status: 'noop', expiresAt: null });
      expect((await svc.extendCredits('org-1', 'res-1')).status).toBe('noop');
    });
  });

  describe('consumeCredits', () => {
    it('POSTs { reservationId } to /credit/consume', async () => {
      const scope = nock(baseUrl)
        .post('/v1/admin/organizations/org-1/credit/consume', (body: Record<string, unknown>) => body.reservationId === 'res-1')
        .matchHeader('x-admin-key', adminKey)
        .reply(200, { consumed: true, status: 'consumed' });

      expect((await svc.consumeCredits('org-1', 'res-1')).status).toBe('consumed');
      expect(scope.isDone()).toBe(true);
    });

    it('distinguishes expired from noop', async () => {
      nock(baseUrl).post('/v1/admin/organizations/org-1/credit/consume').reply(200, { consumed: false, status: 'expired' });
      expect((await svc.consumeCredits('org-1', 'res-1')).status).toBe('expired');

      nock(baseUrl).post('/v1/admin/organizations/org-1/credit/consume').reply(200, { consumed: false, status: 'noop' });
      expect((await svc.consumeCredits('org-1', 'res-2')).status).toBe('noop');
    });
  });

  describe('releaseCredits', () => {
    it('POSTs { reservationId } to /credit/release', async () => {
      const scope = nock(baseUrl)
        .post('/v1/admin/organizations/org-1/credit/release', (body: Record<string, unknown>) => body.reservationId === 'res-1')
        .matchHeader('x-admin-key', adminKey)
        .reply(200, { released: true, status: 'released' });

      expect((await svc.releaseCredits('org-1', 'res-1')).status).toBe('released');
      expect(scope.isDone()).toBe(true);
    });

    it('forwards the AbortSignal into the axios request config (F1 — svc-09-F3 parity, so BudgetGate.releaseCredits can 2s-race and actually cancel a hung call)', async () => {
      const ac = new AbortController();
      const client = (svc as unknown as { client: AxiosInstance }).client;
      const requestSpy = jest.spyOn(client, 'request').mockResolvedValue({ status: 200, data: { released: true, status: 'released' } } as unknown as AxiosResponse);

      await svc.releaseCredits('org-1', 'res-1', ac.signal);

      // The exact object identity — not just "a signal" — proves the caller's
      // controller reaches undici, so aborting it cancels the in-flight request.
      expect(requestSpy).toHaveBeenCalledWith(expect.objectContaining({ signal: ac.signal }));
    });
  });
});
