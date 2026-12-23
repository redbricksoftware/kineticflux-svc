import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsUUID, Max, Min } from 'class-validator';

export class ListUnresolvedDroppedUsageDTO {
  @ApiPropertyOptional({ type: Number, minimum: 1, maximum: 200, default: 50 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit: number = 50;

  @ApiPropertyOptional({ type: String, format: 'uuid', description: '`nextCursor` of the page before.' })
  @IsOptional()
  @IsUUID()
  cursor?: string;

  @ApiPropertyOptional({ type: String, format: 'uuid' })
  @IsOptional()
  @IsUUID()
  orgId?: string;
}

/** A usage submission that token-svc did not take. */
export class UnresolvedDroppedUsageDTO {
  @ApiProperty({ type: String, format: 'uuid', description: 'For `POST admin/metering/dropped-usage/{id}/replay`.' }) id!: string;
  @ApiProperty({ type: String, format: 'uuid' }) organizationId!: string;
  @ApiProperty({ type: String, format: 'uuid' }) flowRunId!: string;
  @ApiProperty({ type: String }) vertexId!: string;
  @ApiProperty({ type: String }) reason!: string;
  @ApiProperty({ type: Boolean, description: 'Otherwise a replay is refused (422): fields are missing, or it is the sum of several calls (reason retry_age_out_unreplayable).' }) replayable!: boolean;
  @ApiProperty({ type: [String], description: 'What the stored submission lacks for a replay.' }) missingFields!: string[];
  @ApiProperty({ type: String, nullable: true }) idempotencyKey!: string | null;
  @ApiProperty({ type: String, nullable: true }) model!: string | null;
  @ApiProperty({ type: String, nullable: true }) connectorSlug!: string | null;
  @ApiProperty({ type: Number }) inputTokens!: number;
  @ApiProperty({ type: Number }) outputTokens!: number;
  @ApiProperty({ type: Number }) cacheCreationTokens!: number;
  @ApiProperty({ type: Number }) cacheReadTokens!: number;
  @ApiProperty({ type: String, format: 'date-time' }) occurredAt!: string;
  @ApiProperty({ type: String, format: 'date-time' }) createdAt!: string;
}

export class UnresolvedDroppedUsagePageDTO {
  @ApiProperty({ type: [UnresolvedDroppedUsageDTO] }) items!: UnresolvedDroppedUsageDTO[];
  @ApiProperty({ type: String, nullable: true }) nextCursor!: string | null;
}
