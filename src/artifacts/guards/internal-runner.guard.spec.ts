import { InternalRunnerGuard } from './internal-runner.guard.js';
import { Logger, UnauthorizedException } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import { createHash, createHmac } from 'node:crypto';

const REAL_TOKEN = 'test-internal-token-abc123';
const DEFAULT_PATH = '/internal/runs/abc/resolve-secrets';
// Fixed 128-bit hex nonce keeps the signed material deterministic. The svc
// verifier does not track used nonces (replay is bounded by the v2 body hash +
// the timestamp window), so reusing one across cases is safe.
const NONCE = '0123456789abcdef0123456789abcdef';

function sha256Hex(body: string): string {
  return createHash('sha256').update(body).digest('hex');
}

/**
 * v2 internal-HMAC signer — mirrors the runner's `signInternalRequestV2` and the
 * svc `verifyInternalHmac` canonical form exactly:
 * `method\npath\ntimestamp\nnonce\nsha256hex(body)`. `path` MUST be the clean
 * pathname (the guard verifies over the query-stripped pathname). v1 (no nonce,
 * no body hash) is no longer accepted by the guard — every signer emits v2.
 */
function signHmacV2(token: string, method: string, path: string, ts: string, nonce: string, body = ''): string {
  const canonical = `${method}\n${path}\n${ts}\n${nonce}\n${sha256Hex(body)}`;
  return createHmac('sha256', token).update(canonical).digest('hex');
}

interface ContextOverrides {
  method?: string;
  url?: string;
  ip?: string;
  sig?: string;
  ts?: string;
  nonce?: string;
  sigVersion?: string;
  body?: string;
}

function buildContext(token: string | undefined, overrides: ContextOverrides = {}): ExecutionContext {
  const method = overrides.method ?? 'POST';
  const url = overrides.url ?? DEFAULT_PATH;
  const headers: Record<string, string | undefined> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (overrides.sig) headers['x-internal-signature'] = overrides.sig;
  if (overrides.ts) headers['x-internal-timestamp'] = overrides.ts;
  if (overrides.nonce) headers['x-internal-nonce'] = overrides.nonce;
  if (overrides.sigVersion) headers['x-internal-sig-version'] = overrides.sigVersion;
  const request = {
    headers,
    method,
    url,
    ip: overrides.ip ?? '10.0.0.5',
    // The body parser's verify hook captures the raw bytes; absent ⇒ guard treats
    // the body as the empty string (bodyless GET / POST with no captured body).
    rawBody: overrides.body !== undefined ? Buffer.from(overrides.body) : undefined,
  };
  return {
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
}

/** A fully valid v2 request: real token + fresh timestamp + nonce + sig-version 2. */
function buildValidContext(overrides: { method?: string; url?: string; ip?: string } = {}): ExecutionContext {
  const method = overrides.method ?? 'POST';
  const url = overrides.url ?? DEFAULT_PATH;
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = signHmacV2(REAL_TOKEN, method, url, ts, NONCE);
  return buildContext(REAL_TOKEN, { method, url, ip: overrides.ip, sig, ts, nonce: NONCE, sigVersion: '2' });
}

describe('InternalRunnerGuard', () => {
  let guard: InternalRunnerGuard;
  let logSpy: jest.SpyInstance;

  beforeEach(() => {
    process.env.SVC_INTERNAL_TOKEN = REAL_TOKEN;
    guard = new InternalRunnerGuard();
    logSpy = jest.spyOn((guard as unknown as { logger: Logger }).logger, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    delete process.env.SVC_INTERNAL_TOKEN;
    jest.restoreAllMocks();
  });

  it('allows a valid token + v2 HMAC and logs the call', () => {
    const ctx = buildValidContext({ method: 'POST', url: DEFAULT_PATH, ip: '10.0.0.5' });
    expect(guard.canActivate(ctx)).toBe(true);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('POST /internal/runs/abc/resolve-secrets'));
  });

  it('includes IP in the success audit log', () => {
    const ctx = buildValidContext({ ip: '192.168.1.100' });
    guard.canActivate(ctx);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('192.168.1.100'));
  });

  it('rejects missing bearer token', () => {
    expect(() => guard.canActivate(buildContext(undefined))).toThrow(UnauthorizedException);
  });

  it('rejects wrong bearer token', () => {
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = signHmacV2('wrong-token', 'POST', DEFAULT_PATH, ts, NONCE);
    expect(() => guard.canActivate(buildContext('wrong-token', { sig, ts, nonce: NONCE, sigVersion: '2' }))).toThrow(
      UnauthorizedException,
    );
  });

  it('rejects when SVC_INTERNAL_TOKEN is not set', () => {
    delete process.env.SVC_INTERNAL_TOKEN;
    expect(() => guard.canActivate(buildValidContext())).toThrow(UnauthorizedException);
  });

  it('rejects when all HMAC headers are missing', () => {
    const ctx = buildContext(REAL_TOKEN);
    expect(() => guard.canActivate(ctx)).toThrow(UnauthorizedException);
  });

  it('rejects a v1 signature (no X-Internal-Sig-Version header)', () => {
    // RE-1: a request carrying sig + ts + nonce but no `sig-version: 2` is the
    // legacy replayable v1 form and must be rejected outright, before verifying.
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = signHmacV2(REAL_TOKEN, 'POST', DEFAULT_PATH, ts, NONCE);
    const ctx = buildContext(REAL_TOKEN, { ts, sig, nonce: NONCE }); // sigVersion omitted
    expect(() => guard.canActivate(ctx)).toThrow(UnauthorizedException);
  });

  it('rejects when the nonce is missing', () => {
    // v2 requires a non-empty nonce; sig + ts + version=2 but no nonce ⇒ rejected.
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = signHmacV2(REAL_TOKEN, 'POST', DEFAULT_PATH, ts, NONCE);
    const ctx = buildContext(REAL_TOKEN, { ts, sig, sigVersion: '2' }); // nonce omitted
    expect(() => guard.canActivate(ctx)).toThrow(UnauthorizedException);
  });

  it('rejects when the HMAC signature is wrong', () => {
    const ts = String(Math.floor(Date.now() / 1000));
    const ctx = buildContext(REAL_TOKEN, { ts, sig: 'badbadbadbad', nonce: NONCE, sigVersion: '2' });
    expect(() => guard.canActivate(ctx)).toThrow(UnauthorizedException);
  });

  it('rejects when the timestamp is expired', () => {
    const ts = String(Math.floor(Date.now() / 1000) - 60); // > 30s past the max age
    const sig = signHmacV2(REAL_TOKEN, 'POST', DEFAULT_PATH, ts, NONCE);
    const ctx = buildContext(REAL_TOKEN, { ts, sig, nonce: NONCE, sigVersion: '2' });
    expect(() => guard.canActivate(ctx)).toThrow(UnauthorizedException);
  });

  it('accepts a matching v2 body-bound signature', () => {
    const ts = String(Math.floor(Date.now() / 1000));
    const body = '{"runId":"abc"}';
    const sig = signHmacV2(REAL_TOKEN, 'POST', DEFAULT_PATH, ts, NONCE, body);
    const ctx = buildContext(REAL_TOKEN, { ts, sig, nonce: NONCE, sigVersion: '2', body });
    expect(guard.canActivate(ctx)).toBe(true);
  });

  it('rejects when the body does not match the signed body hash (v2 body binding)', () => {
    // The signature commits to sha256('') but the request carries a different
    // body ⇒ the recomputed hash differs ⇒ INVALID. This is the replay-on-a-
    // different-payload protection v2 adds over v1.
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = signHmacV2(REAL_TOKEN, 'POST', DEFAULT_PATH, ts, NONCE, '');
    const ctx = buildContext(REAL_TOKEN, { ts, sig, nonce: NONCE, sigVersion: '2', body: '{"tampered":true}' });
    expect(() => guard.canActivate(ctx)).toThrow(UnauthorizedException);
  });

  // M19: the runner signs over the pathname only. svc must verify against the
  // pathname, stripping any query string from request.url so the canonical
  // signed value matches the runner's.
  it('accepts a request whose URL has a query string when the signature is over the pathname only', () => {
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = signHmacV2(REAL_TOKEN, 'POST', DEFAULT_PATH, ts, NONCE); // signed over the clean pathname
    const ctx = buildContext(REAL_TOKEN, { ts, sig, nonce: NONCE, sigVersion: '2', url: `${DEFAULT_PATH}?cacheBust=123&x=y` });
    expect(guard.canActivate(ctx)).toBe(true);
  });

  it('does not let an attacker alter the signed material by appending a query string', () => {
    // Signature computed over pathname+query would NOT match the guard's
    // pathname-only canonicalization, proving the guard strips the query rather
    // than trusting the raw URL.
    const ts = String(Math.floor(Date.now() / 1000));
    const sigOverFullUrl = signHmacV2(REAL_TOKEN, 'POST', `${DEFAULT_PATH}?evil=1`, ts, NONCE);
    const ctx = buildContext(REAL_TOKEN, { ts, sig: sigOverFullUrl, nonce: NONCE, sigVersion: '2', url: `${DEFAULT_PATH}?evil=1` });
    expect(() => guard.canActivate(ctx)).toThrow(UnauthorizedException);
  });
});
