import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsEnum,
  IsInt,
  IsOptional,
  IsUUID,
  Max,
  Min,
} from 'class-validator';
import { RunStatusENUM } from '@integrationbuilder/shared-dto';

const toBool = ({ value }: { value: unknown }): boolean | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') return value.toLowerCase() === 'true';
  return undefined;
};

export class ListRunsQueryDTO {
  @ApiPropertyOptional({ description: 'Filter by flow ID', format: 'uuid' })
  @IsUUID()
  @IsOptional()
  flowId?: string;

  @ApiPropertyOptional({ enum: RunStatusENUM, description: 'Filter by status' })
  @IsEnum(RunStatusENUM)
  @IsOptional()
  status?: RunStatusENUM;

  @ApiPropertyOptional({
    description:
      "When true and status='FAILED', return only retry-exhausted rows (attempt >= maxRetries). Useful as the DLQ view.",
  })
  @Transform(toBool)
  @IsBoolean()
  @IsOptional()
  exhausted?: boolean;

  @ApiPropertyOptional({
    description: 'Max rows to return (1..200)',
    example: 50,
  })
  @Transform(({ value }) =>
    value === undefined || value === null ? undefined : Number(value),
  )
  @IsInt()
  @Min(1)
  @Max(200)
  @IsOptional()
  limit?: number;

  @ApiPropertyOptional({ description: 'Offset for pagination', example: 0 })
  @Transform(({ value }) =>
    value === undefined || value === null ? undefined : Number(value),
  )
  @IsInt()
  @Min(0)
  @IsOptional()
  offset?: number;
}
