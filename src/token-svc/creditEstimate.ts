/**
 * WS-D/R4b — svc-side mirror of how token-svc prices a PLATFORM credit charge,
 * so a pre-flight credit HOLD can be taken for the same amount the charge will
 * later be.
 *
 * token-svc `UsageService.record`, PLATFORM arm (R1, token-svc 4e32e65):
 *
 *   creditsChargedMicro = roundDiv(costCents * MICROS_PER_CENT * MICRO_CREDITS_PER_CREDIT, peg)
 *
 * where `peg` is `credit_pricing.creditValueMicroCents` resolved AT the event's
 * `occurredAt`. The expression is reproduced here rather than approximated:
 * the hold and the charge must be denominated identically or the hold is
 * systematically wrong in one direction, and `creditEstimate.spec.ts` is the
 * contract test that fails when token-svc's formula moves.
 *
 * The INPUT differs, and only the input: token-svc uses the event's actual
 * `costCents`, svc uses a conservative pre-flight estimate of it. That is the
 * nature of a reservation — hold an upper bound, settle the truth.
 *
 * Point-in-time caveat: token-svc resolves the peg at `occurredAt`, svc reads
 * the currently-effective one at reserve time. A peg change landing between
 * reserve and post would make the hold's amount differ from the charge's. That
 * is harmless — the hold is released or consumed as a unit regardless of
 * amount, and a peg is a rare, scheduled pricing action.
 */

/** Micro-cents per cent. token-svc: `money.helpers.MICROS_PER_CENT`. */
export const MICRO_CENTS_PER_CENT = 1_000_000n;
/** Micro-credits per credit. token-svc: `credit.helpers.MICRO_CREDITS_PER_CREDIT`. */
export const MICRO_CREDITS_PER_CREDIT = 1_000_000n;

/**
 * Round-half-UP integer division for non-negative bigints — byte-for-byte the
 * behaviour of token-svc's `credit.helpers.roundDiv`, including its two guards.
 * Note this is half-up, NOT banker's rounding: 2.5 → 3.
 */
export function roundDivHalfUp(numer: bigint, denom: bigint): bigint {
  if (denom <= 0n) throw new Error('roundDivHalfUp denominator must be positive');
  if (numer < 0n) throw new Error('roundDivHalfUp expects non-negative numerator');
  return (numer + denom / 2n) / denom;
}

/**
 * Micro-credits token-svc will charge for a PLATFORM-funded event costing
 * `costCents`, at a peg of `creditValueMicroCents`.
 *
 * Throws on a non-positive peg — token-svc 400s on the same input rather than
 * recording a silent zero-credit charge, and svc should not quietly hold zero
 * either. Callers on the reservation path treat a throw as "cannot price it,
 * take no hold" and fall back to the read-only credit gate.
 */
export function platformCreditsMicroForCostCents(costCents: bigint, creditValueMicroCents: bigint): bigint {
  return roundDivHalfUp(costCents * MICRO_CENTS_PER_CENT * MICRO_CREDITS_PER_CREDIT, creditValueMicroCents);
}
