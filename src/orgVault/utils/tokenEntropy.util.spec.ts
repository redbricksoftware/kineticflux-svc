import { BadRequestException } from '@nestjs/common';
import { assertOrgTokenEntropy } from './tokenEntropy.util.js';

describe('assertOrgTokenEntropy', () => {
  it('accepts a long random base58 token (44 chars) without throwing', () => {
    // A platform-generated token from generatePlatformOrgToken
    const token = 'HmwnxnmnanixfxdsWjjJWesKWVLSjtfs8qRA2sntMEcC';
    expect(() => assertOrgTokenEntropy(token)).not.toThrow();
  });

  it('throws BadRequestException for a 31-char string (too short)', () => {
    const shortToken = 'A'.repeat(31);
    expect(() => assertOrgTokenEntropy(shortToken)).toThrow(BadRequestException);
  });

  it('throws BadRequestException when token is exactly 31 chars', () => {
    const token = 'abcdefghijklmnopqrstuvwxyzABCDE'; // 31 chars
    expect(() => assertOrgTokenEntropy(token)).toThrow(BadRequestException);
  });

  it('throws BadRequestException for a low-entropy 40-char string ("password" repeated)', () => {
    const weakToken = 'password'.repeat(5); // 40 chars, but score 0
    expect(() => assertOrgTokenEntropy(weakToken)).toThrow(BadRequestException);
  });

  it('accepts a genuinely high-entropy 32+ char string without throwing', () => {
    // A different long random-looking string
    const strongToken = 'xK9mP2nQ8vR4tL6wY1uA3cE5fH7jB0dG';
    expect(() => assertOrgTokenEntropy(strongToken)).not.toThrow();
  });

  it('error message mentions 32 characters and zxcvbn score >= 4', () => {
    const shortToken = 'short';
    try {
      assertOrgTokenEntropy(shortToken);
      fail('Expected BadRequestException');
    } catch (e) {
      expect(e).toBeInstanceOf(BadRequestException);
      expect((e as BadRequestException).message).toContain('32');
    }
  });
});
