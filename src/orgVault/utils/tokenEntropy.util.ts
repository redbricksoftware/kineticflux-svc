import { BadRequestException } from '@nestjs/common';
import { zxcvbn, zxcvbnOptions } from '@zxcvbn-ts/core';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const zxcvbnCommonPackage = require('@zxcvbn-ts/language-common');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const zxcvbnEnPackage = require('@zxcvbn-ts/language-en');

// Configure zxcvbn once at module load time
zxcvbnOptions.setOptions({
  translations: zxcvbnEnPackage.translations,
  graphs: zxcvbnCommonPackage.adjacencyGraphs,
  dictionary: {
    ...zxcvbnCommonPackage.dictionary,
    ...zxcvbnEnPackage.dictionary,
  },
});

const ERROR_MESSAGE =
  'Organization vault token must be at least 32 characters and pass entropy check (zxcvbn score >= 4).';

/**
 * Asserts that `token` meets the minimum entropy requirements for a T_org value per spec §11.2:
 * - Length >= 32 characters.
 * - zxcvbn score >= 4 (only evaluated when length passes).
 *
 * Throws `BadRequestException` if either check fails.
 * Validation is intentionally strict — T_org is the outermost cryptographic defence;
 * platform-generated tokens (base58 of 32 random bytes) always pass both checks.
 */
export function assertOrgTokenEntropy(token: string): void {
  if (token.length < 32) {
    throw new BadRequestException(ERROR_MESSAGE);
  }

  const result = zxcvbn(token);
  if (result.score < 4) {
    throw new BadRequestException(ERROR_MESSAGE);
  }
}
