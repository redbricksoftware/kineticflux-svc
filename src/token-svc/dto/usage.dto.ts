import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsUUID } from 'class-validator';
import { PostAdminUsageDTO } from '@kineticflux/shared-dto/token-svc/index';

/**
 * WS-D/R4 — svc's mirror of the reservation handle token-svc accepts on its
 * usage POST (`POST /v1/admin/usage`, `POST /v1/usage`).
 *
 * token-svc declares it on its OWN `PostAdminUsageDto`/`PostUsageDto`
 * subclasses rather than in shared-dto, deliberately: it is a recording
 * INSTRUCTION ("net this charge against that hold"), not part of the usage
 * event — its controller destructures it off the body before the service sees
 * an event, and it never reaches the `usage_events` row. This class mirrors
 * that choice so svc's wire-contract test validates against the same field set
 * token-svc whitelists. Validating a body carrying it against the bare
 * shared-dto `PostAdminUsageDTO` would (correctly) fail `forbidNonWhitelisted`
 * — which is exactly what would happen on the wire if the field were sent to a
 * token-svc that did not declare it.
 *
 * `creditReservationId` → `CreditReservationService.consumeIn` (TOK-BUG-038),
 * netting the hold against the charge inside token-svc's usage transaction.
 * (Its cents twin `budgetReservationId` died with the cents dimension in
 * FLUX-UX-1 C3 — token-svc no longer declares it, so sending it would now fail
 * `forbidNonWhitelisted` on the wire.)
 *
 * It is a no-op if the named hold is absent or no longer `held` — but the POST
 * now REPORTS which of those it was, as `creditHoldStatus` on the response
 * (token-svc `4b3e49f`; see `RecordUsageAdminResponse`). This comment used to
 * say the opposite ("a usage POST can never tell svc that a hold had already
 * expired") and sent callers who needed the distinction to a separate
 * `BudgetGate.consumeCredits` round-trip; that workaround is retired. The
 * heartbeat (`CreditHoldHeartbeat`) is still the right way to keep a hold ALIVE
 * during the work — it just is not the only way to learn that one died.
 */
export class PostAdminUsageWithHoldsDTO extends PostAdminUsageDTO {
  @ApiPropertyOptional({ type: String, format: 'uuid', description: 'Credit reservation to net this charge against, inside token-svc’s usage transaction.' })
  @IsOptional()
  @IsUUID()
  creditReservationId?: string;
}
