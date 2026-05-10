import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsArray, IsOptional, IsString, ArrayMinSize, ArrayMaxSize, MaxLength, MinLength } from 'class-validator';

export class RecoverOrgVaultDTO {
  @ApiProperty({
    description: 'Shamir recovery shares (minimum threshold shares required).',
    type: [String],
    minItems: 2,
    maxItems: 20,
  })
  @IsArray()
  @ArrayMinSize(2)
  @ArrayMaxSize(20)
  @IsString({ each: true })
  shares: string[];

  @ApiPropertyOptional({
    description:
      'New org token to set after successful recovery. If omitted, a cryptographically random token is generated and returned once.',
    minLength: 32,
    maxLength: 512,
  })
  @IsOptional()
  @IsString()
  @MinLength(32)
  @MaxLength(512)
  newToken?: string;
}
