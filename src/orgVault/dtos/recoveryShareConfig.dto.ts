import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsArray, IsInt, IsOptional, IsString, Max, Min, ArrayMaxSize } from 'class-validator';

export class RecoveryShareConfigDTO {
  @ApiProperty({
    description: 'Minimum shares required for recovery (threshold m in Shamir secret sharing).',
    minimum: 2,
    maximum: 20,
    example: 3,
  })
  @IsInt()
  @Min(2)
  @Max(20)
  threshold!: number;

  @ApiProperty({
    description: 'Total number of shares to generate (n in Shamir secret sharing). Must be >= threshold.',
    minimum: 2,
    maximum: 20,
    example: 5,
  })
  @IsInt()
  @Min(2)
  @Max(20)
  totalShares!: number;

  @ApiPropertyOptional({
    description: 'Human-readable hints identifying share holders. Length must equal totalShares if supplied.',
    type: [String],
    maxItems: 20,
    example: ['cto@example.com', 'ops-lead@example.com', 'security@example.com'],
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  holderHints?: string[];
}
