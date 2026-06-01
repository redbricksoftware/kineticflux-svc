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
  let tokenSvc: { adminPost: jest.Mock; adminGet: jest.Mock };

  beforeEach(async () => {
    tokenSvc = {
      adminPost: jest.fn(),
      adminGet: jest.fn(),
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
});
