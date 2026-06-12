import { Test, TestingModule } from '@nestjs/testing';
import { TokenBudgetBlockerENUM } from '@kineticflux/shared-dto/enums/tokenBudgetBlocker.enum';
import { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';
import { BudgetGate } from './budgetGate.service.js';
import { BudgetExceededException } from '../exceptions/budgetExceeded.exception.js';

const REMAINING = { day: '500', week: '3000', month: '10000', year: '50000' };
const CURRENCY = 'USD';

function makeVerdict(overrides: Record<string, unknown> = {}) {
  return {
    canProceed: true,
    warningTriggered: false,
    blockedBy: null,
    currency: CURRENCY,
    estimatedCostCents: '0',
    remaining: REMAINING,
    configured: true,
    ...overrides,
  };
}

describe('BudgetGate', () => {
  let gate: BudgetGate;
  let tokenSvc: { adminPost: jest.Mock; adminGet: jest.Mock; reserveBudget: jest.Mock; releaseBudget: jest.Mock };

  beforeEach(async () => {
    tokenSvc = {
      adminPost: jest.fn(),
      adminGet: jest.fn(),
      reserveBudget: jest.fn(),
      releaseBudget: jest.fn(),
    };

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [BudgetGate, { provide: TokenSvcClientService, useValue: tokenSvc }],
    }).compile();

    gate = moduleRef.get(BudgetGate);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('case 1: configured=false → resolves silently, adminGet NOT called', async () => {
    tokenSvc.adminPost.mockResolvedValueOnce(makeVerdict({ configured: false }));

    await expect(gate.assertCanProceed('org-1')).resolves.toBeUndefined();
    expect(tokenSvc.adminGet).not.toHaveBeenCalled();
  });

  it('case 2: canProceed=true → resolves silently, adminGet NOT called', async () => {
    tokenSvc.adminPost.mockResolvedValueOnce(makeVerdict({ configured: true, canProceed: true }));

    await expect(gate.assertCanProceed('org-1')).resolves.toBeUndefined();
    expect(tokenSvc.adminGet).not.toHaveBeenCalled();
  });

  it('case 3: canProceed=false → throws BudgetExceededException with cap populated from adminGet response', async () => {
    tokenSvc.adminPost.mockResolvedValueOnce(
      makeVerdict({
        configured: true,
        canProceed: false,
        blockedBy: TokenBudgetBlockerENUM.DAY,
      }),
    );
    tokenSvc.adminGet.mockResolvedValueOnce({
      orgId: 'org-1',
      yearlyCutoffCents: '120000',
      monthlyCutoffCents: '10000',
      weeklyCutoffCents: null,
      dailyCutoffCents: '500',
      yearlyWarningCents: '100000',
      monthlyWarningCents: null,
      weeklyWarningCents: null,
      dailyWarningCents: '400',
      currency: CURRENCY,
    });

    let thrown: unknown;
    try {
      await gate.assertCanProceed('org-1');
    } catch (e) {
      thrown = e;
    }

    expect(thrown).toBeInstanceOf(BudgetExceededException);
    const body = (thrown as BudgetExceededException).getResponse() as Record<string, unknown>;
    expect(body.code).toBe('BUDGET_EXCEEDED');
    expect(body.blockedBy).toBe(TokenBudgetBlockerENUM.DAY);
    expect(body.cap).toMatchObject({ day: '500', year: '120000' });
    expect(body.message).toBe('Daily budget cap reached');
    expect(tokenSvc.adminPost).toHaveBeenCalledTimes(1);
    expect(tokenSvc.adminGet).toHaveBeenCalledTimes(1);
  });

  it('case 4: token-svc adminPost throws → fail-open (resolves silently)', async () => {
    tokenSvc.adminPost.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));

    await expect(gate.assertCanProceed('org-1')).resolves.toBeUndefined();
    expect(tokenSvc.adminGet).not.toHaveBeenCalled();
  });

  it('case 5: token-svc adminPost takes >2s → fail-open with timeout', async () => {
    jest.useFakeTimers();
    tokenSvc.adminPost.mockImplementationOnce(() => new Promise((resolve) => setTimeout(() => resolve(makeVerdict()), 5_000)));

    const promise = gate.assertCanProceed('org-1');
    jest.advanceTimersByTime(2_100);

    await expect(promise).resolves.toBeUndefined();
    jest.useRealTimers();
  });

  describe('verdict()', () => {
    it('returns the live verdict on success', async () => {
      tokenSvc.adminPost.mockResolvedValueOnce({ configured: true, canProceed: true, warningTriggered: false, blockedBy: null, currency: 'USD', estimatedCostCents: '0', remaining: {} });
      const v = await gate.verdict('org-1');
      expect(v).toMatchObject({ configured: true, canProceed: true });
    });
    it('returns null (fail-open) when token-svc throws', async () => {
      tokenSvc.adminPost.mockRejectedValueOnce(new Error('token-svc down'));
      await expect(gate.verdict('org-1')).resolves.toBeNull();
    });
    it('returns null (fail-open) when token-svc times out', async () => {
      jest.useFakeTimers();
      tokenSvc.adminPost.mockImplementationOnce(
        () =>
          new Promise(() => {
            /* never resolves */
          }),
      );
      const promise = gate.verdict('org-1');
      jest.advanceTimersByTime(2_100);
      await expect(promise).resolves.toBeNull();
      jest.useRealTimers();
    });
  });

  // ─── ASMISC-2: atomic reserve/release ──────────────────────────────────────
  describe('reserve()', () => {
    const RESERVE_OK = {
      configured: true,
      canProceed: true,
      reservationId: 'res-1',
      blockedBy: null,
      warningTriggered: false,
      currency: CURRENCY,
      remaining: REMAINING,
    };

    it('returns the reservationId + warning flag when the reservation fits', async () => {
      tokenSvc.reserveBudget.mockResolvedValueOnce({ ...RESERVE_OK, warningTriggered: true });
      const r = await gate.reserve('org-1', '250');
      expect(r).toEqual({ reservationId: 'res-1', warningTriggered: true });
      // svc-09-F3: reserve() now passes an AbortSignal as the third arg so the
      // losing race() branch can cancel the in-flight request.
      expect(tokenSvc.reserveBudget).toHaveBeenCalledWith('org-1', '250', expect.any(AbortSignal));
    });

    it('unconfigured org → proceed with null reservationId (nothing to release)', async () => {
      tokenSvc.reserveBudget.mockResolvedValueOnce({ ...RESERVE_OK, configured: false, reservationId: null });
      const r = await gate.reserve('org-1', '250');
      expect(r).toEqual({ reservationId: null, warningTriggered: false });
    });

    it('configured + cannot proceed → throws BudgetExceededException with cap from budget-config', async () => {
      tokenSvc.reserveBudget.mockResolvedValueOnce({
        ...RESERVE_OK,
        canProceed: false,
        reservationId: null,
        blockedBy: TokenBudgetBlockerENUM.DAY,
        remaining: { ...REMAINING, day: '0' },
      });
      tokenSvc.adminGet.mockResolvedValueOnce({
        orgId: 'org-1',
        yearlyCutoffCents: '120000',
        monthlyCutoffCents: '10000',
        weeklyCutoffCents: null,
        dailyCutoffCents: '500',
        currency: CURRENCY,
      });

      let thrown: unknown;
      try {
        await gate.reserve('org-1', '250');
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(BudgetExceededException);
      const body = (thrown as BudgetExceededException).getResponse() as Record<string, unknown>;
      expect(body.code).toBe('BUDGET_EXCEEDED');
      expect(body.blockedBy).toBe(TokenBudgetBlockerENUM.DAY);
      expect(body.cap).toMatchObject({ day: '500', year: '120000' });
      expect(body.message).toBe('Daily budget cap reached');
    });

    it('token-svc reserve throws → FAIL-OPEN (null reservationId), no throw', async () => {
      tokenSvc.reserveBudget.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
      await expect(gate.reserve('org-1', '250')).resolves.toEqual({ reservationId: null, warningTriggered: false });
      expect(tokenSvc.adminGet).not.toHaveBeenCalled();
    });

    it('token-svc reserve times out (>2s) → FAIL-OPEN', async () => {
      jest.useFakeTimers();
      tokenSvc.reserveBudget.mockImplementationOnce(
        () =>
          new Promise(() => {
            /* never resolves */
          }),
      );
      const promise = gate.reserve('org-1', '250');
      jest.advanceTimersByTime(2_100);
      await expect(promise).resolves.toEqual({ reservationId: null, warningTriggered: false });
      jest.useRealTimers();
    });
  });

  // ─── ASMISC-24: inline cap skips the secondary budget-config fetch ──────────
  describe('inline cap (ASMISC-24)', () => {
    it('assertCanProceed uses an inline cap on the verdict — no secondary adminGet', async () => {
      tokenSvc.adminPost.mockResolvedValueOnce(
        makeVerdict({
          configured: true,
          canProceed: false,
          blockedBy: TokenBudgetBlockerENUM.MONTH,
          cap: { day: null, week: null, month: '10000', year: '120000' },
        }),
      );

      let thrown: unknown;
      try {
        await gate.assertCanProceed('org-1');
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(BudgetExceededException);
      const body = (thrown as BudgetExceededException).getResponse() as Record<string, unknown>;
      expect(body.cap).toMatchObject({ month: '10000', year: '120000' });
      // The whole point: no GET /budget-config round-trip when the cap is inline.
      expect(tokenSvc.adminGet).not.toHaveBeenCalled();
    });

    it('reserve uses an inline cap on the reserve response — no secondary adminGet', async () => {
      tokenSvc.reserveBudget.mockResolvedValueOnce({
        configured: true,
        canProceed: false,
        reservationId: null,
        blockedBy: TokenBudgetBlockerENUM.DAY,
        warningTriggered: false,
        currency: CURRENCY,
        remaining: { day: '0', week: '3000', month: '10000', year: '50000' },
        cap: { day: '500', week: null, month: null, year: '120000' },
      });

      let thrown: unknown;
      try {
        await gate.reserve('org-1', '250');
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(BudgetExceededException);
      const body = (thrown as BudgetExceededException).getResponse() as Record<string, unknown>;
      expect(body.cap).toMatchObject({ day: '500', year: '120000' });
      expect(tokenSvc.adminGet).not.toHaveBeenCalled();
    });
  });

  describe('release()', () => {
    it('calls token-svc releaseBudget with the reservationId', async () => {
      tokenSvc.releaseBudget.mockResolvedValueOnce(undefined);
      await gate.release('org-1', 'res-1');
      expect(tokenSvc.releaseBudget).toHaveBeenCalledWith('org-1', 'res-1');
    });

    it('no-ops on a null reservationId (fail-open / unconfigured)', async () => {
      await gate.release('org-1', null);
      expect(tokenSvc.releaseBudget).not.toHaveBeenCalled();
    });

    it('swallows release errors (TTL reaps the reservation) — never throws', async () => {
      tokenSvc.releaseBudget.mockRejectedValueOnce(new Error('token-svc down'));
      await expect(gate.release('org-1', 'res-1')).resolves.toBeUndefined();
    });
  });
});
