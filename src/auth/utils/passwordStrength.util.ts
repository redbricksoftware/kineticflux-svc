import { BadRequestException } from '@nestjs/common';
import { ZxcvbnFactory } from '@zxcvbn-ts/core';
import zxcvbnCommonPackage from '@zxcvbn-ts/language-common';
import zxcvbnEnPackage from '@zxcvbn-ts/language-en';

// Configure zxcvbn once at module load time. @zxcvbn-ts v4 replaced the v3
// zxcvbnOptions.setOptions() + zxcvbn() singleton with a class-based factory;
// options move to the constructor and evaluation is instance.check(). Scoring
// algorithm + ZxcvbnResult.score semantics are unchanged.
const zxcvbnInstance = new ZxcvbnFactory({
  translations: zxcvbnEnPackage.translations,
  graphs: zxcvbnCommonPackage.adjacencyGraphs,
  dictionary: {
    ...zxcvbnCommonPackage.dictionary,
    ...zxcvbnEnPackage.dictionary,
  },
});

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MIN_ZXCVBN_SCORE = 3;

const TOO_WEAK = {
  code: 'PASSWORD_TOO_WEAK',
  message: 'Password must be at least 12 characters and not easily guessable (zxcvbn score >= 3). Try a longer passphrase of unrelated words.',
};

/**
 * Asserts that `password` meets the account password policy (audit svc-findings
 * MEDIUM-4 / R-6.3):
 * - Length >= 12 characters (OWASP ASVS 2.1.1).
 * - zxcvbn score >= 3 ("safely unguessable": > 10^10 guesses), evaluated only
 *   once length passes.
 *
 * `userInputs` (email / username / display name) are fed to zxcvbn so passwords
 * derived from the user's own identifiers score lower and are rejected.
 *
 * The DTO layer already enforces the length floor via `@MinLength(12)`; this
 * util is the server-authoritative strength gate and re-checks length so it is
 * safe to call independently. Throws `BadRequestException` on failure.
 */
export function assertPasswordStrength(password: string, userInputs: string[] = []): void {
  if (password.length < PASSWORD_MIN_LENGTH) {
    throw new BadRequestException(TOO_WEAK);
  }

  const sanitizedInputs = userInputs.filter((v): v is string => typeof v === 'string' && v.length > 0);
  const result = zxcvbnInstance.check(password, sanitizedInputs);
  if (result.score < PASSWORD_MIN_ZXCVBN_SCORE) {
    throw new BadRequestException(TOO_WEAK);
  }
}
