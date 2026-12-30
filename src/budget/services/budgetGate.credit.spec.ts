import { HttpException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { TokenBudgetBlockerENUM } from '@redbricksoftware/token-svc-sdk/types';
import { limitsUnknown } from '../../../test-support/creditLimits.js';
import { CreditLimitStateService } from '../../token-svc/services/creditLimitState.service.js';
import { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';
import { BudgetGate } from './budgetGate.service.js';
import { BudgetGateUnavailableException } from '../exceptions/budgetGateUnavailable.exception.js';
import { BudgetExceededException } from '../exceptions/budgetExceeded.exception.js';

function makeCreditVerdict(overrides: Record<string, unknown> = {}) {
  return {
    configured: true,
    canProceed: true,
    blockedBy: null,
    billingMode: 'PREPAID',
    allotmentCredits: '100',
    grantedCredits: '100',
    spentCredits: '40',
    remainingCredits: '60',
    overageCapCredits: null,
    effectiveLimitCredits: '100',
    ...overrides,
  };
}

describe('BudgetGate.assertCreditsAvailable', () => {
  let gate: BudgetGate;
  let tokenSvc: { creditCheck: jest.Mock; adminPost: jest.Mock; adminGet: jest.Mock; reserveBudget: jest.Mock; releaseBudget: jest.Mock };

  beforeEach(async () => {
    tokenSvc = {
      creditCheck: jest.fn(),
      adminPost: jest.fn(),
      adminGet: jest.fn(),
      reserveBudget: jest.fn(),
      releaseBudget: jest.fn(),
    };

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [BudgetGate, { provide: TokenSvcClientService, useValue: tokenSvc }, { provide: CreditLimitStateService, useValue: limitsUnknown() }],
    }).compile();

    gate = moduleRef.get(BudgetGate);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('one question to token-svc for the runs that start together (svc-974-01)', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    /** As token-svc: 10 calls a second for an organization. */
    const allowTenASecond = (verdict: unknown) => {
      const calls: number[] = [];
      tokenSvc.creditCheck.mockImplementation(() => {
        calls.push(Date.now());
        return calls.filter((at) => at > Date.now() - 1_000).length > 10 ? Promise.reject(new HttpException('slow down', 429)) : Promise.resolve(verdict);
      });
    };

    it('lets 50 runs of one request start, one after the other', async () => {
      allowTenASecond(makeCreditVerdict());
      for (let i = 0; i < 50; i++) await gate.assertCreditsAvailable('org-1', 'deny');
      expect(tokenSvc.creditCheck).toHaveBeenCalledTimes(1);
    });

    it('refuses 50 runs without credit with that reason', async () => {
      allowTenASecond(makeCreditVerdict({ canProceed: false, blockedBy: TokenBudgetBlockerENUM.CREDITS }));
      for (let i = 0; i < 50; i++) await expect(gate.assertCreditsAvailable('org-1', 'deny')).rejects.toBeInstanceOf(BudgetExceededException);
    });

    it('asks once when many ask at the same time, and for each organization', async () => {
      allowTenASecond(makeCreditVerdict());
      await Promise.all(['org-1', 'org-1', 'org-2', 'org-1'].map((org) => gate.assertCreditsAvailable(org, 'deny')));
      expect(tokenSvc.creditCheck.mock.calls.map(([org]) => org as string)).toEqual(['org-1', 'org-2']);
    });

    it('asks again after a second, so that credit that runs out stops the rest', async () => {
      tokenSvc.creditCheck.mockResolvedValueOnce(makeCreditVerdict()).mockResolvedValueOnce(makeCreditVerdict({ canProceed: false, blockedBy: TokenBudgetBlockerENUM.CREDITS }));
      await gate.assertCreditsAvailable('org-1', 'deny');
      jest.advanceTimersByTime(1_000);
      await expect(gate.assertCreditsAvailable('org-1', 'deny')).rejects.toBeInstanceOf(BudgetExceededException);
    });

    it('does not keep a failure, and applies the posture of each that waited for it', async () => {
      tokenSvc.creditCheck.mockRejectedValueOnce(new Error('down')).mockResolvedValue(makeCreditVerdict());
      const [denied, allowed] = await Promise.allSettled([gate.assertCreditsAvailable('org-1', 'deny'), gate.assertCreditsAvailable('org-1', 'allow')]);
      expect(denied).toMatchObject({ status: 'rejected', reason: expect.any(BudgetGateUnavailableException) as unknown });
      expect(allowed.status).toBe('fulfilled');
      await expect(gate.assertCreditsAvailable('org-1', 'deny')).resolves.toBeUndefined();
    });
  });

  it('throws BudgetExceededException (blockedBy=CREDITS) when over the credit limit', async () => {
    tokenSvc.creditCheck.mockResolvedValue(
      makeCreditVerdict({
        canProceed: false,
        blockedBy: 'CREDITS',
        allotmentCredits: '100',
        grantedCredits: '100',
        spentCredits: '100',
        remainingCredits: '0',
        overageCapCredits: null,
        effectiveLimitCredits: '100',
      }),
    );

    let thrown: unknown;
    try {
      await gate.assertCreditsAvailable('org-1', 'allow');
    } catch (e) {
      thrown = e;
    }

    expect(thrown).toBeInstanceOf(BudgetExceededException);
    const err = thrown as BudgetExceededException;
    expect(err.getStatus()).toBe(422);
    const body = err.getResponse() as Record<string, unknown>;
    expect(body.blockedBy).toBe('CREDITS');
    expect(body.code).toBe('BUDGET_EXCEEDED');
  });

  it('allows when configured but under the limit', async () => {
    tokenSvc.creditCheck.mockResolvedValue(
      makeCreditVerdict({
        canProceed: true,
        blockedBy: null,
        remainingCredits: '60',
      }),
    );

    await expect(gate.assertCreditsAvailable('org-1', 'allow')).resolves.toBeUndefined();
  });

  it('fail-opens (allows) when token-svc throws/times out', async () => {
    tokenSvc.creditCheck.mockRejectedValue(new Error('ECONNREFUSED'));

    await expect(gate.assertCreditsAvailable('org-1', 'allow')).resolves.toBeUndefined();
  });

  it('allows when unconfigured (configured=false)', async () => {
    tokenSvc.creditCheck.mockResolvedValue(
      makeCreditVerdict({
        configured: false,
        canProceed: true,
        blockedBy: null,
      }),
    );

    await expect(gate.assertCreditsAvailable('org-1', 'allow')).resolves.toBeUndefined();
  });

  it('fail-opens (allows) when token-svc credit/check times out (>2s)', async () => {
    jest.useFakeTimers();
    tokenSvc.creditCheck.mockImplementationOnce(
      () =>
        new Promise(() => {
          /* never resolves */
        }),
    );
    const promise = gate.assertCreditsAvailable('org-1', 'allow');
    jest.advanceTimersByTime(2_100);
    await expect(promise).resolves.toBeUndefined();
    jest.useRealTimers();
  });

  it('passes an AbortSignal to tokenSvc.creditCheck', async () => {
    tokenSvc.creditCheck.mockResolvedValue(makeCreditVerdict());
    await gate.assertCreditsAvailable('org-1', 'allow');
    expect(tokenSvc.creditCheck).toHaveBeenCalledWith('org-1', expect.any(AbortSignal));
  });

  it('passes a negative remainingCredits (postpaid overage) through unmangled on the blocked path', async () => {
    tokenSvc.creditCheck.mockResolvedValue(
      makeCreditVerdict({
        billingMode: 'POSTPAID',
        canProceed: false,
        blockedBy: 'CREDITS',
        allotmentCredits: '100',
        grantedCredits: '100',
        spentCredits: '110',
        remainingCredits: '-10',
        overageCapCredits: '20',
        effectiveLimitCredits: '120',
      }),
    );

    let thrown: unknown;
    try {
      await gate.assertCreditsAvailable('org-1', 'allow');
    } catch (e) {
      thrown = e;
    }

    expect(thrown).toBeInstanceOf(BudgetExceededException);
    const body = (thrown as BudgetExceededException).getResponse() as Record<string, unknown>;
    const remaining = body.remaining as { day: string | null; week: string | null; month: string | null; year: string | null };
    const cap = body.cap as { day: string | null; week: string | null; month: string | null; year: string | null };
    expect(remaining.year).toBe('-10');
    expect(cap.year).toBe('120');
  });

  // ─── F2: BILLING blocker (SUSPENDED / CANCELED-past-period-end orgs) ───────
  it('throws blockedBy=BILLING with the billing message when the verdict says BILLING', async () => {
    tokenSvc.creditCheck.mockResolvedValue(
      makeCreditVerdict({
        configured: true,
        canProceed: false,
        blockedBy: TokenBudgetBlockerENUM.BILLING,
        remainingCredits: '0',
        effectiveLimitCredits: '0',
      }),
    );

    let thrown: unknown;
    try {
      await gate.assertCreditsAvailable('org-1', 'allow');
    } catch (e) {
      thrown = e;
    }

    expect(thrown).toBeInstanceOf(BudgetExceededException);
    const body = (thrown as BudgetExceededException).getResponse() as Record<string, unknown>;
    expect(body.blockedBy).toBe(TokenBudgetBlockerENUM.BILLING);
    expect(body.code).toBe('BUDGET_EXCEEDED');
    expect(body.message).toBe('Subscription inactive — billing period ended');
  });

  // ─── FLUX-UX-1 C2: the raw verdict the mid-run budget-check endpoints read ──
  describe('creditVerdict', () => {
    it('returns the verdict verbatim, including the bounding window', async () => {
      tokenSvc.creditCheck.mockResolvedValue(makeCreditVerdict({ canProceed: false, blockedBy: 'CREDITS', boundWindow: 'DAY' }));
      const v = await gate.creditVerdict('org-1', 'allow');
      expect(v).toMatchObject({ canProceed: false, blockedBy: 'CREDITS', boundWindow: 'DAY' });
      expect(tokenSvc.creditCheck).toHaveBeenCalledWith('org-1', expect.any(AbortSignal));
    });

    it('returns null (fail-open) when token-svc throws — it never rethrows', async () => {
      tokenSvc.creditCheck.mockRejectedValue(new Error('ECONNREFUSED'));
      await expect(gate.creditVerdict('org-1', 'allow')).resolves.toBeNull();
    });

    it('returns null (fail-open) when token-svc exceeds the 2s budget', async () => {
      jest.useFakeTimers();
      tokenSvc.creditCheck.mockImplementationOnce(
        () =>
          new Promise(() => {
            /* never resolves */
          }),
      );
      const promise = gate.creditVerdict('org-1', 'allow');
      jest.advanceTimersByTime(2_100);
      await expect(promise).resolves.toBeNull();
      jest.useRealTimers();
    });

    it('does NOT fail open on a healthy refusal — a real canProceed:false survives', async () => {
      // Negative control for the two tests above: null must mean "outage", not
      // "refused". If creditVerdict ever swallowed refusals the endpoints would
      // substitute their ALLOW constant and silently stop enforcing credits.
      tokenSvc.creditCheck.mockResolvedValue(makeCreditVerdict({ canProceed: false, blockedBy: 'CREDITS' }));
      await expect(gate.creditVerdict('org-1', 'allow')).resolves.not.toBeNull();
    });
  });

  it('keeps CREDITS behavior when blockedBy is CREDITS or null', async () => {
    tokenSvc.creditCheck.mockResolvedValue(
      makeCreditVerdict({
        configured: true,
        canProceed: false,
        blockedBy: null,
        remainingCredits: '0',
        effectiveLimitCredits: '0',
      }),
    );

    let thrown: unknown;
    try {
      await gate.assertCreditsAvailable('org-1', 'allow');
    } catch (e) {
      thrown = e;
    }

    expect(thrown).toBeInstanceOf(BudgetExceededException);
    const body = (thrown as BudgetExceededException).getResponse() as Record<string, unknown>;
    expect(body.blockedBy).toBe(TokenBudgetBlockerENUM.CREDITS);
    expect(body.code).toBe('BUDGET_EXCEEDED');
    expect(body.message).toBe('Credit balance exhausted');
  });

  // svc-021-02: with a daily limit an organisation can have thousands of credits and be refused. "Exhausted" sent it to buy more.
  it.each([
    ['DAY', 'Daily credit limit reached. It resets at 00:00 UTC'],
    ['WEEK', 'Weekly credit limit reached. It resets on Monday at 00:00 UTC'],
    ['PERIOD', 'Credit balance exhausted'],
  ])('names the limit that refused: %s', async (boundWindow, message) => {
    tokenSvc.creditCheck.mockResolvedValue(makeCreditVerdict({ configured: true, canProceed: false, blockedBy: 'CREDITS', boundWindow, remainingCredits: '900', effectiveLimitCredits: '1000' }));
    await expect(gate.assertCreditsAvailable('org-1', 'allow')).rejects.toMatchObject({ response: { blockedBy: 'CREDITS', boundWindow, message } });
  });
});
