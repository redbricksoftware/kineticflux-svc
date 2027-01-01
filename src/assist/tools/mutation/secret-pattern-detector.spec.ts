/**
 * Unit tests for secret-pattern-detector.ts
 *
 * Coverage targets (per wave-4 cluster SW4-1):
 *   svc-06-F3: deepScanForSecret / redactSecretsDeep fail CLOSED (true / SENTINEL) on MAX_DEPTH exceeded
 *   svc-04-F3: redactSecretsDeep redacts EVERY DAG occurrence of a shared object, not just the first
 *   svc-04-F6: deepScanForSecret rejects raw AKIA… / sk_live_… values in credsJson-style objects
 *   Regression: a normal {variableName} / KF_VAR_* reference survives unredacted
 */
import { hideInMessage } from '../../../shared/hideInError.js';
import { deepScanForSecret, redactSecretsDeep, redactSecretsFromText, looksLikeSecret, isSensitiveKey, SECRET_REDACTION_SENTINEL } from './secret-pattern-detector.js';
import { slowness } from '../../../../test/helpers/cpuSeconds.js';

// ---------------------------------------------------------------------------
// looksLikeSecret
// ---------------------------------------------------------------------------
describe('looksLikeSecret', () => {
  it('detects AWS access key', () => expect(looksLikeSecret('AKIAIOSFODNN7EXAMPLE')).toBe(true));
  it('detects Stripe live key', () => expect(looksLikeSecret('sk_' + 'live_abcdefghijklmnopqrstuvwxyz0123456789')).toBe(true));
  it('detects Anthropic key', () => expect(looksLikeSecret('sk-ant-api01-abcdefghijklmnopqrstuvwxyz012345678901234567890123456789')).toBe(true));
  it('detects Slack bot token', () => expect(looksLikeSecret('xoxb-12345678901-12345678901-abcdefghijklmnopqrst')).toBe(true));
  it('detects high-entropy 32+ char string', () => expect(looksLikeSecret('A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6')).toBe(true));
  it('returns false for short string', () => expect(looksLikeSecret('hello')).toBe(false));
  it('returns false for variableName ref', () => expect(looksLikeSecret('KF_VAR_abc123')).toBe(false));
  // Regression: a LONG variable reference name (38 chars) crosses the 32+ char
  // entropy threshold and was incorrectly flagged as a raw secret, causing
  // deepScanForSecret to reject create_connector_instance when the agent referenced
  // a credential whose displayName produced a long slug (e.g. the ADP mTLS cert).
  it('does NOT flag a long (38-char) KF_VAR_* reference name', () => expect(looksLikeSecret('KF_VAR_client_certificate_pem_3ee4da19')).toBe(false));
  it('does NOT flag other long KF_VAR_* reference names', () => {
    expect(looksLikeSecret('KF_VAR_private_key_pem_c7be6f68')).toBe(false);
    expect(looksLikeSecret('KF_VAR_some_extremely_long_descriptive_secret_name_abcdef12')).toBe(false);
  });
  // O4 HIGH-1: canonical UUIDs (flowId / flowRunId) must NOT be flagged as secrets,
  // even though the high-entropy heuristic would otherwise match ~90% of them.
  it('does NOT flag a canonical uuidv4 (org-owned identifier)', () => expect(looksLikeSecret('3f2504e0-4f89-41d3-9a0c-0305e82c3301')).toBe(false));
  it('does NOT flag a canonical uuidv7 (org-owned identifier)', () => expect(looksLikeSecret('018f3a1e-2b6c-7d3e-8f4a-1b2c3d4e5f60')).toBe(false));
  it('does NOT flag an upper-case canonical UUID', () => expect(looksLikeSecret('3F2504E0-4F89-41D3-9A0C-0305E82C3301')).toBe(false));
  it('still flags a genuine 40-char base64-ish API key (exemption did not widen)', () => expect(looksLikeSecret('xQ2mZ8vL5nR0pK7wT3yB1aH6sD9fG4jC0eU8iO2k')).toBe(true));

  // secretpatter-1-3: the legacy `sk-<32+ alnum>` regex cannot match a hyphenated
  // project key; the dedicated `sk-proj-` pattern (allowing `-`/`_`) is the precise net.
  it('flags a hyphenated OpenAI project key via the sk-proj- pattern', () => {
    // A SHORT sk-proj key (20-char body, 28 total) is BELOW the 32-char entropy-floor
    // LENGTH, so the entropy heuristic cannot fire — ONLY the explicit sk-proj- pattern
    // can catch it. This proves the pattern, not entropy, closes the hyphenated-key gap.
    expect(looksLikeSecret('sk-proj-Ab3cD4eF5gH6iJ7kL8mN')).toBe(true);
  });
  it('does NOT flag sk-proj- with too-short a body (floor not met, no false positive)', () => {
    expect(looksLikeSecret('sk-proj-abc')).toBe(false);
  });

  // secretpatter-1-4: floor-quantified github_pat (was exact `{82}`) survives PAT
  // format drift — a body length other than 82 still matches.
  it('flags a github_pat with a non-82-char body (floor quantifier, was brittle {82})', () => {
    expect(looksLikeSecret('github_pat_' + 'a'.repeat(50))).toBe(true); // 50 != 82; failed the old exact regex
    expect(looksLikeSecret('github_pat_' + 'b'.repeat(90))).toBe(true); // 90 != 82
    expect(looksLikeSecret('github_pat_' + 'c'.repeat(82))).toBe(true); // canonical length still matches
  });

  it('returns false for non-string', () => expect(looksLikeSecret(42 as unknown as string)).toBe(false));
  it('variableName object reference survives (not a string)', () => {
    // A {variableName:'KF_VAR_...'} ref is not a string — looksLikeSecret returns false
    expect(looksLikeSecret({ variableName: 'KF_VAR_apiKey_abc' } as unknown as string)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// isSensitiveKey
// ---------------------------------------------------------------------------
describe('isSensitiveKey', () => {
  it('matches apiKey', () => expect(isSensitiveKey('apiKey')).toBe(true));
  it('matches accessToken', () => expect(isSensitiveKey('accessToken')).toBe(true));
  it('matches APIKEY compound', () => expect(isSensitiveKey('APIKEY')).toBe(true));
  it('does NOT match monkey', () => expect(isSensitiveKey('monkey')).toBe(false));
  it('does NOT match keywords', () => expect(isSensitiveKey('keywords')).toBe(false));

  // SVC-SEC-150: a compound sensitive term (apikey/apitoken/…) carried as a
  // SEGMENT of a larger snake/camel key must be detected. Previously only the
  // FULL lowercased key was tested against SENSITIVE_KEY_COMPOUNDS, so a prefixed
  // key like `user_apikey` slipped through and its value was never redacted.
  describe('SVC-SEC-150 — compound term inside a compound key', () => {
    it('matches user_apikey (snake prefix)', () => expect(isSensitiveKey('user_apikey')).toBe(true));
    it('matches sendgridApikey (camel prefix)', () => expect(isSensitiveKey('sendgridApikey')).toBe(true));
    it('matches slack_apitoken', () => expect(isSensitiveKey('slack_apitoken')).toBe(true));
    it('matches x_apikey', () => expect(isSensitiveKey('x_apikey')).toBe(true));
    it('matches myApikeyValue (compound sandwiched between prefix and suffix)', () => expect(isSensitiveKey('myApikeyValue')).toBe(true));
    it('matches apiKeyForFoo (base segment "key")', () => expect(isSensitiveKey('apiKeyForFoo')).toBe(true));
    it('matches stripe_clientsecret', () => expect(isSensitiveKey('stripe_clientsecret')).toBe(true));
    it('matches oauth_refreshtoken', () => expect(isSensitiveKey('oauth_refreshtoken')).toBe(true));
    // No over-match: innocuous keys that merely CONTAIN a compound-ish run as a
    // sub-string but not as a whole segment stay false.
    it('does NOT match jockey', () => expect(isSensitiveKey('jockey')).toBe(false));
    it('does NOT match donkey', () => expect(isSensitiveKey('donkey')).toBe(false));
    it('does NOT match apikeyboard (compound is not a standalone segment)', () => expect(isSensitiveKey('apikeyboard')).toBe(false));
    it('does NOT match description', () => expect(isSensitiveKey('description')).toBe(false));
    it('does NOT match channel', () => expect(isSensitiveKey('channel')).toBe(false));
  });
  // tokenCount splits to ['token','count'] — 'token' IS a sensitive segment,
  // so isSensitiveKey correctly returns true. This is intentional: a field named
  // tokenCount is treated with caution (and the caller can use key-based allow-lists
  // to exclude benign aggregation fields). Test documents actual behavior.
  it('matches tokenCount (contains "token" segment — documents intentional behavior)', () => expect(isSensitiveKey('tokenCount')).toBe(true));
});

// ---------------------------------------------------------------------------
// deepScanForSecret
// ---------------------------------------------------------------------------
describe('deepScanForSecret', () => {
  it('returns true for an AKIA access key at top level (svc-04-F6 guard)', () => {
    expect(deepScanForSecret({ apiKey: 'AKIAIOSFODNN7EXAMPLE' })).toBe(true);
  });

  it('returns true for a Stripe key nested under a non-sensitive key', () => {
    expect(deepScanForSecret({ config: { value: 'sk_' + 'live_abcdefghijklmnopqrstuvwxyz0123456789' } })).toBe(true);
  });

  it('returns false for a {variableName} reference object (not a raw secret)', () => {
    expect(deepScanForSecret({ credsJson: { apiKey: { variableName: 'KF_VAR_apiKey_abc' } } })).toBe(false);
  });

  it('returns false for an ADP credsJson of LONG {variableName} refs (regression for the rejected create_connector_instance)', () => {
    expect(
      deepScanForSecret({
        clientId: { variableName: 'KF_VAR_client_id_4de92860' },
        clientSecret: { variableName: 'KF_VAR_client_secret_83b0c155' },
        certificatePem: { variableName: 'KF_VAR_client_certificate_pem_3ee4da19' },
        privateKeyPem: { variableName: 'KF_VAR_private_key_pem_c7be6f68' },
      }),
    ).toBe(false);
  });

  it('returns false for normal flow config data', () => {
    expect(deepScanForSecret({ fromEmail: 'test@example.com', subject: 'Hello', body: 'World' })).toBe(false);
  });

  // svc-06-F3: fail CLOSED on MAX_DEPTH
  it('returns true (fail-closed) when MAX_DEPTH is exceeded', () => {
    // Build a deeply-nested object exceeding MAX_DEPTH=64.
    let deep: unknown = 'leaf-value';
    for (let i = 0; i < 70; i++) {
      deep = { nested: deep };
    }
    // Fail-closed: depth > 64 → true (suspicious), not false (pass-through).
    expect(deepScanForSecret(deep)).toBe(true);
  });

  it('handles arrays correctly', () => {
    expect(deepScanForSecret([{ token: 'AKIAIOSFODNN7EXAMPLE' }])).toBe(true);
    expect(deepScanForSecret([{ name: 'alice' }, { name: 'bob' }])).toBe(false);
  });

  it('handles null/undefined primitives gracefully', () => {
    expect(deepScanForSecret(null)).toBe(false);
    expect(deepScanForSecret(undefined)).toBe(false);
    expect(deepScanForSecret(42)).toBe(false);
  });

  // secretpatter-1-1: `seen` is a GLOBAL visited set (no seen.delete), so a DAG-shared
  // subtree is SUPPRESSED on its second encounter. These pin that this is safe under
  // the scan's boolean-OR semantics — a clean shared subtree still scans clean, and a
  // secret in a shared subtree is caught (short-circuits true on the first visit).
  describe('secretpatter-1-1 — DAG-shared subtree (global visited set)', () => {
    it('scans a shared CLEAN subtree correctly (suppressed revisit is still false)', () => {
      const shared = { name: 'alice', role: 'admin' };
      expect(deepScanForSecret({ a: shared, b: shared })).toBe(false);
    });

    it('catches a secret in a shared subtree regardless of the reference path', () => {
      const shared = { apiKey: 'AKIAIOSFODNN7EXAMPLE' };
      // Reachable via both `a` and `b`; the first visit short-circuits true.
      expect(deepScanForSecret({ a: shared, b: shared })).toBe(true);
      // And when the shared secret is only reachable via the SECOND slot of a
      // clean-first sibling, it is still found on that slot's first visit.
      expect(deepScanForSecret({ a: { name: 'ok' }, b: shared })).toBe(true);
    });
  });
});

// ---------------------------------------------------------------------------
// redactSecretsDeep
// ---------------------------------------------------------------------------
describe('redactSecretsDeep', () => {
  it('redacts a secret-key field', () => {
    const result = redactSecretsDeep({ apiKey: 'sk_' + 'live_abcdefghijklmnopqrstuvwxyz0123456789' }) as Record<string, unknown>;
    expect(result.apiKey).toBe(SECRET_REDACTION_SENTINEL);
  });

  it('leaves non-secret fields untouched', () => {
    const result = redactSecretsDeep({ name: 'Acme', region: 'us-east-1' }) as Record<string, unknown>;
    expect(result.name).toBe('Acme');
    expect(result.region).toBe('us-east-1');
  });

  // O4 HIGH-1: a flowId/flowRunId UUID must survive redaction so the model can
  // operate on it; only the genuine secret (apiKey) is replaced.
  it('redacts ONLY the secret value, leaving a canonical UUID flowId intact (O4 HIGH-1)', () => {
    const flowId = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
    const result = redactSecretsDeep({
      flowId,
      apiKey: 'xQ2mZ8vL5nR0pK7wT3yB1aH6sD9fG4jC0eU8iO2k',
    }) as Record<string, unknown>;
    expect(result.flowId).toBe(flowId);
    expect(result.apiKey).toBe(SECRET_REDACTION_SENTINEL);
  });

  it('leaves an array of run-result objects with UUID flowRunId/flowId intact', () => {
    const result = redactSecretsDeep([{ flowRunId: '018f3a1e-2b6c-7d3e-8f4a-1b2c3d4e5f60', flowId: '3f2504e0-4f89-41d3-9a0c-0305e82c3301', status: 'QUEUED' }]) as Array<Record<string, unknown>>;
    expect(result[0].flowRunId).toBe('018f3a1e-2b6c-7d3e-8f4a-1b2c3d4e5f60');
    expect(result[0].flowId).toBe('3f2504e0-4f89-41d3-9a0c-0305e82c3301');
    expect(result[0].status).toBe('QUEUED');
  });

  it('does not mutate the original object', () => {
    const original = { apiKey: 'sk_' + 'live_abcdefghijklmnopqrstuvwxyz0123456789', name: 'test' };
    redactSecretsDeep(original);
    expect(original.apiKey).toBe('sk_' + 'live_abcdefghijklmnopqrstuvwxyz0123456789');
  });

  it('preserves {variableName} reference objects under sensitive keys (recurse, not sentinel)', () => {
    // A {variableName:'KF_VAR_...'} under a sensitive key: the function recurses
    // INTO the object rather than replacing the whole thing. Inside, 'variableName'
    // is not a sensitive key and 'KF_VAR_apiKey_abc' does not look like a secret,
    // so the inner object is preserved unchanged.
    const result = redactSecretsDeep({ apiKey: { variableName: 'KF_VAR_apiKey_abc' } }) as Record<string, unknown>;
    // apiKey is sensitive → we recurse into the object value.
    // variableName is not sensitive + 'KF_VAR_apiKey_abc' does not match any pattern.
    const inner = result.apiKey as Record<string, unknown>;
    expect(inner.variableName).toBe('KF_VAR_apiKey_abc');
  });

  it('non-sensitive keys with a variableName value pass through', () => {
    // A field named "inputRef" is not sensitive; its value {variableName:...} is
    // not a string-secret. It should pass through unmodified.
    const result = redactSecretsDeep({ inputRef: { variableName: 'KF_VAR_inputRef_xyz' } }) as Record<string, unknown>;
    expect((result.inputRef as Record<string, unknown>).variableName).toBe('KF_VAR_inputRef_xyz');
  });

  // svc-06-F3: fail CLOSED on MAX_DEPTH → return SENTINEL, not raw value
  it('returns SENTINEL (fail-closed) when MAX_DEPTH is exceeded, not the raw value', () => {
    let deep: unknown = 'potentially-secret-leaf';
    for (let i = 0; i < 70; i++) {
      deep = { nested: deep };
    }
    // The top level is a plain object; it should be walked but the sub-tree that
    // exceeds depth 64 must be replaced with the sentinel, not passed through.
    const result = redactSecretsDeep(deep) as Record<string, unknown>;
    // Navigate down to a few levels to confirm the top-level structure was walked.
    // At some depth the value must become the sentinel rather than exposing the leaf.
    let cur: unknown = result;
    let depthReached = 0;
    while (typeof cur === 'object' && cur !== null && 'nested' in (cur as Record<string, unknown>)) {
      cur = (cur as Record<string, unknown>).nested;
      depthReached++;
    }
    // At maximum depth the value should be the sentinel, not the plain string.
    expect(cur).toBe(SECRET_REDACTION_SENTINEL);
    expect(depthReached).toBeGreaterThan(60);
  });

  // svc-04-F3: shared (DAG) objects — every occurrence must be redacted
  it('redacts EVERY occurrence of a shared secret object, not just the first (svc-04-F3)', () => {
    // Build a plain object with a sensitive key whose VALUE is shared.
    // Note: a shared reference under a sensitive key → every occurrence gets the sentinel.
    const sharedPayload = { password: 'hunter2-secret-value' };
    const input = { a: sharedPayload, b: sharedPayload };
    const result = redactSecretsDeep(input) as Record<string, Record<string, unknown>>;
    // Both 'a' and 'b' are non-sensitive keys, so we navigate into them.
    // The 'password' field inside is sensitive → sentinel in both places.
    expect(result.a.password).toBe(SECRET_REDACTION_SENTINEL);
    expect(result.b.password).toBe(SECRET_REDACTION_SENTINEL);
    // The redacted copies should both be clean objects (not the original sharedPayload).
    expect(result.a).not.toBe(sharedPayload);
    expect(result.b).not.toBe(sharedPayload);
  });

  it('handles arrays of objects', () => {
    const result = redactSecretsDeep([{ token: 'xoxb-12345678901-12345678901-abcdefghijklmnopqrst' }, { name: 'ok' }]) as Array<Record<string, unknown>>;
    expect(result[0].token).toBe(SECRET_REDACTION_SENTINEL);
    expect(result[1].name).toBe('ok');
  });

  it('returns primitives unchanged when not secret-shaped', () => {
    expect(redactSecretsDeep(42)).toBe(42);
    expect(redactSecretsDeep(null)).toBeNull();
    expect(redactSecretsDeep('hello')).toBe('hello');
  });

  // Class-instance leak: previously redactSecretsDeep returned any non-plain
  // object BY REFERENCE, unwalked — so a secret stored on a class instance passed
  // straight through to SSE/DB. It must now walk instance fields (flattening to a
  // plain redacted copy) so nothing leaks, while opaque built-ins (Date/Buffer/…)
  // are still returned verbatim.
  describe('class-instance handling (leak fix)', () => {
    class Credentials {
      constructor(
        public readonly name: string,
        public readonly apiKey: string,
      ) {}
    }

    it('redacts a secret field on a class instance (does not leak by reference)', () => {
      const instance = new Credentials('acme', 'sk_' + 'live_abcdefghijklmnopqrstuvwxyz0123456789');
      const result = redactSecretsDeep(instance) as Record<string, unknown>;
      expect(result.apiKey).toBe(SECRET_REDACTION_SENTINEL);
      expect(result.name).toBe('acme');
      // The redacted copy is a plain object, never the live instance.
      expect(result).not.toBe(instance);
    });

    it('redacts a secret on a class instance nested inside a plain object', () => {
      const result = redactSecretsDeep({ connector: new Credentials('acme', 'AKIAIOSFODNN7EXAMPLE') }) as Record<string, Record<string, unknown>>;
      expect(result.connector.apiKey).toBe(SECRET_REDACTION_SENTINEL);
      expect(result.connector.name).toBe('acme');
    });

    it('does not mutate the original class instance', () => {
      const instance = new Credentials('acme', 'sk_' + 'live_abcdefghijklmnopqrstuvwxyz0123456789');
      redactSecretsDeep(instance);
      expect(instance.apiKey).toBe('sk_' + 'live_abcdefghijklmnopqrstuvwxyz0123456789');
    });

    it('returns Date/RegExp instances by reference (opaque built-ins, not restructured)', () => {
      const d = new Date('2026-01-01T00:00:00.000Z');
      const rx = /abc/g;
      const result = redactSecretsDeep({ createdAt: d, pattern: rx }) as Record<string, unknown>;
      expect(result.createdAt).toBe(d);
      expect(result.pattern).toBe(rx);
    });

    it('returns a Buffer by reference (opaque binary blob)', () => {
      const buf = Buffer.from('sk_' + 'live_abcdefghijklmnopqrstuvwxyz0123456789');
      const result = redactSecretsDeep({ blob: buf }) as Record<string, unknown>;
      expect(result.blob).toBe(buf);
    });
  });
});

// ---------------------------------------------------------------------------
// deepScanForSecret — class-instance symmetry
// ---------------------------------------------------------------------------
describe('deepScanForSecret class-instance symmetry', () => {
  class Credentials {
    constructor(public readonly apiKey: string) {}
  }

  it('detects a secret on a class instance', () => {
    expect(deepScanForSecret(new Credentials('AKIAIOSFODNN7EXAMPLE'))).toBe(true);
  });

  it('detects a secret on a class instance nested in a plain object', () => {
    expect(deepScanForSecret({ conn: new Credentials('sk_' + 'live_abcdefghijklmnopqrstuvwxyz0123456789') })).toBe(true);
  });

  it('returns false for opaque built-ins carrying no string secret (Date/Buffer)', () => {
    expect(deepScanForSecret({ createdAt: new Date(), blob: Buffer.from('hello') })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// redactSecretsFromText — token-level scrubbing for free-form strings
// ---------------------------------------------------------------------------
describe('redactSecretsFromText', () => {
  it.each([
    ['connect to postgres://app:pw-1@db.example.com:5432/shop failed', 'connect to postgres://app:[REDACTED]@db.example.com:5432/shop failed'],
    ['redis://:pw-1@cache.example.com', 'redis://:[REDACTED]@cache.example.com'],
    ['https://app:p@ss:1@example.com/a', 'https://app:[REDACTED]@example.com/a'],
    ['mysql://app:pw-1/x?y#z@db.example.com/shop', 'mysql://app:[REDACTED]@db.example.com/shop'],
    ['mysql://app:x/p@pw-1@db.example.com/shop', 'mysql://app:[REDACTED]@db.example.com/shop'],
    [`postgres://app:db.example.com:5432/?Action=connect&X-Amz-Signature=${'k'.repeat(1500)}pw-1@db.example.com/shop`, 'postgres://app:[REDACTED]@db.example.com/shop'],
    ['smtp://a@example.com:pw-1@smtp.example.com:587', 'smtp://a@example.com:[REDACTED]@smtp.example.com:587'],
    ['amqp://a:pw-1@h1.example.com,amqp://b:pw-1@h2.example.com', 'amqp://a:[REDACTED]@h1.example.com,amqp://b:[REDACTED]@h2.example.com'],
    ['https://app:a"pw-1@example.com', 'https://app:[REDACTED]@example.com'],
    [String.raw`{"url":"postgres:\/\/app:pw-1@db.example.com\/shop"}`, String.raw`{"url":"postgres:\/\/app:[REDACTED]@db.example.com\/shop"}`],
    ['http://app:8080pw-1@example.com', 'http://app:[REDACTED]@example.com'],
    ['{"url":"https://app:pw-1@example.com","mail":"a@example.com"}', '{"url":"https://app:[REDACTED]@example.com","mail":"a@example.com"}'],
    ['postgres://app:my pw-1@db.example.com/shop is down, ask a@example.com', 'postgres://app:[REDACTED]@db.example.com/shop is down, ask a@example.com'],
    ['redis://:one two  pw-1@x@cache.example.com:6379', 'redis://:[REDACTED]@cache.example.com:6379'],
    ['mongodb:\\/\\/app:my pw-1@db.example.com\\/shop', 'mongodb:\\/\\/app:[REDACTED]@db.example.com\\/shop'],
    ['https://Key4pw-1:@api.example.com/v1', 'https://[REDACTED]:@api.example.com/v1'],
    ['clone https://tok3npw-1@git.example.com/a.git failed', 'clone https://[REDACTED]@git.example.com/a.git failed'],
    ['git+https://tok3npw-1@git.example.com/a.git', 'git+https://[REDACTED]@git.example.com/a.git'],
    ['app:x@pw-1@tcp(db.example.com:3306)/shop', 'app:[REDACTED]@tcp(db.example.com:3306)/shop'],
    ['dsn="app:pw-1@unix(/tmp/mysql.sock)/shop"', 'dsn="app:[REDACTED]@unix(/tmp/mysql.sock)/shop"'],
    ['https%3A%2F%2Fapp:pw-1@example.com', 'https%3A%2F%2Fapp:[REDACTED]@example.com'],
    ['next=https%3A%2F%2Fapp%3Apw-1%40example.com%2Fa&x=1', 'next=https%3A%2F%2Fapp%3A[REDACTED]%40example.com%2Fa&x=1'],
    ['next=https%253A%252F%252Fapp%253Apw-1%2540example.com%252Fa', 'next=https%253A%252F%252Fapp%253A[REDACTED]%2540example.com%252Fa'],
    ['next=https%3A%2F%2Fapp%3Aa%2Fpw-1%40example.com%2Fa&x=1', 'next=https%3A%2F%2Fapp%3A[REDACTED]%40example.com%2Fa&x=1'],
    ['db=postgres%253A%252F%252Fapp%253Aa%252Fb%253Fpw-1%2540db.example.com%252Fa', 'db=postgres%253A%252F%252Fapp%253A[REDACTED]%2540db.example.com%252Fa'],
    ['db=mysql%3A%2F%2Fapp%3Ax%40pw-1%40db.example.com%2Fa', 'db=mysql%3A%2F%2Fapp%3A[REDACTED]%40db.example.com%2Fa'],
    ['https%3A%2F%2Ftok3npw-1%40git.example.com%2Fa', 'https%3A%2F%2F[REDACTED]%40git.example.com%2Fa'],
    [String.raw`{"url":"https:\u002f\u002fapp:pw-1@example.com"}`, String.raw`{"url":"https:\u002f\u002fapp:[REDACTED]@example.com"}`],
    [String.raw`"{\"url\":\"https:\\/\\/app:pw-1@example.com\"}"`, String.raw`"{\"url\":\"https:\\/\\/app:[REDACTED]@example.com\"}"`],
    ['http://app:my pw-1@example.com', 'http://app:[REDACTED]@example.com'],
    ['http://app:a long pw-1 here@example.com:8080', 'http://app:[REDACTED]@example.com:8080'],
    ['http://app:a long pw-1 here@example.com/x', 'http://app:[REDACTED]@example.com/x'],
    ['http://app:a long pw-1 here@localhost', 'http://app:[REDACTED]@localhost'],
    ['postgres://app:a long pw-1 here@db', 'postgres://app:[REDACTED]@db'],
  ])('hides the password inside an address, and only that (svc-997-01): %s', (text, shown) => {
    expect(redactSecretsFromText(text)).toBe(shown);
    expect(redactSecretsFromText(shown)).toBe(shown);
    expect(hideInMessage(text)).not.toMatch(/pw-1|ss:1/);
  });

  it.each([
    'https://example.com:443?mail=a@example.com',
    'https://example.com:443#a@example.com',
    'http://h.example.com:80,a@example.com',
    "'http://h.example.com:80','a@example.com'",
    'http://a@example.com:8080/b@example.com',
    'http://[::1]:8080/users/a@example.com',
    'https://a@example.com/x:y',
    'mongodb://user:password@host',
    'http://localhost:8080/users/a@example.com',
    'https://example.com: write to a@example.com',
    'Server http://10.0.0.1:8080: ask ann@example.com',
    'jdbc:oracle:thin:@db.example.com:1521:x',
    'mailto:a@example.com',
    'open http://app:web, or write to a@example.com',
    'open http://app:web and look. Then write to a@example.com',
    'https://git@git.example.com/a.git',
    'open http://app:web and write to bob@example.com',
    'open http://app:web and write to bob@example.com.',
    'http://{{host}}:{{port}}/x a@b.com',
    'postgres://{{host}}:{{port}}/x a@b.com',
    'http://${host}:${port}/x a@b.com',
    'postgres://${user}:${password}@${host}/shop',
    'next=https%3A%2F%2Fexample.com%3A8080%2Fusers%2Fa%40example.com',
    'next=https%3A%2F%2Fgit%40git.example.com%2Fa.git',
    'https://api.example.com:443 mail a@example.com',
    'https://alice@example.com/',
    'app:pw@example.com',
  ])('leaves %s as it is (svc-997-01)', (text) => {
    expect(redactSecretsFromText(text)).toBe(text);
  });

  it('hides the password in the address of an Oracle database (svc-1017-02)', () => {
    expect(redactSecretsFromText('jdbc:oracle:thin:app/hunter2@db:1521:x')).toBe('jdbc:oracle:thin:app/[REDACTED]@db:1521:x');
  });

  it('is fast for a text made of beginnings of addresses (svc-997-01)', () => {
    const started = performance.now();
    for (const part of [
      'a://b:',
      'http://b:c d e ',
      'a%3A%2F%2Fb%3A',
      'https%3A%2F%2Fb%3Ac%40',
      'a%3A%2F%2Fb%3Ac%2F',
      'a%3A%2F%2Fb%3Ac%40d%2F',
      'c%40',
      `a%3A%2F%2Fb%3A${'c%40'.repeat(100)}%2F`,
      'http://${b}:${c}',
      'a%3A',
      '%25',
      'a:\\u002f\\u002fb:',
      'https:\\\\/\\\\/b:c d e f ',
      'http://{{b}}:{{c}}',
      'a:\\/\\/b:',
      'a:\\/\\/b:c ',
      'a://b:c d ',
      'a://b:c d',
      'https://',
      'https://b',
      'https:\\/\\/b',
      'a:b ',
      'a:',
      'a:b@tcp',
      'a:b@tcp(',
      ' ',
      'c ',
      'a://b:c@d',
      'x:',
      ':@',
      'a',
      'a://',
      'a://b:c@',
      'a://b:c/',
      '@',
      ':',
      `a://${'b'.repeat(200)}:${'c'.repeat(300)}`,
      `a://b:${'c@'.repeat(100)}/`,
    ])
      redactSecretsFromText(`${part.repeat(400_000 / part.length)} `);
    expect(performance.now() - started).toBeLessThan(3_000 * slowness());
  });

  it('redacts a secret token embedded in a longer sentence (svc-05-F4 / svc-06-F4)', () => {
    const scrubbed = redactSecretsFromText('HTTP 401: invalid token AKIAIOSFODNN7EXAMPLE — check credentials');
    expect(scrubbed).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(scrubbed).toContain('[REDACTED]');
    expect(scrubbed).toContain('HTTP 401');
  });

  it('leaves a safe error message unchanged', () => {
    const safe = 'HTTP 401: invalid credentials — please verify your client ID and secret';
    expect(redactSecretsFromText(safe)).toBe(safe);
  });

  it('preserves whitespace structure', () => {
    const result = redactSecretsFromText('before AKIAIOSFODNN7EXAMPLE after');
    expect(result).toMatch(/^before .+ after$/);
  });

  it('returns the input unchanged for non-string inputs (type guard)', () => {
    expect(redactSecretsFromText(null as unknown as string)).toBeNull();
  });

  // SVC-SEC-151: the previous whitespace-tokenize + anchored-regex approach let a
  // secret survive whenever it was wrapped in quotes, glued to a key with `=`/`:`,
  // or adjacent to punctuation — the exact shapes vendor error strings echo back.
  describe('SVC-SEC-151 — quoted / glued / punctuation-adjacent secrets', () => {
    it('redacts a double-quoted secret, preserving the quotes', () => {
      const out = redactSecretsFromText('invalid token "AKIAIOSFODNN7EXAMPLE"');
      expect(out).not.toContain('AKIAIOSFODNN7EXAMPLE');
      expect(out).toBe('invalid token "[REDACTED]"');
    });

    it('redacts a single-quoted secret with a trailing period', () => {
      const out = redactSecretsFromText("key 'sk_" + "live_0123456789abcdef'.");
      expect(out).not.toContain('sk_' + 'live_0123456789abcdef');
      expect(out).toBe("key '[REDACTED]'.");
    });

    it('redacts a secret glued to a key with = (no whitespace)', () => {
      const out = redactSecretsFromText('token=sk_' + 'live_0123456789abcdef, retry later');
      expect(out).not.toContain('sk_' + 'live_0123456789abcdef');
      expect(out).toBe('token=[REDACTED], retry later');
    });

    it('redacts a secret glued to a key with : (no whitespace)', () => {
      const out = redactSecretsFromText('authorization:AKIAIOSFODNN7EXAMPLE');
      expect(out).not.toContain('AKIAIOSFODNN7EXAMPLE');
      expect(out).toBe('authorization:[REDACTED]');
    });

    it('redacts a parenthesised Anthropic key, preserving the parens', () => {
      const out = redactSecretsFromText('rejected (sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345) upstream');
      expect(out).not.toContain('sk-ant-api03');
      expect(out).toBe('rejected ([REDACTED]) upstream');
    });

    it('redacts a sentence-final secret whose only glue is the terminating period', () => {
      const out = redactSecretsFromText('The provided key was sk_' + 'live_0123456789abcdef.');
      expect(out).not.toContain('sk_' + 'live_0123456789abcdef');
      expect(out).toBe('The provided key was [REDACTED].');
    });

    it('does NOT redact a canonical UUID embedded in prose (org identifier, not a secret)', () => {
      const out = redactSecretsFromText('run 3f2504e0-4f89-41d3-9a0c-0305e82c3301 failed');
      expect(out).toBe('run 3f2504e0-4f89-41d3-9a0c-0305e82c3301 failed');
    });

    it('does NOT redact ordinary words that happen to exceed the candidate length floor', () => {
      const safe = 'authentication failed: verify your credentials and configuration';
      expect(redactSecretsFromText(safe)).toBe(safe);
    });
  });

  // secretpatter-1-2: a SHORT (<32-char) prefix-less opaque bearer token survives the
  // vendor PATTERNS and the 32-char entropy floor and — because the scan splits on
  // whitespace — is not glued to the "Bearer" marker either. In an EXPLICIT
  // Bearer/Authorization context we redact it at a lower bar, WITHOUT over-redacting
  // ordinary prose that follows the word "Bearer".
  describe('secretpatter-1-2 — short opaque token in an explicit Bearer/Authorization context', () => {
    it('redacts a short opaque token after "Authorization: Bearer", preserving the marker', () => {
      const out = redactSecretsFromText('upstream said Authorization: Bearer aB3xK9qLmZ2p was rejected');
      expect(out).not.toContain('aB3xK9qLmZ2p');
      expect(out).toBe('upstream said Authorization: Bearer [REDACTED] was rejected');
    });

    it('redacts a short opaque token after a bare "Bearer" marker', () => {
      const out = redactSecretsFromText('header Bearer abc123XYZ_short here');
      expect(out).not.toContain('abc123XYZ_short');
      expect(out).toBe('header Bearer [REDACTED] here');
    });

    it('redacts a sentence-final bearer token, re-attaching the trailing period', () => {
      const out = redactSecretsFromText('rejected token Bearer aB3xK9qLmZ2p.');
      expect(out).not.toContain('aB3xK9qLmZ2p');
      expect(out).toBe('rejected token Bearer [REDACTED].');
    });

    it('redacts a parenthesised bearer token, preserving the parens', () => {
      const out = redactSecretsFromText('got (Bearer aB3xK9qLmZ2p) back');
      expect(out).toBe('got (Bearer [REDACTED]) back');
    });

    // --- NEGATIVE CONTROLS: ordinary prose after "Bearer"/"Authorization" must survive ---
    it('does NOT redact "Bearer authentication required" (prose, not a token)', () => {
      const safe = 'Bearer authentication required';
      expect(redactSecretsFromText(safe)).toBe(safe);
    });

    it('does NOT redact "Bearer token expired" (prose, not a token)', () => {
      const safe = 'Bearer token expired';
      expect(redactSecretsFromText(safe)).toBe(safe);
    });

    it('does NOT redact "Authorization is required" (no Bearer marker)', () => {
      const safe = 'Authorization is required';
      expect(redactSecretsFromText(safe)).toBe(safe);
    });

    it('does NOT redact a plain lowercase word after Bearer even when long', () => {
      const safe = 'Bearer internationalization is a long word';
      expect(redactSecretsFromText(safe)).toBe(safe);
    });

    it('does NOT redact a short pure-alphabetic word after Bearer', () => {
      const safe = 'Please provide a Bearer credential';
      expect(redactSecretsFromText(safe)).toBe(safe);
    });
  });
});

/** The patterns run on the event loop over text that a caller controls (svc-903-01). */
describe('takes linear time on 250 KB of hostile text', () => {
  const N = 250_000;
  it.each<[string, (s: string) => unknown, string]>([
    ['a name in capitals', isSensitiveKey, 'A'.repeat(N)],
    ['a name in capitals that ends in lower case', isSensitiveKey, `${'A'.repeat(N)}1`],
    ['punctuation inside a bearer token', redactSecretsFromText, `Bearer ${'.'.repeat(N)}x`],
    ['quotes inside a bearer token', redactSecretsFromText, `Bearer ${'"'.repeat(N)}x`],
    ['dashes inside a candidate', redactSecretsFromText, `a${'-'.repeat(N)}b`],
    ['blanks after the marker', redactSecretsFromText, `Authorization:${' '.repeat(N)}Bearer${' '.repeat(N)}`],
    ['repeated markers', redactSecretsFromText, 'Authorization: Bearer '.repeat(N / 20)],
    ['a value of dashes', looksLikeSecret, `a${'-'.repeat(N)}!`],
    ['a value of dotted parts', looksLikeSecret, 'aaaaaaaa.'.repeat(N / 9)],
  ])(
    '%s',
    (_name, run, text) => {
      const started = performance.now();
      run(text);
      // The quadratic versions took 30 s; a linear one takes a few milliseconds.
      expect(performance.now() - started).toBeLessThan(1000 * slowness());
    },
    120_000,
  );

  it('still splits capitals and peels punctuation as before', () => {
    expect(['APIKey', 'myHTTPToken', 'XMLHttpSecret', 'ABToken', 'AWSSecretKey', 'AToken'].map(isSensitiveKey)).toEqual(Array(6).fill(true));
    expect(['MONKEY', 'HTTPMonkey', 'TOKENizer'].map(isSensitiveKey)).toEqual([false, false, false]);
    expect(redactSecretsFromText('Bearer aB3xK9qLmZ2p...")')).toBe(`Bearer ${SECRET_REDACTION_SENTINEL}...")`);
    expect(redactSecretsFromText('was AKIAABCDEFGHIJKLMNOP.~-')).toBe(`was ${SECRET_REDACTION_SENTINEL}.~-`);
  });
});
