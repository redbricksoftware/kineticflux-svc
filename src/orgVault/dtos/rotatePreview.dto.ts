import { ApiProperty } from '@nestjs/swagger';
import { IsString, MaxLength, MinLength } from 'class-validator';

/**
 * Body for `POST /vault/rotate/preview` — the first half of the two-phase
 * Rotate (bug #34 + #36). Same shape as the legacy `RotateOrgVaultDTO`, but
 * the response includes the freshly re-split recovery shares so the user
 * can save the full set of new secrets BEFORE any irreversible rewrap runs.
 */
export class RotatePreviewDTO {
  @ApiProperty({
    description: 'Current org token used to unlock the vault before previewing the rotation.',
    minLength: 32,
    maxLength: 512,
  })
  @IsString()
  @MinLength(32)
  @MaxLength(512)
  currentToken!: string;
}
