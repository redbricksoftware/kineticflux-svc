import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

/** Send at least one of the two. */
export class ResumeRotateOrgVaultDTO {
  @ApiPropertyOptional({
    description: 'Org token that was active when the rotation began. Enough on its own, unless the rotation began before svc recorded the new token.',
    minLength: 32,
    maxLength: 512,
  })
  @IsOptional()
  @IsString()
  @MinLength(32)
  @MaxLength(512)
  currentToken?: string;

  @ApiPropertyOptional({
    description: 'New org token of the in-progress rotation. When it is not sent, it is returned as generatedToken.',
    minLength: 32,
    maxLength: 512,
  })
  @IsOptional()
  @IsString()
  @MinLength(32)
  @MaxLength(512)
  newToken?: string;
}
