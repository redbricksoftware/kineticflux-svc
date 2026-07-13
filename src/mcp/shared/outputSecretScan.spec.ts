import { deepScanForbiddenKeys } from './outputSecretScan.js';

// Pinned to the ACTUAL sets moved from mcp-tool-dispatcher.service.ts:
//   FORBIDDEN_OUTPUT_KEYS = ['value', 'secret', 'plaintext', 'password', 'token',
//     'apiKey', 'credential', 'bearer', 'accessToken']
//   DESCRIPTOR_KEY_EXEMPTIONS = ['key', 'fieldKey']
describe('deepScanForbiddenKeys', () => {
  it('flags a forbidden key nested in the payload (isSensitiveKey segment match)', () => {
    expect(deepScanForbiddenKeys({ a: { clientSecret: 'x' } })).toBe('clientSecret');
  });

  it('returns null for clean output', () => {
    expect(deepScanForbiddenKeys({ worker: { name: 'Ada', id: 1 } })).toBeNull();
  });

  it('flags an exact-case member of FORBIDDEN_OUTPUT_KEYS', () => {
    expect(deepScanForbiddenKeys({ secret: 'shh' })).toBe('secret');
  });

  it('flags "apiKey" (FORBIDDEN_OUTPUT_KEYS member)', () => {
    expect(deepScanForbiddenKeys({ config: { apiKey: 'shh' } })).toBe('apiKey');
  });

  it('flags "accessToken" (FORBIDDEN_OUTPUT_KEYS member)', () => {
    expect(deepScanForbiddenKeys({ accessToken: 'shh' })).toBe('accessToken');
  });

  it('does NOT flag "key" — carved out by DESCRIPTOR_KEY_EXEMPTIONS', () => {
    expect(deepScanForbiddenKeys({ field: { key: 'apiKey', label: 'API Key' } })).toBeNull();
  });

  it('does NOT flag "fieldKey" — carved out by DESCRIPTOR_KEY_EXEMPTIONS', () => {
    expect(deepScanForbiddenKeys({ requiredWhen: { fieldKey: 'authMode' } })).toBeNull();
  });

  it('flags a forbidden key nested inside an array', () => {
    expect(deepScanForbiddenKeys({ items: [{ ok: true }, { password: 'x' }] })).toBe('password');
  });

  it('flags a secret-shaped LEAF VALUE even under a non-sensitive key name', () => {
    // looksLikeSecret matches the Anthropic key-prefix pattern regardless of key name.
    expect(deepScanForbiddenKeys({ result: 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789' })).toBe('<secret-shaped value>');
  });

  it('is cycle-safe (self-referencing object does not infinite-loop)', () => {
    const cyclic: Record<string, unknown> = { name: 'ok' };
    cyclic.self = cyclic;
    expect(deepScanForbiddenKeys(cyclic)).toBeNull();
  });
});
