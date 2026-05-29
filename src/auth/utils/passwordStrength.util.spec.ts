import { BadRequestException } from '@nestjs/common';
import { assertPasswordStrength } from './passwordStrength.util.js';

describe('assertPasswordStrength (svc-findings MEDIUM-4 / R-6.3)', () => {
  it('accepts a long, high-entropy passphrase', () => {
    expect(() => assertPasswordStrength('correct-horse-battery-staple-92')).not.toThrow();
  });

  it('rejects a password shorter than 12 characters even if otherwise random', () => {
    expect(() => assertPasswordStrength('aB3$xZ9!')).toThrow(BadRequestException);
  });

  it('rejects a 12+ char but trivially guessable password (low zxcvbn score)', () => {
    expect(() => assertPasswordStrength('password1234')).toThrow(BadRequestException);
    expect(() => assertPasswordStrength('aaaaaaaaaaaa')).toThrow(BadRequestException);
  });

  it('rejects a password that is the user’s own identifier (userInputs penalty)', () => {
    // zxcvbn scores an exact userInput match as 0, so feeding the email/name in
    // ensures a password equal to one of them is rejected.
    expect(() => assertPasswordStrength('jane@acme.com', ['jane@acme.com', 'Jane Acme'])).toThrow(
      BadRequestException,
    );
  });

  it('tolerates empty / non-string userInputs without throwing on the input list itself', () => {
    expect(() => assertPasswordStrength('correct-horse-battery-staple-92', ['', undefined as unknown as string])).not.toThrow();
  });
});
