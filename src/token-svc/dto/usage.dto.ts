import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsUUID } from 'class-validator';
import { PostAdminUsageDTO } from '@kineticflux/shared-dto/token-svc/index';

/**
 * WS-D/R4 — svc's mirror of the two reservation handles token-svc accepts on
 * its usage POST (`POST /v1/admin/usage`, `POST /v1/usage`).
 *
 * token-svc declares these on its OWN `PostAdminUsageDto`/`PostUsageDto`
 * subclasses rather than in shared-dto, deliberately: they are recording
 * INSTRUCTIONS ("net this charge against that hold"), not part of the usage
 * event — its controller destructures them off the body before the service sees
 * an event, and they never reach the `usage_events` row. This class mirrors
 * that choice so svc's wire-contract test validates against the same field set
 * token-svc whitelists. Validating a body carrying these against the bare
 * shared-dto `PostAdminUsageDTO` would (correctly) fail `forbidNonWhitelisted`
 * — which is exactly what would happen on the wire if the fields were sent to a
 * token-svc that did not declare them.
 *
 * Both are consumed inside token-svc's usage transaction:
 *  - `budgetReservationId` → `BudgetReservationService.consume` (TOK-BUG-007):
 *    decrements `usage_rollups.reserved_cents` BEFORE the cutoff gate in the
 *    same transaction re-evaluates, so the hold and the charge it was reserving
 *    for are not counted twice against the cap.
 *  - `creditReservationId` → `CreditReservationService.consumeIn` (TOK-BUG-038):
 *    the same netting in the credit ledger.
 *
 * Both are no-ops if the named hold is absent or no longer `held`, and token-svc
 * DISCARDS both consume results — **a usage POST can never tell svc that a hold
 * had already expired**. Callers that need that distinction must heartbeat
 * (`BudgetGate.extendCredits` / `CreditHoldHeartbeat`) or settle explicitly via
 * `BudgetGate.consumeCredits`.
 */
export class PostAdminUsageWithHoldsDTO extends PostAdminUsageDTO {
  @ApiPropertyOptional({ type: String, format: 'uuid', description: 'Budget reservation to net this charge against, inside token-svc’s usage transaction.' })
  @IsOptional()
  @IsUUID()
  budgetReservationId?: string;

  @ApiPropertyOptional({ type: String, format: 'uuid', description: 'Credit reservation to net this charge against, inside token-svc’s usage transaction.' })
  @IsOptional()
  @IsUUID()
  creditReservationId?: string;
}
