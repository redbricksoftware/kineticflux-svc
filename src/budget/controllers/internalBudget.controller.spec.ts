import { InternalBudgetController } from './internalBudget.controller.js';

describe('InternalBudgetController', () => {
  const flowRunRead = { findOne: jest.fn() };
  const gate = { verdict: jest.fn() };
  const ctrl = new InternalBudgetController(flowRunRead as never, gate as never);

  it('404s when the run does not exist', async () => {
    flowRunRead.findOne.mockResolvedValueOnce(null);
    await expect(ctrl.budgetCheck('run-x')).rejects.toThrow('flow run not found');
  });

  it('returns the gate verdict for the run org', async () => {
    flowRunRead.findOne.mockResolvedValueOnce({ flowRunId: 'run-1', organizationId: 'org-1' });
    gate.verdict.mockResolvedValueOnce({ configured: true, canProceed: false, warningTriggered: true, blockedBy: 'DAY', currency: 'USD', estimatedCostCents: '0', remaining: {} });
    const v = await ctrl.budgetCheck('run-1');
    expect(gate.verdict).toHaveBeenCalledWith('org-1');
    expect(v.canProceed).toBe(false);
  });

  it('returns a synthetic allow-verdict when gate.verdict is null (fail-open)', async () => {
    flowRunRead.findOne.mockResolvedValueOnce({ flowRunId: 'run-1', organizationId: 'org-1' });
    gate.verdict.mockResolvedValueOnce(null);
    const v = await ctrl.budgetCheck('run-1');
    expect(v).toMatchObject({ configured: false, canProceed: true });
  });
});
