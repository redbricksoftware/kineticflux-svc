import { HttpException, HttpStatus } from '@nestjs/common';

/**
 * The wire code for a degradation refusal. Deliberately NOT `BUDGET_EXCEEDED`.
 *
 * Conflating the two generates exactly the wrong support ticket: a user told
 * "you're out of credits" during a token-svc outage will go and check a credit
 * balance that is fine, and the org will be billed a support interaction for our
 * downtime. The two denials also want opposite user actions — an over-cap denial
 * means "buy credits or wait for the period to roll", a degradation denial means
 * "retry in a moment".
 */
export const BUDGET_CHECK_UNAVAILABLE_CODE = 'BUDGET_CHECK_UNAVAILABLE';

/**
 * SVC-SEC-054 ruling #18 (bryced, 2026-08-03) — thrown when the credit gate
 * could not reach a token-svc verdict AND the caller admits new work
 * (`onDegraded: 'deny'`).
 *
 * 503, not 422: nothing about the ORG is wrong. This is our billing dependency
 * being unreachable, which is a server-side, transient, retryable condition —
 * and 503 is what makes retry semantics correct for every intermediary. A 422
 * would tell clients the request itself was unacceptable and must be changed,
 * which is false and unretryable.
 *
 * NOT a subclass of `BudgetExceededException`, on purpose. Two live call sites
 * branch on `instanceof BudgetExceededException` to mean "the org genuinely may
 * not proceed" (`AssistService`'s in-stream block, `DiagnosisEligibilityService`
 * gate 11). If this inherited from it, a billing OUTAGE would be silently
 * reported to users as their own credit exhaustion — the precise confusion the
 * ruling asked us to avoid.
 */
export class BudgetGateUnavailableException extends HttpException {
  /**
   * Which token-svc round-trip degraded (`credit_check` | `credit_reserve` |
   * `credit_peg`). Carried as a field rather than in the response body: it is
   * for our logs and for tests, and internal op names have no meaning to a
   * client.
   */
  readonly op: string;

  constructor(op: string) {
    super(
      {
        code: BUDGET_CHECK_UNAVAILABLE_CODE,
        message: 'Billing service is temporarily unavailable — your credit balance could not be checked. Please try again in a moment.',
        statusCode: HttpStatus.SERVICE_UNAVAILABLE,
      },
      HttpStatus.SERVICE_UNAVAILABLE,
    );
    this.op = op;
  }
}
