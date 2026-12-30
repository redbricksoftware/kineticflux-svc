import { Test, TestingModule } from '@nestjs/testing';
import { limitsUnknown } from '../../../test-support/creditLimits.js';
import { CreditLimitStateService } from '../../token-svc/services/creditLimitState.service.js';
import { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';
import { KFMetrics } from '../../shared/metrics/kfMetrics.js';
import { BudgetGate } from './budgetGate.service.js';

/**
 * SVC-SEC-054 — the OBSERVABILITY contract for the fail-open path: every
 * fail-open branch increments `kf.budget_gate.fail_open_total`, tagged with the
 * degraded op, whether an ENFORCEMENT or a SETTLEMENT decision was lost, and
 * whether token-svc was slow (timeout) or broken (error). Before it, a
 * platform-wide loss of every hard cutoff was visible only as a `logger.warn`.
 *
 * Every call here passes `onDegraded: 'allow'`, so this suite continues to
 * describe exactly the behaviour it always did. Which callers are entitled to
 * pass `'allow'` — and which must now pass `'deny'` — is ruling #18's question
 * and is covered in `budgetGate.onDegraded.spec.ts`, together with the
 * fail-CLOSED counter.
 *
 * No metrics SDK is wired in unit tests, so OTEL's no-op MeterProvider hands
 * back one shared instrument — spying on `add` here captures exactly the calls
 * this service makes, which is all this suite exercises.
 */
describe('BudgetGate fail-open observability (SVC-SEC-054)', () => {
  let gate: BudgetGate;
  let tokenSvc: {
    creditCheck: jest.Mock;
    reserveCredits: jest.Mock;
    getCreditPeg: jest.Mock;
    extendCredits: jest.Mock;
    consumeCredits: jest.Mock;
    releaseCredits: jest.Mock;
  };
  let addCalls: Array<[number, Record<string, unknown>]>;

  beforeEach(async () => {
    tokenSvc = {
      creditCheck: jest.fn(),
      reserveCredits: jest.fn(),
      getCreditPeg: jest.fn(),
      extendCredits: jest.fn(),
      consumeCredits: jest.fn(),
      releaseCredits: jest.fn(),
    };

    addCalls = [];
    jest.spyOn(KFMetrics.budgetGateFailOpen, 'add').mockImplementation((value, attrs) => {
      addCalls.push([value, attrs ?? {}]);
    });

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [BudgetGate, { provide: TokenSvcClientService, useValue: tokenSvc }, { provide: CreditLimitStateService, useValue: limitsUnknown() }],
    }).compile();
    gate = moduleRef.get(BudgetGate);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  // ─── enforcement paths — losing these turns the cutoffs off ────────────────

  it('counts a credit_check error as an ENFORCEMENT fail-open and still allows the work', async () => {
    tokenSvc.creditCheck.mockRejectedValue(new Error('ECONNREFUSED'));

    await expect(gate.assertCreditsAvailable('org-1', 'allow')).resolves.toBeUndefined();

    expect(addCalls).toEqual([[1, { op: 'credit_check', gate: 'enforcement', reason: 'error' }]]);
  });

  it('classifies the 2s timeout as reason=timeout, distinctly from an error', async () => {
    jest.useFakeTimers();
    tokenSvc.creditCheck.mockReturnValue(new Promise(() => {})); // never settles

    const pending = gate.assertCreditsAvailable('org-1', 'allow');
    await jest.advanceTimersByTimeAsync(2_000);
    await expect(pending).resolves.toBeUndefined();

    expect(addCalls).toEqual([[1, { op: 'credit_check', gate: 'enforcement', reason: 'timeout' }]]);
  });

  it('counts a credit_reserve failure as an ENFORCEMENT fail-open and proceeds unheld', async () => {
    tokenSvc.reserveCredits.mockRejectedValue(new Error('503'));

    await expect(gate.reserveCredits('org-1', '1000', 'allow')).resolves.toEqual({ reservationId: null });

    expect(addCalls).toEqual([[1, { op: 'credit_reserve', gate: 'enforcement', reason: 'error' }]]);
  });

  it('counts a credit_peg fetch failure as an ENFORCEMENT fail-open (no hold priced, no reserve attempted)', async () => {
    tokenSvc.getCreditPeg.mockRejectedValue(new Error('boom'));

    await expect(gate.reserveCreditsForPlatformCost('org-1', '250', 'allow')).resolves.toEqual({ reservationId: null });

    expect(addCalls).toEqual([[1, { op: 'credit_peg', gate: 'enforcement', reason: 'error' }]]);
    expect(tokenSvc.reserveCredits).not.toHaveBeenCalled();
  });

  // ─── settlement paths — money is mis-accounted, not un-gated ───────────────

  it.each([
    ['credit_extend', async () => gate.extendCredits('org-1', 'res-1'), 'extendCredits'],
    ['credit_consume', async () => gate.consumeCredits('org-1', 'res-1'), 'consumeCredits'],
  ])('counts a %s failure as a SETTLEMENT fail-open', async (op, invoke, method) => {
    (tokenSvc as unknown as Record<string, jest.Mock>)[method].mockRejectedValue(new Error('nope'));

    await expect(invoke()).resolves.toBe('unknown');

    expect(addCalls).toEqual([[1, { op, gate: 'settlement', reason: 'error' }]]);
  });

  it('counts a credit_release failure as a SETTLEMENT fail-open', async () => {
    tokenSvc.releaseCredits.mockRejectedValue(new Error('nope'));

    await expect(gate.releaseCredits('org-1', 'res-1')).resolves.toBeUndefined();

    expect(addCalls).toEqual([[1, { op: 'credit_release', gate: 'settlement', reason: 'error' }]]);
  });

  // ─── negative controls — the counter must mean what the alert assumes ──────

  it('does NOT count a healthy allow verdict', async () => {
    tokenSvc.creditCheck.mockResolvedValue({ configured: true, canProceed: true, blockedBy: null, remainingCredits: '60', effectiveLimitCredits: '100' });

    await gate.assertCreditsAvailable('org-1', 'allow');

    expect(addCalls).toEqual([]);
  });

  it('does NOT count an explicit REFUSAL — a working gate that blocked is not a fail-open', async () => {
    tokenSvc.creditCheck.mockResolvedValue({ configured: true, canProceed: false, blockedBy: 'CREDITS', remainingCredits: '0', effectiveLimitCredits: '100' });

    await expect(gate.assertCreditsAvailable('org-1', 'allow')).rejects.toThrow('Credit balance exhausted');

    expect(addCalls).toEqual([]);
  });

  it('does NOT count a null-id release (nothing was held, nothing degraded)', async () => {
    await gate.releaseCredits('org-1', null);

    expect(addCalls).toEqual([]);
    expect(tokenSvc.releaseCredits).not.toHaveBeenCalled();
  });

  it('never puts orgId on the metric — it is unbounded cardinality and belongs in the log only', async () => {
    tokenSvc.creditCheck.mockRejectedValue(new Error('ECONNREFUSED'));

    await gate.assertCreditsAvailable('org-does-not-belong-in-a-label', 'allow');

    for (const [, attrs] of addCalls) {
      expect(Object.values(attrs)).not.toContain('org-does-not-belong-in-a-label');
      expect(attrs).not.toHaveProperty('orgId');
    }
  });
});
