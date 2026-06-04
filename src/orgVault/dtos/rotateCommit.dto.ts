import { ApiProperty } from '@nestjs/swagger';
import { IsString, MaxLength, MinLength } from 'class-validator';

/**
 * Body for `POST /vault/rotate/commit` — the second half of the two-phase
 * Rotate (bug #34 + #36). The user supplies BOTH the original currentToken
 * and the newToken returned by `preview`, proving they saved both before
 * the irreversible rewrap + share-metadata replacement runs.
 *
 * Shape matches `ResumeRotateOrgVaultDTO` intentionally — commit and resume
 * share the same "user can prove they hold both tokens" contract.
 */
export class RotateCommitDTO {
  @ApiProperty({
    description: 'Current org token (the one that was active when preview ran).',
    minLength: 32,
    maxLength: 512,
  })
  @IsString()
  @MinLength(32)
  @MaxLength(512)
  currentToken!: string;

  @ApiProperty({
    description: 'New org token returned by /vault/rotate/preview. Must match the persisted pending canary.',
    minLength: 32,
    maxLength: 512,
  })
  @IsString()
  @MinLength(32)
  @MaxLength(512)
  newToken!: string;
}
