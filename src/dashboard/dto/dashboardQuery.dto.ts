import { ApiPropertyOptional } from '@nestjs/swagger';
import { TimeRangeENUM } from '@kineticflux/shared-dto';
import { IsEnum, IsInt, IsOptional, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';

/**
 * Common time-range query string for dashboard endpoints. Defaults to
 * LAST_24H per spec §2.
 */
export class DashboardRangeQueryDTO {
  @ApiPropertyOptional({ enum: TimeRangeENUM, enumName: 'TimeRangeENUM', description: 'Time range for the aggregation. Defaults to LAST_24H.', example: TimeRangeENUM.LAST_24H })
  @IsOptional()
  @IsEnum(TimeRangeENUM)
  range?: TimeRangeENUM;
}

/**
 * Top-flows endpoint adds an optional `limit` (capped at 50).
 */
export class TopFlowsQueryDTO extends DashboardRangeQueryDTO {
  @ApiPropertyOptional({ description: 'Max rows to return. Defaults to 10. Capped at 50.', example: 10, type: Number })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number;
}
