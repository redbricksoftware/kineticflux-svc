import { BudgetGate } from './budgetGate.service.js';
import { BudgetExceededException } from '../exceptions/budgetExceeded.exception.js';
import { CreditReserveBlockerENUM } from '../../token-svc/dto/credit.dto.js';
import type { TokenSvcClientService, ReserveCreditResponse } from '../../token-svc/services/token-svc-client.service.js';
import { limitsUnknown } from '../../../test-support/creditLimits.js';

/**
 * WS-D/R4b — `reserveCreditsForPlatformCost` is the bridge between what svc can
 * estimate (a cost in cents) and what token-svc's credit ledger is denominated
 * in (micro-credits). It must price the hold with token-svc's OWN PLATFORM
 * formula, and it must never turn an inability to price into a customer block.
 */
describe('BudgetGate.reserveCreditsForPlatformCost', () => {
  const ORG = 'org-1';
  const RES_ID = '11111111-1111-4111-8111-111111111111';

  const GRANTED: ReserveCreditResponse = {
    configured: true,
    canProceed: true,
    reservationId: RES_ID,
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

  function makeGate() {
    const tokenSvc = {
      getCreditPeg: jest.fn().mockResolvedValue({ creditValueMicroCents: '1000000' }),
      reserveCredits: jest.fn().mockResolvedValue(GRANTED),
      extendCredits: jest.fn(),
      consumeCredits: jest.fn(),
      releaseCredits: jest.fn(),
    };
    return { gate: new BudgetGate(tokenSvc as unknown as TokenSvcClientService, limitsUnknown()), tokenSvc };
  }

  it('prices the hold with token-svc’s PLATFORM formula and reserves it', async () => {
    const { gate, tokenSvc } = makeGate();

    // peg 1_000_000 micro-cents = 1 credit per cent, so 25 cents = 25 credits.
    await expect(gate.reserveCreditsForPlatformCost(ORG, '25', 'allow')).resolves.toEqual({ reservationId: RES_ID });
    expect(tokenSvc.reserveCredits).toHaveBeenCalledWith(ORG, '25000000', undefined, expect.anything());
  });

  it('re-denominates against a non-unit peg', async () => {
    const { gate, tokenSvc } = makeGate();
    tokenSvc.getCreditPeg.mockResolvedValue({ creditValueMicroCents: '10000000' }); // 1 credit = 10 cents

    await gate.reserveCreditsForPlatformCost(ORG, '25', 'allow');
    expect(tokenSvc.reserveCredits).toHaveBeenCalledWith(ORG, '2500000', undefined, expect.anything());
  });

  it('forwards an idempotency key when given one', async () => {
    const { gate, tokenSvc } = makeGate();
    await gate.reserveCreditsForPlatformCost(ORG, '25', 'allow', 'key-1');
    expect(tokenSvc.reserveCredits).toHaveBeenCalledWith(ORG, '25000000', 'key-1', expect.anything());
  });

  it('still throws BudgetExceededException when the org cannot afford the hold', async () => {
    const { gate, tokenSvc } = makeGate();
    tokenSvc.reserveCredits.mockResolvedValue({ ...GRANTED, canProceed: false, reservationId: null, blockedBy: CreditReserveBlockerENUM.CREDITS, remainingCredits: '0' });

    await expect(gate.reserveCreditsForPlatformCost(ORG, '25', 'allow')).rejects.toBeInstanceOf(BudgetExceededException);
  });

  it('says how much is needed and how much there is when credits are left (svc-909-01)', async () => {
    const { gate, tokenSvc } = makeGate();
    tokenSvc.reserveCredits.mockResolvedValue({ ...GRANTED, canProceed: false, reservationId: null, blockedBy: CreditReserveBlockerENUM.CREDITS, remainingCredits: '7' });

    await expect(gate.reserveCreditsForPlatformCost(ORG, '25', 'allow')).rejects.toMatchObject({ response: { blockedBy: 'CREDITS', requiredCredits: '25', message: 'Not enough credits: up to 25 are set aside while this runs, and 7 are available' } });
  });

  it('passes a non-financial refusal through unchanged (no hold, no block)', async () => {
    const { gate, tokenSvc } = makeGate();
    tokenSvc.reserveCredits.mockResolvedValue({ ...GRANTED, canProceed: false, reservationId: null, blockedBy: CreditReserveBlockerENUM.STALE_PERIOD });

    await expect(gate.reserveCreditsForPlatformCost(ORG, '25', 'allow')).resolves.toEqual({ reservationId: null });
  });

  describe('cannot price it → take no hold, and never block', () => {
    it.each([
      ['an unpriced model (estimate "0")', '0'],
      ['a non-numeric estimate', 'NaN'],
      ['a negative estimate', '-5'],
      ['an empty estimate', ''],
    ])('takes no hold for %s and does not call token-svc at all', async (_label, estimate) => {
      const { gate, tokenSvc } = makeGate();

      await expect(gate.reserveCreditsForPlatformCost(ORG, estimate, 'allow')).resolves.toEqual({ reservationId: null });
      expect(tokenSvc.reserveCredits).not.toHaveBeenCalled();
      expect(tokenSvc.getCreditPeg).not.toHaveBeenCalled();
    });

    it.each([
      ['a missing peg', {}],
      ['a zero peg', { creditValueMicroCents: '0' }],
      ['a negative peg', { creditValueMicroCents: '-1' }],
      ['a junk peg', { creditValueMicroCents: 'not-a-number' }],
    ])('takes no hold when the peg is unusable (%s)', async (_label, peg) => {
      const { gate, tokenSvc } = makeGate();
      tokenSvc.getCreditPeg.mockResolvedValue(peg);

      await expect(gate.reserveCreditsForPlatformCost(ORG, '25', 'allow')).resolves.toEqual({ reservationId: null });
      expect(tokenSvc.reserveCredits).not.toHaveBeenCalled();
    });

    it('FAILS OPEN when the peg fetch itself fails', async () => {
      const { gate, tokenSvc } = makeGate();
      tokenSvc.getCreditPeg.mockRejectedValue(new Error('502'));

      await expect(gate.reserveCreditsForPlatformCost(ORG, '25', 'allow')).resolves.toEqual({ reservationId: null });
      expect(tokenSvc.reserveCredits).not.toHaveBeenCalled();
    });
  });
});
