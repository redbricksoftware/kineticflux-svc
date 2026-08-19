import { BillingModeENUM } from '@kineticflux/shared-dto/enums/billingMode.enum';
import { CreditCapWindowENUM } from '@kineticflux/shared-dto/enums/creditCapWindow.enum';
import { TokenBudgetBlockerENUM } from '@kineticflux/shared-dto/enums/tokenBudgetBlocker.enum';
import type { CreditVerdictDTO } from '@kineticflux/shared-dto/token-svc/creditCheck.dto';
import { InternalBudgetController } from './internalBudget.controller.js';

/** A healthy, configured, in-budget credit verdict — the base every case varies. */
const verdict = (over: Partial<CreditVerdictDTO> = {}): CreditVerdictDTO => ({
  configured: true,
  canProceed: true,
  blockedBy: null,
  boundWindow: null,
  billingMode: BillingModeENUM.PREPAID,
  allotmentCredits: '1000',
  grantedCredits: '1000',
  spentCredits: '250',
  remainingCredits: '750',
  overageCapCredits: null,
  effectiveLimitCredits: '1000',
  ...over,
});

describe('InternalBudgetController', () => {
  const flowRunRead = { findOne: jest.fn(), manager: { connection: { name: 'read' } } };
  // RES-SVC-12r: consulted only on a replica miss. Distinct connection sentinels
  // matter — findWithReplicaFallback skips the fallback when both repos share a
  // connection, which would make the fallback test below vacuous.
  const flowRunPrimary = { findOne: jest.fn(), manager: { connection: { name: 'default' } } };
  const gate = { creditVerdict: jest.fn(), verdict: jest.fn() };
  const ctrl = new InternalBudgetController(flowRunRead as never, flowRunPrimary as never, gate as never);

  beforeEach(() => {
    flowRunRead.findOne.mockReset();
    flowRunPrimary.findOne.mockReset();
    gate.creditVerdict.mockReset();
    gate.verdict.mockReset();
  });

  it('404s when the run does not exist', async () => {
    flowRunRead.findOne.mockResolvedValueOnce(null);
    flowRunPrimary.findOne.mockResolvedValueOnce(null);
    await expect(ctrl.budgetCheck('run-x')).rejects.toThrow('flow run not found');
  });

  it('allows a configured org that is still inside its credit limit', async () => {
    flowRunRead.findOne.mockResolvedValueOnce({ flowRunId: 'run-1', organizationId: 'org-1' });
    gate.creditVerdict.mockResolvedValueOnce(verdict());
    const v = await ctrl.budgetCheck('run-1');
    expect(gate.creditVerdict).toHaveBeenCalledWith('org-1', 'allow');
    expect(v.canProceed).toBe(true);
    expect(v.remainingCredits).toBe('750');
  });

  it('refuses an org whose credits are exhausted', async () => {
    flowRunRead.findOne.mockResolvedValueOnce({ flowRunId: 'run-1', organizationId: 'org-1' });
    gate.creditVerdict.mockResolvedValueOnce(verdict({ canProceed: false, blockedBy: TokenBudgetBlockerENUM.CREDITS, boundWindow: CreditCapWindowENUM.PERIOD, spentCredits: '1000', remainingCredits: '0' }));
    const v = await ctrl.budgetCheck('run-1');
    expect(v.canProceed).toBe(false);
    expect(v.blockedBy).toBe(TokenBudgetBlockerENUM.CREDITS);
    expect(v.boundWindow).toBe(CreditCapWindowENUM.PERIOD);
  });

  it('reports WHICH window bound the refusal when a velocity cap is what binds (T2)', async () => {
    flowRunRead.findOne.mockResolvedValueOnce({ flowRunId: 'run-1', organizationId: 'org-1' });
    // Period allotment is nowhere near spent — only the daily cap binds. Without
    // boundWindow this is indistinguishable from period exhaustion, which is the
    // whole reason the field exists.
    gate.creditVerdict.mockResolvedValueOnce(verdict({ canProceed: false, blockedBy: TokenBudgetBlockerENUM.CREDITS, boundWindow: CreditCapWindowENUM.DAY, spentCredits: '250', remainingCredits: '750' }));
    const v = await ctrl.budgetCheck('run-1');
    expect(v.canProceed).toBe(false);
    expect(v.boundWindow).toBe(CreditCapWindowENUM.DAY);
    expect(v.remainingCredits).toBe('750');
  });

  it('fails OPEN with a synthetic allow-verdict when token-svc is unreachable', async () => {
    flowRunRead.findOne.mockResolvedValueOnce({ flowRunId: 'run-1', organizationId: 'org-1' });
    // BudgetGate.creditVerdict swallows the token-svc error/timeout and returns
    // null; a mid-run check must never stall an in-flight run on an outage.
    gate.creditVerdict.mockResolvedValueOnce(null);
    const v = await ctrl.budgetCheck('run-1');
    expect(v).toMatchObject({ configured: false, canProceed: true, blockedBy: null, boundWindow: null });
    // Negative control: the degraded verdict must not fabricate spendable
    // balance that a future consumer could read as headroom.
    expect(v.remainingCredits).toBe('0');
    expect(v.effectiveLimitCredits).toBe('0');
  });

  it('no longer consults the cents verdict', async () => {
    flowRunRead.findOne.mockResolvedValueOnce({ flowRunId: 'run-1', organizationId: 'org-1' });
    gate.creditVerdict.mockResolvedValueOnce(verdict());
    await ctrl.budgetCheck('run-1');
    expect(gate.verdict).not.toHaveBeenCalled();
  });

  it('RES-SVC-12r: a replica miss falls back to the primary instead of 404ing a live run', async () => {
    flowRunRead.findOne.mockResolvedValueOnce(null);
    flowRunPrimary.findOne.mockResolvedValueOnce({ flowRunId: 'run-1', organizationId: 'org-1' });

    await expect(ctrl.budgetCheck('run-1')).resolves.toBeDefined();
  });
});
