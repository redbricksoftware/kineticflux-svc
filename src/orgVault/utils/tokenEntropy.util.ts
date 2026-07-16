import { BadRequestException } from '@nestjs/common';
import { ZxcvbnFactory } from '@zxcvbn-ts/core';
import zxcvbnCommonPackage from '@zxcvbn-ts/language-common';
import zxcvbnEnPackage from '@zxcvbn-ts/language-en';

// Configure zxcvbn once at module load time. @zxcvbn-ts v4: class-based factory
// replaces the v3 zxcvbnOptions.setOptions() + zxcvbn() singleton (scoring +
// ZxcvbnResult.score semantics unchanged).
const zxcvbnInstance = new ZxcvbnFactory({
  translations: zxcvbnEnPackage.translations,
  graphs: zxcvbnCommonPackage.adjacencyGraphs,
  dictionary: {
    ...zxcvbnCommonPackage.dictionary,
    ...zxcvbnEnPackage.dictionary,
  },
});

const ERROR_MESSAGE = 'Organization vault token must be at least 32 characters and pass entropy check (zxcvbn score >= 4).';

/**
 * Maximum token length scored by this utility.
 *
 * svc-22-F7: zxcvbn's runtime is superlinear in input length.  Every public
 * caller already enforces `@MaxLength(512)` on the DTO, but this primitive
 * adds its own guard so it is self-defending regardless of the call site.
 * Tokens longer than this cap are rejected (belt-and-braces; platform-generated
 * tokens are ~44 chars and never approach the limit).
 */
const MAX_TOKEN_LENGTH = 512;

/**
 * Asserts that `token` meets the minimum entropy requirements for a T_org value per spec §11.2:
 * - Length >= 32 characters and <= MAX_TOKEN_LENGTH.
 * - zxcvbn score >= 4 (only evaluated when length passes).
 *
 * Throws `BadRequestException` if either check fails.
 * Validation is intentionally strict — T_org is the outermost cryptographic defence;
 * platform-generated tokens (base58 of 32 random bytes) always pass both checks.
 */
export function assertOrgTokenEntropy(token: string): void {
  if (token.length < 32 || token.length > MAX_TOKEN_LENGTH) {
    throw new BadRequestException(ERROR_MESSAGE);
  }

  const result = zxcvbnInstance.check(token);
  if (result.score < 4) {
    throw new BadRequestException(ERROR_MESSAGE);
  }
}
