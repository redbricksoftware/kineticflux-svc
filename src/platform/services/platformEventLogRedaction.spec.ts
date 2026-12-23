// svc/src/platform/services/platformEventLogRedaction.spec.ts
import { defaultRedact, applySizeCap, redactEvent, SENSITIVE_KEY, PAYLOAD_MAX_BYTES } from './platformEventLogRedaction.js';

describe('defaultRedact', () => {
  it('strips top-level sensitive keys', () => {
    const out = defaultRedact({ password: 'p', apiKey: 'k', name: 'ok' });
    expect(out).toEqual({ password: '[redacted]', apiKey: '[redacted]', name: 'ok' });
  });

  it('strips sensitive keys recursively', () => {
    const out = defaultRedact({ outer: { token: 't', deep: { hashed_password: 'h', n: 1 } } });
    expect(out).toEqual({ outer: { token: '[redacted]', deep: { hashed_password: '[redacted]', n: 1 } } });
  });

  it('walks arrays', () => {
    const out = defaultRedact([{ password: 'p' }, { ok: 'yes' }]);
    expect(out).toEqual([{ password: '[redacted]' }, { ok: 'yes' }]);
  });

  it('caps depth to prevent runaway cycles', () => {
    interface DeepNode {
      next?: DeepNode;
      value?: string;
    }
    const deep: DeepNode = {};
    let cur = deep;
    for (let i = 0; i < 12; i++) {
      cur.next = {};
      cur = cur.next;
    }
    cur.value = 'leaf';
    const out = defaultRedact(deep);
    // At depth 8 we replace with marker; below depth 8 normal recursion.
    const dump = JSON.stringify(out);
    expect(dump).toContain('[redacted:depth]');
  });

  it('preserves null and primitives', () => {
    expect(defaultRedact(null)).toBeNull();
    expect(defaultRedact(42)).toBe(42);
    expect(defaultRedact('hi')).toBe('hi');
  });

  it('SENSITIVE_KEY regex covers expected variants', () => {
    expect(SENSITIVE_KEY.test('password')).toBe(true);
    expect(SENSITIVE_KEY.test('API_KEY')).toBe(true);
    expect(SENSITIVE_KEY.test('api-key')).toBe(true);
    expect(SENSITIVE_KEY.test('hashedPassword')).toBe(true);
    expect(SENSITIVE_KEY.test('signing_key')).toBe(true);
    expect(SENSITIVE_KEY.test('Authorization')).toBe(true);
    expect(SENSITIVE_KEY.test('bearer')).toBe(true);
    expect(SENSITIVE_KEY.test('username')).toBe(false);
  });

  // svc-28-F2: broader coverage for common secret-bearing field names
  it('SENSITIVE_KEY svc-28-F2: covers privateKey, passphrase, credential, accessKey, pem, cert, mnemonic, clientSecret', () => {
    const hits = ['privateKey', 'private_key', 'passphrase', 'credential', 'credentials', 'accessKey', 'accessKeyId', 'access_key', 'pem', 'cert', 'certificate', 'mnemonic', 'clientSecret', 'client_secret', 'secretKey', 'secret_key'];
    for (const key of hits) {
      expect(SENSITIVE_KEY.test(key)).toBe(true);
    }
    // Safe keys that must NOT be redacted
    const safe = ['username', 'email', 'name', 'status', 'id', 'userId'];
    for (const key of safe) {
      expect(SENSITIVE_KEY.test(key)).toBe(false);
    }
  });

  it('defaultRedact svc-28-F2: redacts privateKey and passphrase fields', () => {
    const out = defaultRedact({ privateKey: '-----BEGIN RSA...', passphrase: 'hunter2', name: 'ok' });
    expect(out).toEqual({ privateKey: '[redacted]', passphrase: '[redacted]', name: 'ok' });
  });

  // ---------------------------------------------------------------------------
  // SVC-XUX-002 — value-aware scan: a secret-SHAPED value under a benign key
  // ---------------------------------------------------------------------------

  it('SVC-XUX-002: redacts a secret-shaped value under a non-sensitive key name (the ASMISC-10 gap)', () => {
    // Matches the ASMISC-10 example exactly: a non-sensitive key (`result`)
    // whose value IS a raw credential (not embedded in free text — this is
    // the shape looksLikeSecret is designed to catch; scrubbing a credential
    // embedded inside a sentence is a separate concern, redactSecretsFromText).
    const out = defaultRedact({ result: 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234567890' });
    expect(out).toEqual({ result: '[redacted]' });
  });

  it('SVC-XUX-002: redacts an AWS access-key-shaped value nested under a benign key', () => {
    const out = defaultRedact({ context: { message: 'AKIAABCDEFGHIJKLMNOP' }, ok: 'fine' });
    expect(out).toEqual({ context: { message: '[redacted]' }, ok: 'fine' });
  });

  it('SVC-XUX-002: redacts a secret-shaped value inside an array element under a benign key', () => {
    const out = defaultRedact([{ note: 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234567890' }, { note: 'just a normal note' }]);
    expect(out).toEqual([{ note: '[redacted]' }, { note: 'just a normal note' }]);
  });

  it('SVC-XUX-002: a top-level string value is scanned too (not just object leaves)', () => {
    expect(defaultRedact('sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234567890')).toBe('[redacted]');
  });

  it('SVC-XUX-002: does not redact ordinary short/low-entropy string values under benign keys', () => {
    const out = defaultRedact({ status: 'OK', message: 'flow completed successfully', count: 3 });
    expect(out).toEqual({ status: 'OK', message: 'flow completed successfully', count: 3 });
  });

  it('SVC-XUX-002: a sensitive KEY still redacts its value even when the value itself is not secret-shaped (key check still applies)', () => {
    const out = defaultRedact({ password: 'p', apiKey: 'k' });
    expect(out).toEqual({ password: '[redacted]', apiKey: '[redacted]' });
  });

  // ---------------------------------------------------------------------------
  // SVC-SEC-181 — embedded-in-prose value scrub (the gap SVC-XUX-002 left open)
  // ---------------------------------------------------------------------------

  it('SVC-SEC-181: scrubs a secret embedded inside a free-text value under a benign key (spaces defeat the whole-string check)', () => {
    const out = defaultRedact({ error: 'auth failed for token sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234567890 retry' }) as { error: string };
    expect(out.error).not.toContain('sk-ant-api03');
    expect(out.error).toContain('[REDACTED]');
    // Surrounding prose is preserved — only the secret core is redacted.
    expect(out.error).toContain('auth failed for token');
  });

  it('SVC-SEC-181: preserves ordinary prose with no embedded secret', () => {
    const out = defaultRedact({ message: 'flow completed after 3 retries' });
    expect(out).toEqual({ message: 'flow completed after 3 retries' });
  });

  it('SVC-SEC-181: the canonical isSensitiveKey union catches a compound key the local regex-only path would (accessToken)', () => {
    const out = defaultRedact({ accessToken: 'whatever-value-here' });
    expect(out).toEqual({ accessToken: '[redacted]' });
  });
});

describe('applySizeCap', () => {
  it('passes through small payloads unchanged', () => {
    const small = { a: 'b' };
    expect(applySizeCap(small)).toEqual(small);
  });

  it('truncates payloads over PAYLOAD_MAX_BYTES', () => {
    const big = { big: 'x'.repeat(PAYLOAD_MAX_BYTES) };
    const out = applySizeCap(big) as { _truncated: boolean; _originalSize: number; _preview: string };
    expect(out._truncated).toBe(true);
    expect(out._originalSize).toBeGreaterThan(PAYLOAD_MAX_BYTES);
    expect(out._preview.length).toBeLessThanOrEqual(1024);
  });
});

describe('redactEvent (composition)', () => {
  it('keeps a date, and tells the size of bytes (svc-087-03)', () => {
    const { payload } = redactEvent('trigger.updated', { nextRunAt: new Date('2026-05-01T10:00:00Z'), never: new Date(NaN), list: [new Date(0)], bytes: Buffer.from('secret'), more: new Uint8Array(3) });
    expect(payload).toEqual({ nextRunAt: '2026-05-01T10:00:00.000Z', never: null, list: ['1970-01-01T00:00:00.000Z'], bytes: '[6 bytes]', more: '[3 bytes]' });
  });

  it('uses per-event redactor when registered', () => {
    const r = redactEvent('assist.message_sent', { body: 'hello world', role: 'user' });
    expect(r.status).toBe('redacted');
    expect(r.payload).toEqual({ length: 'hello world'.length, role: 'user' });
  });

  it('falls back to defaultRedact when no per-event entry', () => {
    const r = redactEvent('unknown.event', { ok: 'fine', password: 'p' });
    expect(r.status).toBe('redacted');
    expect(r.payload).toEqual({ ok: 'fine', password: '[redacted]' });
  });

  it('respects allow-listed unredacted events (run.completed)', () => {
    const r = redactEvent('run.completed', { runId: 'r1', status: 'OK' });
    expect(r.status).toBe('unredacted_safe');
    expect(r.payload).toEqual({ runId: 'r1', status: 'OK' });
  });
});
