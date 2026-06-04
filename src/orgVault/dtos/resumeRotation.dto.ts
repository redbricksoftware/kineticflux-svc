import { ApiProperty } from '@nestjs/swagger';
import { IsString, MaxLength, MinLength } from 'class-validator';

export class ResumeRotateOrgVaultDTO {
  @ApiProperty({
    description: 'Current org token (the one that was active when rotation began).',
    minLength: 32,
    maxLength: 512,
  })
  @IsString()
  @MinLength(32)
  @MaxLength(512)
  currentToken!: string;

  @ApiProperty({
    description: 'New org token to complete the in-progress rotation.',
    minLength: 32,
    maxLength: 512,
  })
  @IsString()
  @MinLength(32)
  @MaxLength(512)
  newToken!: string;
}
