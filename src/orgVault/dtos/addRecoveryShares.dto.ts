import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsArray, IsInt, IsOptional, IsString, Max, Min, MaxLength, MinLength, ArrayMaxSize } from 'class-validator';

export class AddRecoverySharesDTO {
  @ApiProperty({
    description: 'Current org token — proves possession of T_org.',
    minLength: 32,
    maxLength: 512,
  })
  @IsString()
  @MinLength(32)
  @MaxLength(512)
  orgToken!: string;

  @ApiProperty({
    description: 'Minimum shares required for recovery (Shamir threshold m).',
    minimum: 2,
    maximum: 10,
    example: 3,
  })
  @IsInt()
  @Min(2)
  @Max(10)
  threshold!: number;

  @ApiProperty({
    description: 'Total number of shares to generate (Shamir n). Must be >= threshold.',
    minimum: 3,
    maximum: 10,
    example: 5,
  })
  @IsInt()
  @Min(3)
  @Max(10)
  totalShares!: number;

  @ApiPropertyOptional({
    description: 'Human-readable hints identifying share holders. Length must equal totalShares if supplied.',
    type: [String],
    maxItems: 10,
    example: ['cto@example.com', 'ops@example.com', 'security@example.com'],
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  holderHints?: string[];
}
