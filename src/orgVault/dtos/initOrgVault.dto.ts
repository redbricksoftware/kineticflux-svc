import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsOptional, IsString, MaxLength, MinLength, ValidateNested } from 'class-validator';
import { RecoveryShareConfigDTO } from './recoveryShareConfig.dto';

export class InitOrgVaultDTO {
  @ApiPropertyOptional({
    description:
      'Organization-provided token to derive the vault encryption key. Must be 32–512 characters. ' +
      'If omitted, a cryptographically random token is generated and returned once.',
    minLength: 32,
    maxLength: 512,
  })
  @IsOptional()
  @IsString()
  @MinLength(32)
  @MaxLength(512)
  orgToken?: string;

  @ApiPropertyOptional({
    description: 'Optional Shamir secret sharing configuration for recovery share generation.',
    type: RecoveryShareConfigDTO,
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => RecoveryShareConfigDTO)
  recovery?: RecoveryShareConfigDTO;
}
