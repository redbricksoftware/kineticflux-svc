import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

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

/** GET /v1/admin/credit/peg — currently-effective peg only (no row metadata). */
export class CreditPegCurrentDTO {
  @ApiProperty({ type: String, description: 'USD value of one credit, in micro-cents (non-negative integer string).' })
  creditValueMicroCents!: string;
}
