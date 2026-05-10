import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

export class RotateOrgVaultDTO {
  @ApiProperty({
    description: 'Current org token used to unlock the vault before rotation.',
    minLength: 32,
    maxLength: 512,
  })
  @IsString()
  @MinLength(32)
  @MaxLength(512)
  currentToken: string;

  @ApiPropertyOptional({
    description:
      'New org token to replace the current one. If omitted, a cryptographically random token is generated and returned once.',
    minLength: 32,
    maxLength: 512,
  })
  @IsOptional()
  @IsString()
  @MinLength(32)
  @MaxLength(512)
  newToken?: string;
}
