import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsNotEmpty, IsString, Matches, MaxLength } from 'class-validator';

/**
 * Task 17b — response shape for POST /v1/admin/credit/peg (and, minus id/effectiveFrom/
 * createdBy/createdAt, the read-only shape returned by GET). Mirrors token-svc's raw
 * `CreditPricing` entity (bigint stringified at the wire boundary by
 * AdminCreditPricingController#setPeg) rather than a purpose-built shared-dto contract —
 * token-svc has no SetPegDTO response type in shared-dto (out of scope for this proxy task).
 */
export class CreditPegRowDTO {
  @ApiProperty({ type: String, format: 'uuid' })
  id!: string;

  @ApiProperty({ type: String, description: 'USD value of one credit, in micro-cents (non-negative integer string).' })
  creditValueMicroCents!: string;

  @ApiProperty({ type: String, format: 'date-time' })
  effectiveFrom!: string;

  @ApiPropertyOptional({ type: String, nullable: true })
  createdBy!: string | null;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: string;
}

/**
 * WS-D/R4 — the blocker vocabulary token-svc's credit **reserve** path can
 * return on `canProceed:false`.
 *
 * This is a svc-local mirror of token-svc's own `CreditReserveBlockerENUM`, and
 * it is deliberately NOT `TokenBudgetBlockerENUM` from shared-dto:
 *
 *  - `CREDITS` and `BILLING` are byte-identical to the shared enum's members, so
 *    a caller that only understood those two is unaffected;
 *  - the three `IDEMPOTENCY_*` / `STALE_PERIOD` members exist ONLY on
 *    `POST .../credit/reserve`. `credit/check`, `budget/check` and
 *    `budget/reserve` cannot emit them, which is why the shared enum does not
 *    carry them and why `BudgetGate.assertCreditsAvailable` does not handle them.
 *
 * token-svc keeps its copy local (the DTO it types is token-svc-owned), so svc
 * mirrors rather than promotes. Treat the WIRE value as an open string set —
 * `BudgetGate.reserveCredits` handles an unrecognized member explicitly rather
 * than assuming exhaustiveness.
 */
export enum CreditReserveBlockerENUM {
  /** Allotment (plus any postpaid overage cap) would be exceeded by this hold. */
  CREDITS = 'CREDITS',
  /** Subscription inactive — outranks the credit arithmetic. */
  BILLING = 'BILLING',
  /** A hold already exists under this (org, idempotencyKey) and is no longer `held`. */
  IDEMPOTENCY_REPLAYED = 'IDEMPOTENCY_REPLAYED',
  /** Same (org, idempotencyKey), different amount — the key is not unique per unit of work. */
  IDEMPOTENCY_MISMATCH = 'IDEMPOTENCY_MISMATCH',
  /** The matched hold belongs to a previous billing period — token-svc's reaper is not running. */
  STALE_PERIOD = 'STALE_PERIOD',
}

/** GET /v1/admin/credit/peg — currently-effective peg only (no row metadata). */
export class CreditPegCurrentDTO {
  @ApiProperty({ type: String, description: 'USD value of one credit, in micro-cents (non-negative integer string).' })
  creditValueMicroCents!: string;
}

/**
 * FLUX-UX-3 C2 (T5) — CALLER-FACING request body for
 * POST admin/token-svc/orgs/:id/credit/grants. Deliberately narrower than
 * token-svc's own CreateCreditGrantDTO: it has NO `actorUserId` field. The
 * proxy controller (AdminTokenSvcController.issueCreditGrant) derives the
 * acting admin from the verified JWT (`@CurrentUser()`) and threads it into
 * the forwarded body itself — accepting it here would let a caller spoof the
 * audit trail, and svc's global ValidationPipe (whitelist + forbidNonWhitelisted)
 * would strip an attempted `actorUserId` in the raw JSON body anyway.
 *
 * `amountCredits` allows a leading minus (clawback) — see token-svc's
 * create-credit-grant.dto.ts for the full rationale; this DTO only mirrors the
 * shape so svc 400s on a malformed body before ever calling token-svc.
 */
export class CreateCreditGrantDTO {
  @ApiProperty({ type: 'string', description: 'Whole credits to grant. A negative value is a clawback and is floored at a zero org balance by token-svc.' })
  @Matches(/^-?\d+$/, { message: 'amountCredits must be an integer string, optionally prefixed with -' })
  amountCredits!: string;

  @ApiProperty({ type: 'string', description: 'Why this grant/clawback was made — persisted in the grant row metadata for provenance.' })
  @IsNotEmpty()
  @IsString()
  @MaxLength(1000)
  reason!: string;

  @ApiProperty({ type: 'string', description: 'Caller-supplied dedup key; a retry returns the original grant rather than creating a second one.' })
  @IsNotEmpty()
  @IsString()
  @MaxLength(200)
  idempotencyKey!: string;
}

/** Response shape for POST admin/token-svc/orgs/:id/credit/grants — token-svc's created (or idempotently-replayed) grant row, passed through unchanged. */
export class CreditGrantRowDTO {
  @ApiProperty({ type: String, format: 'uuid' })
  id!: string;

  @ApiProperty({ type: String, format: 'uuid' })
  orgId!: string;

  @ApiProperty({ type: String, description: "Always 'ADJUSTMENT' for grants issued through this endpoint (see K3)." })
  source!: string;

  @ApiProperty({ type: String, description: 'Whole credits (signed integer string).' })
  amountCredits!: string;

  @ApiProperty({ type: String, format: 'date-time' })
  grantedAt!: string;

  @ApiPropertyOptional({ type: String, format: 'date-time', nullable: true })
  expiresAt!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  periodKey!: string | null;

  @ApiProperty({ type: Object })
  metadata!: Record<string, unknown>;

  @ApiPropertyOptional({ type: String, nullable: true })
  idempotencyKey!: string | null;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: string;
}
