import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsOptional, ValidateNested } from 'class-validator';
import { RecoveryShareConfigDTO } from './recoveryShareConfig.dto.js';

export class InitOrgVaultDTO {
  @ApiPropertyOptional({
    description: 'Optional Shamir secret sharing configuration for recovery share generation.',
    type: RecoveryShareConfigDTO,
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => RecoveryShareConfigDTO)
  recovery?: RecoveryShareConfigDTO;
}
