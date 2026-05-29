import { generatePlatformOrgToken } from './tokenGenerator.util.js';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const bs58Module = require('bs58');
const bs58 = bs58Module.default ?? bs58Module;

describe('generatePlatformOrgToken', () => {
  it('returns a string', () => {
    const token = generatePlatformOrgToken();
    expect(typeof token).toBe('string');
  });

  it('length is between 43 and 45 characters (base58 of 32 random bytes)', () => {
    // Base58 of 32 bytes is typically 43-44 chars; allow 43-45 for edge cases
    const token = generatePlatformOrgToken();
    expect(token.length).toBeGreaterThanOrEqual(43);
    expect(token.length).toBeLessThanOrEqual(45);
  });

  it('two calls produce different outputs', () => {
    const t1 = generatePlatformOrgToken();
    const t2 = generatePlatformOrgToken();
    expect(t1).not.toBe(t2);
  });

  it('output is valid base58 (decodes back to 32 bytes)', () => {
    const token = generatePlatformOrgToken();
    const decoded = bs58.decode(token);
    expect(decoded.length).toBe(32);
  });
});
