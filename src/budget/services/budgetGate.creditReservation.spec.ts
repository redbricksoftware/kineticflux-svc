import { Logger } from '@nestjs/common';
import { TokenBudgetBlockerENUM } from '@redbricksoftware/token-svc-sdk/types';
import { BudgetGate } from './budgetGate.service.js';
import { BudgetExceededException } from '../exceptions/budgetExceeded.exception.js';
import { CreditReserveBlockerENUM } from '../../token-svc/dto/credit.dto.js';
import type { TokenSvcClientService, ReserveCreditResponse } from '../../token-svc/services/token-svc-client.service.js';
import { limitsUnknown } from '../../../test-support/creditLimits.js';

/**
 * WS-D/R4 — the credit reservation lifecycle on BudgetGate.
 *
 * Two behaviours are the point of this file and are asserted rather than
 * assumed:
 *  1. every member of token-svc's credit-reserve blocker vocabulary maps to a
 *     DEFINED outcome, including the three (IDEMPOTENCY_REPLAYED /
 *     IDEMPOTENCY_MISMATCH / STALE_PERIOD) that `TokenBudgetBlockerENUM` does
 *     not carry, and including a value svc has never seen;
 *  2. an `expired` hold is never billed against — it is re-gated.
 */
describe('BudgetGate credit reservation lifecycle', () => {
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
  const refused = (blockedBy: string | null): ReserveCreditResponse => ({ ...GRANTED, canProceed: false, reservationId: null, blockedBy, remainingCredits: '0' });

  function makeGate(overrides: Partial<Record<keyof TokenSvcClientService, unknown>> = {}): { gate: BudgetGate; tokenSvc: jest.Mocked<Pick<TokenSvcClientService, 'reserveCredits' | 'extendCredits' | 'consumeCredits' | 'releaseCredits'>> } {
    const tokenSvc = {
      reserveCredits: jest.fn(),
      extendCredits: jest.fn(),
      consumeCredits: jest.fn(),
      releaseCredits: jest.fn(),
      ...overrides,
    } as unknown as jest.Mocked<Pick<TokenSvcClientService, 'reserveCredits' | 'extendCredits' | 'consumeCredits' | 'releaseCredits'>>;
    return { gate: new BudgetGate(tokenSvc as unknown as TokenSvcClientService, limitsUnknown()), tokenSvc };
  }

  describe('reserveCredits — granted / not-applicable paths', () => {
    it('returns the reservation id when token-svc grants the hold', async () => {
      const { gate, tokenSvc } = makeGate();
      tokenSvc.reserveCredits.mockResolvedValue(GRANTED);

      await expect(gate.reserveCredits(ORG, '60000000', 'allow')).resolves.toEqual({ reservationId: RES_ID });
      expect(tokenSvc.reserveCredits).toHaveBeenCalledWith(ORG, '60000000', undefined, expect.anything());
    });

    it('forwards the idempotency key to token-svc', async () => {
      const { gate, tokenSvc } = makeGate();
      tokenSvc.reserveCredits.mockResolvedValue(GRANTED);

      await gate.reserveCredits(ORG, '60000000', 'allow', 'diag-42');
      expect(tokenSvc.reserveCredits).toHaveBeenCalledWith(ORG, '60000000', 'diag-42', expect.anything());
    });

    it('returns a null id (proceed, nothing held) for an org with no credit policy', async () => {
      const { gate, tokenSvc } = makeGate();
      tokenSvc.reserveCredits.mockResolvedValue({ ...GRANTED, configured: false, reservationId: null });

      await expect(gate.reserveCredits(ORG, '60000000', 'allow')).resolves.toEqual({ reservationId: null });
    });

    it('FAILS OPEN when token-svc is down — availability is not gated on the credit service', async () => {
      const { gate, tokenSvc } = makeGate();
      tokenSvc.reserveCredits.mockRejectedValue(new Error('ECONNREFUSED'));

      await expect(gate.reserveCredits(ORG, '60000000', 'allow')).resolves.toEqual({ reservationId: null });
    });
  });

  describe('reserveCredits — the blocker vocabulary (R4 item 4)', () => {
    it.each([CreditReserveBlockerENUM.CREDITS, CreditReserveBlockerENUM.BILLING])('throws BudgetExceededException on the financial blocker %s', async (blocker) => {
      const { gate, tokenSvc } = makeGate();
      tokenSvc.reserveCredits.mockResolvedValue(refused(blocker));

      await expect(gate.reserveCredits(ORG, '60000000', 'allow')).rejects.toBeInstanceOf(BudgetExceededException);
    });

    it('BILLING carries the subscription-inactive copy, CREDITS the exhaustion copy', async () => {
      const { gate: g1, tokenSvc: t1 } = makeGate();
      t1.reserveCredits.mockResolvedValue(refused(CreditReserveBlockerENUM.BILLING));
      await expect(g1.reserveCredits(ORG, '1', 'allow')).rejects.toMatchObject({ response: { blockedBy: TokenBudgetBlockerENUM.BILLING, message: 'Subscription inactive — billing period ended', currency: 'CREDITS' } });

      const { gate: g2, tokenSvc: t2 } = makeGate();
      t2.reserveCredits.mockResolvedValue(refused(CreditReserveBlockerENUM.CREDITS));
      await expect(g2.reserveCredits(ORG, '1', 'allow')).rejects.toMatchObject({ response: { blockedBy: TokenBudgetBlockerENUM.CREDITS, message: 'Credit balance exhausted' } });
    });

    it.each([
      ['DAY', 'This sets aside up to 60 credits, more than is left of the daily credit limit. It resets at 00:00 UTC'],
      ['WEEK', 'This sets aside up to 60 credits, more than is left of the weekly credit limit. It resets on Monday at 00:00 UTC'],
    ])('names the %s limit when the hold does not fit in it, and does not advise to add credits (svc-021-02)', async (boundWindow, message) => {
      const { gate, tokenSvc } = makeGate();
      tokenSvc.reserveCredits.mockResolvedValue({ ...refused(CreditReserveBlockerENUM.CREDITS), remainingCredits: '900', boundWindow } as ReserveCreditResponse);
      const err: BudgetExceededException = await gate.reserveCredits(ORG, '60000000', 'allow').then(
        () => Promise.reject(new Error('not refused')),
        (e: BudgetExceededException) => e,
      );
      expect(err.getResponse()).toMatchObject({ blockedBy: TokenBudgetBlockerENUM.CREDITS, boundWindow, message });
      expect(err.getResponse()).not.toHaveProperty('requiredCredits');
    });

    it.each([
      [CreditReserveBlockerENUM.IDEMPOTENCY_REPLAYED, 'a settled hold already exists for this key'],
      [CreditReserveBlockerENUM.IDEMPOTENCY_MISMATCH, 'the key was reused for a different amount'],
      [CreditReserveBlockerENUM.STALE_PERIOD, "token-svc's reaper has not run"],
    ])('does NOT throw on the non-financial blocker %s — proceeds unheld and reports it via a log', async (blocker) => {
      // The refusal reason is no longer carried on the return type (no caller
      // ever read it); non-silence is the warn/error log inside
      // handleCreditRefusal. Assert that log fires, so the "must not be silent"
      // contract still has a test after the dead `refusedBy` field was dropped.
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const { gate, tokenSvc } = makeGate();
      tokenSvc.reserveCredits.mockResolvedValue(refused(blocker));

      // The org has done nothing wrong on any of these three; blocking a
      // customer on an idempotency-key defect or a stalled reaper would be a
      // self-inflicted outage. Proceed with NO hold and make it loud.
      await expect(gate.reserveCredits(ORG, '60000000', 'allow', 'dup-key')).resolves.toEqual({ reservationId: null });

      const logged = [...warnSpy.mock.calls, ...errorSpy.mock.calls].map((c) => String(c[0]));
      expect(logged.some((m) => m.includes(ORG))).toBe(true);
    });

    it('never re-reserves under a fresh key after IDEMPOTENCY_REPLAYED (that would double-charge a unit of work that already settled)', async () => {
      const { gate, tokenSvc } = makeGate();
      tokenSvc.reserveCredits.mockResolvedValue(refused(CreditReserveBlockerENUM.IDEMPOTENCY_REPLAYED));

      await gate.reserveCredits(ORG, '60000000', 'allow', 'dup-key');
      expect(tokenSvc.reserveCredits).toHaveBeenCalledTimes(1);
    });

    it('treats an UNRECOGNISED blocker as a financial refusal (fail-closed on money)', async () => {
      const { gate, tokenSvc } = makeGate();
      tokenSvc.reserveCredits.mockResolvedValue(refused('SOME_FUTURE_BLOCKER'));

      await expect(gate.reserveCredits(ORG, '60000000', 'allow')).rejects.toBeInstanceOf(BudgetExceededException);
    });

    it('treats a null blocker on canProceed:false as a credit refusal', async () => {
      const { gate, tokenSvc } = makeGate();
      tokenSvc.reserveCredits.mockResolvedValue(refused(null));

      await expect(gate.reserveCredits(ORG, '60000000', 'allow')).rejects.toMatchObject({ response: { blockedBy: TokenBudgetBlockerENUM.CREDITS } });
    });
  });

  describe('extendCredits — the heartbeat call (R4 item 1)', () => {
    it('passes the status through on a successful slide', async () => {
      const { gate, tokenSvc } = makeGate();
      tokenSvc.extendCredits.mockResolvedValue({ extended: true, status: 'extended', expiresAt: '2026-07-26T12:15:00.000Z' });

      await expect(gate.extendCredits(ORG, RES_ID)).resolves.toBe('extended');
    });

    it.each(['expired', 'noop'] as const)('surfaces %s so the holder can stop heartbeating a dead hold', async (status) => {
      const { gate, tokenSvc } = makeGate();
      tokenSvc.extendCredits.mockResolvedValue({ extended: false, status, expiresAt: null });

      await expect(gate.extendCredits(ORG, RES_ID)).resolves.toBe(status);
    });

    it('reports "unknown" (NOT expired) on a transport failure — a degraded token-svc must not be mistaken for a dead hold', async () => {
      const { gate, tokenSvc } = makeGate();
      tokenSvc.extendCredits.mockRejectedValue(new Error('502'));

      await expect(gate.extendCredits(ORG, RES_ID)).resolves.toBe('unknown');
    });
  });

  describe('consumeCredits — expired means re-gate, never charge (R4 item 2)', () => {
    it('returns "consumed" on the happy path', async () => {
      const { gate, tokenSvc } = makeGate();
      tokenSvc.consumeCredits.mockResolvedValue({ consumed: true, status: 'consumed' });

      await expect(gate.consumeCredits(ORG, RES_ID)).resolves.toBe('consumed');
    });

    it('returns "expired" distinctly from "noop" — the capacity was handed back and may be re-reserved', async () => {
      const { gate, tokenSvc } = makeGate();
      tokenSvc.consumeCredits.mockResolvedValue({ consumed: false, status: 'expired' });
      await expect(gate.consumeCredits(ORG, RES_ID)).resolves.toBe('expired');

      tokenSvc.consumeCredits.mockResolvedValue({ consumed: false, status: 'noop' });
      await expect(gate.consumeCredits(ORG, RES_ID)).resolves.toBe('noop');
    });

    it('returns "unknown" on a transport failure rather than guessing', async () => {
      const { gate, tokenSvc } = makeGate();
      tokenSvc.consumeCredits.mockRejectedValue(new Error('502'));

      await expect(gate.consumeCredits(ORG, RES_ID)).resolves.toBe('unknown');
    });
  });

  describe('releaseCredits', () => {
    it('no-ops on a null id (nothing was held)', async () => {
      const { gate, tokenSvc } = makeGate();
      await gate.releaseCredits(ORG, null);
      expect(tokenSvc.releaseCredits).not.toHaveBeenCalled();
    });

    it('releases the hold and threads an AbortSignal through (svc-09-F3 / F1 — the release is now 2s-capped like every other call)', async () => {
      const { gate, tokenSvc } = makeGate();
      tokenSvc.releaseCredits.mockResolvedValue({ released: true, status: 'released' });

      await expect(gate.releaseCredits(ORG, RES_ID)).resolves.toBeUndefined();
      expect(tokenSvc.releaseCredits).toHaveBeenCalledWith(ORG, RES_ID, expect.any(AbortSignal));
    });

    it('swallows a failed release — the hold lapses via its TTL and must never surface to the user', async () => {
      const { gate, tokenSvc } = makeGate();
      tokenSvc.releaseCredits.mockRejectedValue(new Error('502'));

      await expect(gate.releaseCredits(ORG, RES_ID)).resolves.toBeUndefined();
      expect(tokenSvc.releaseCredits).toHaveBeenCalledWith(ORG, RES_ID, expect.any(AbortSignal));
    });
  });
});
