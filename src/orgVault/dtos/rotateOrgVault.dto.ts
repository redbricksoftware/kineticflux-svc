import { ApiProperty } from '@nestjs/swagger';
import { IsString, MaxLength, MinLength } from 'class-validator';

export class RotateOrgVaultDTO {
  @ApiProperty({
    description: 'Current org token used to unlock the vault before rotation.',
    minLength: 32,
    maxLength: 512,
  })
  @IsString()
  @MinLength(32)
  @MaxLength(512)
  currentToken!: string;
}
