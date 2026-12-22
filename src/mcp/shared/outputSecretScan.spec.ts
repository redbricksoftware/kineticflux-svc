import { redactForbiddenValues, MCP_OUTPUT_REDACTION_MARKER } from './outputSecretScan.js';

// Pinned to the ACTUAL sets moved from mcp-tool-dispatcher.service.ts:
//   FORBIDDEN_OUTPUT_KEYS = ['value', 'secret', 'plaintext', 'password', 'token',
//     'apiKey', 'credential', 'bearer', 'accessToken']
//   DESCRIPTOR_KEY_EXEMPTIONS = ['key', 'fieldKey']
/** The path of the first value that is withheld. */
const withheld = (value: unknown): string | null => redactForbiddenValues(value).redactions[0]?.path ?? null;

describe('what is withheld', () => {
  it('flags a forbidden key nested in the payload (isSensitiveKey segment match)', () => {
    expect(withheld({ a: { clientSecret: 'x' } })).toBe('a.clientSecret');
  });

  it('returns null for clean output', () => {
    expect(withheld({ worker: { name: 'Ada', id: 1 } })).toBeNull();
  });

  it('flags an exact-case member of FORBIDDEN_OUTPUT_KEYS', () => {
    expect(withheld({ secret: 'shh' })).toBe('secret');
  });

  it('flags "apiKey" (FORBIDDEN_OUTPUT_KEYS member)', () => {
    expect(withheld({ config: { apiKey: 'shh' } })).toBe('config.apiKey');
  });

  it('flags "accessToken" (FORBIDDEN_OUTPUT_KEYS member)', () => {
    expect(withheld({ accessToken: 'shh' })).toBe('accessToken');
  });

  it('does NOT flag "key" — carved out by DESCRIPTOR_KEY_EXEMPTIONS', () => {
    expect(withheld({ field: { key: 'apiKey', label: 'API Key' } })).toBeNull();
  });

  it('does NOT flag "fieldKey" — carved out by DESCRIPTOR_KEY_EXEMPTIONS', () => {
    expect(withheld({ requiredWhen: { fieldKey: 'authMode' } })).toBeNull();
  });

  it('flags a forbidden key nested inside an array', () => {
    expect(withheld({ items: [{ ok: true }, { password: 'x' }] })).toBe('items[1].password');
  });

  it('flags a secret-shaped LEAF VALUE even under a non-sensitive key name', () => {
    // looksLikeSecret matches the Anthropic key-prefix pattern regardless of key name.
    expect(withheld({ result: 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789' })).toBe('result');
  });

  it('lets the cursor of a list pass, but no credential in its place', () => {
    const cursor = Buffer.from(JSON.stringify({ u: '2026-12-22T10:00:00.000Z', id: '3f0c2a4e-6d1b-4c8f-9a57-2e9d1b7c4a10' })).toString('base64');
    expect(withheld({ nextCursor: cursor })).toBeNull();
    expect(withheld({ other: cursor })).toBe('other');
    expect(withheld({ nextCursor: 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789' })).toBe('nextCursor');
  });

  it('is cycle-safe (self-referencing object does not infinite-loop)', () => {
    const cyclic: Record<string, unknown> = { name: 'ok' };
    cyclic.self = cyclic;
    expect(withheld(cyclic)).toBe('self');
  });
});

describe('redactForbiddenValues', () => {
  it('redacts ONLY the offending field and returns the rest intact', () => {
    const { sanitized, redactions } = redactForbiddenValues({ password: 'hunter2', name: 'Ada', id: 7 });
    expect(sanitized).toEqual({ password: MCP_OUTPUT_REDACTION_MARKER, name: 'Ada', id: 7 });
    expect(redactions).toEqual([{ path: 'password', detector: 'key' }]);
  });

  it('uses the exact marker string', () => {
    expect(MCP_OUTPUT_REDACTION_MARKER).toBe('[withheld: value matched secret heuristics]');
  });

  it('redacts a secret-shaped LEAF VALUE under a non-sensitive key (value detector)', () => {
    const { sanitized, redactions } = redactForbiddenValues({ result: 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789' });
    expect(sanitized).toEqual({ result: MCP_OUTPUT_REDACTION_MARKER });
    expect(redactions).toEqual([{ path: 'result', detector: 'value' }]);
  });

  it('redacts the ENTIRE value at a forbidden key without descending into it', () => {
    const { sanitized, redactions } = redactForbiddenValues({ credential: { nested: 'x', deeper: { y: 1 } } });
    expect(sanitized).toEqual({ credential: MCP_OUTPUT_REDACTION_MARKER });
    expect(redactions).toEqual([{ path: 'credential', detector: 'key' }]);
  });

  it('handles mixed payloads: several offending fields redacted, clean fields intact, one redaction each', () => {
    const input = {
      greeting: 'hi Ada',
      count: 3,
      config: { apiKey: 'secret-value', region: 'us-east-1' },
      items: [{ ok: true }, { password: 'x' }],
    };
    const { sanitized, redactions } = redactForbiddenValues(input);
    expect(sanitized).toEqual({
      greeting: 'hi Ada',
      count: 3,
      config: { apiKey: MCP_OUTPUT_REDACTION_MARKER, region: 'us-east-1' },
      items: [{ ok: true }, { password: MCP_OUTPUT_REDACTION_MARKER }],
    });
    expect(redactions).toEqual([
      { path: 'config.apiKey', detector: 'key' },
      { path: 'items[1].password', detector: 'key' },
    ]);
  });

  it('never mutates the input (deep copy; original still carries the real secret)', () => {
    const input = { config: { apiKey: 'super-secret' } };
    const { sanitized } = redactForbiddenValues(input);
    expect(input.config.apiKey).toBe('super-secret');
    expect(sanitized).not.toBe(input);
    expect((sanitized as { config: unknown }).config).not.toBe(input.config);
  });

  it('preserves DESCRIPTOR_KEY_EXEMPTIONS (key/fieldKey never redacted)', () => {
    const input = { field: { key: 'apiKey', label: 'API Key' }, requiredWhen: { fieldKey: 'authMode' } };
    const { sanitized, redactions } = redactForbiddenValues(input);
    expect(sanitized).toEqual(input);
    expect(redactions).toEqual([]);
  });

  it('returns clean output unchanged with no redactions', () => {
    const { sanitized, redactions } = redactForbiddenValues({ worker: { name: 'Ada', id: 1 } });
    expect(sanitized).toEqual({ worker: { name: 'Ada', id: 1 } });
    expect(redactions).toEqual([]);
  });

  it('is cycle-safe: a back-edge is withheld fail-closed, no infinite loop', () => {
    const cyclic: Record<string, unknown> = { name: 'ok' };
    cyclic.self = cyclic;
    const { sanitized, redactions } = redactForbiddenValues(cyclic);
    expect((sanitized as { name: string }).name).toBe('ok');
    expect((sanitized as { self: unknown }).self).toBe(MCP_OUTPUT_REDACTION_MARKER);
    expect(redactions).toEqual([{ path: 'self', detector: 'cycle' }]);
  });
});
