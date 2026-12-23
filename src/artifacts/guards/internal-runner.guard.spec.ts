import { InternalRunnerGuard } from './internal-runner.guard.js';
import { ConflictException, type HttpException, Logger, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import { createHash, createHmac } from 'node:crypto';
import { INTERNAL_HMAC_MAX_AGE_SEC } from '@kineticflux/shared-dto/network';

const REAL_TOKEN = 'test-internal-token-abc123';
const DEFAULT_PATH = '/internal/runs/abc/resolve-secrets';
// Fixed 128-bit hex nonce keeps the signed material deterministic.  Tests that
// need replay-rejection use distinct nonces via makeNonce().
const NONCE = '0123456789abcdef0123456789abcdef';

function makeNonce(): string {
  return Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
}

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
function buildValidContext(overrides: { method?: string; url?: string; ip?: string; nonce?: string } = {}): ExecutionContext {
  const method = overrides.method ?? 'POST';
  const url = overrides.url ?? DEFAULT_PATH;
  const ts = String(Math.floor(Date.now() / 1000));
  const nonce = overrides.nonce ?? NONCE;
  const sig = signHmacV2(REAL_TOKEN, method, url, ts, nonce);
  return buildContext(REAL_TOKEN, { method, url, ip: overrides.ip, sig, ts, nonce, sigVersion: '2' });
}

/** Build a Redis mock with SET NX behaviour. */
function makeRedisMock(): { set: jest.Mock; _seen: Set<string> } {
  const seen = new Set<string>();
  const mock = {
    set: jest.fn((key: string, _val: string, _ex: string, _ttl: number, nx: string) => {
      if (nx === 'NX') {
        if (seen.has(key)) return null; // already seen — NX returns null
        seen.add(key);
        return 'OK';
      }
      return 'OK';
    }),
    _seen: seen,
  };
  return mock;
}

describe('InternalRunnerGuard', () => {
  let guard: InternalRunnerGuard;
  let redisMock: ReturnType<typeof makeRedisMock>;
  let logSpy: jest.SpyInstance;

  beforeEach(() => {
    process.env.SVC_INTERNAL_TOKEN = REAL_TOKEN;
    redisMock = makeRedisMock();
    guard = new InternalRunnerGuard(redisMock as never);
    logSpy = jest.spyOn((guard as unknown as { logger: Logger }).logger, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    delete process.env.SVC_INTERNAL_TOKEN;
    delete process.env.SVC_INTERNAL_TOKEN_PREVIOUS;
    jest.restoreAllMocks();
  });

  describe('while the token is being changed (006-03)', () => {
    const PREVIOUS = 'the-token-before-this-one';
    /** A request with one token as bearer and another, or the same, for the signature. */
    const request = (bearer: string, signedWith = bearer): ExecutionContext => {
      const ts = String(Math.floor(Date.now() / 1000));
      const nonce = makeNonce();
      return buildContext(bearer, { sig: signHmacV2(signedWith, 'POST', DEFAULT_PATH, ts, nonce), ts, nonce, sigVersion: '2' });
    };
    let warn: jest.SpyInstance;
    beforeEach(() => {
      process.env.SVC_INTERNAL_TOKEN_PREVIOUS = PREVIOUS;
      warn = jest.spyOn((guard as unknown as { logger: Logger }).logger, 'warn').mockImplementation(() => {});
    });

    it('takes the new token without a word', async () => {
      await expect(guard.canActivate(request(REAL_TOKEN))).resolves.toBe(true);
      expect(warn).not.toHaveBeenCalled();
    });

    it('takes the previous token too, and warns at most once a minute, never with the token', async () => {
      const now = jest.spyOn(Date, 'now');
      const start = Date.now();
      await expect(guard.canActivate(request(PREVIOUS))).resolves.toBe(true);
      await expect(guard.canActivate(request(PREVIOUS))).resolves.toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('SVC_INTERNAL_TOKEN_PREVIOUS'));
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining(PREVIOUS));
      now.mockReturnValue(start + 61_000);
      await expect(guard.canActivate(request(PREVIOUS))).resolves.toBe(true);
      expect(warn).toHaveBeenCalledTimes(2);
    });

    it.each([
      ['the previous token signed with the new one', PREVIOUS, REAL_TOKEN],
      ['the new token signed with the previous one', REAL_TOKEN, PREVIOUS],
      ['a third token', 'something-else-altogether', 'something-else-altogether'],
    ])('refuses %s', async (_what, bearer, signedWith) => {
      await expect(guard.canActivate(request(bearer, signedWith))).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it.each([undefined, '', '  '])('refuses the previous token once it is gone (%p)', async (value) => {
      if (value === undefined) delete process.env.SVC_INTERNAL_TOKEN_PREVIOUS;
      else process.env.SVC_INTERNAL_TOKEN_PREVIOUS = value;
      await expect(guard.canActivate(request(PREVIOUS))).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('does not run on the previous token alone', async () => {
      delete process.env.SVC_INTERNAL_TOKEN;
      jest.spyOn((guard as unknown as { logger: Logger }).logger, 'error').mockImplementation(() => {});
      await expect(guard.canActivate(request(PREVIOUS))).rejects.toBeInstanceOf(ServiceUnavailableException);
    });
  });

  it('allows a valid token + v2 HMAC and logs the call', async () => {
    const ctx = buildValidContext({ method: 'POST', url: DEFAULT_PATH, ip: '10.0.0.5' });
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('POST /internal/runs/abc/resolve-secrets'));
  });

  it('includes IP in the success audit log', async () => {
    const ctx = buildValidContext({ ip: '192.168.1.100' });
    await guard.canActivate(ctx);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('192.168.1.100'));
  });

  it('rejects missing bearer token', async () => {
    await expect(guard.canActivate(buildContext(undefined))).rejects.toThrow(UnauthorizedException);
  });

  it('rejects wrong bearer token', async () => {
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = signHmacV2('wrong-token', 'POST', DEFAULT_PATH, ts, NONCE);
    await expect(guard.canActivate(buildContext('wrong-token', { sig, ts, nonce: NONCE, sigVersion: '2' }))).rejects.toThrow(UnauthorizedException);
  });

  /**
   * RES-SVC-12: an unset SVC_INTERNAL_TOKEN is a SERVER misconfiguration, not a
   * caller auth failure. As a 401 it meant silent, permanent data loss — a
   * runner correctly reads 401 as "my credential is wrong, stop trying" and
   * abandons its work, so a config rollout that dropped the env var discarded
   * every in-flight artifact upload and terminal status with no retry.
   */
  it('rejects an unset SVC_INTERNAL_TOKEN as a retryable 503, not a permanent 401', async () => {
    delete process.env.SVC_INTERNAL_TOKEN;
    const caught = (await guard.canActivate(buildValidContext()).catch((e: unknown) => e)) as HttpException;
    expect(caught).toBeInstanceOf(ServiceUnavailableException);
    expect(caught).not.toBeInstanceOf(UnauthorizedException);
    // The retry hint the global filter turns into a Retry-After header.
    expect((caught as unknown as { retryAfterSeconds?: number }).retryAfterSeconds).toBeGreaterThan(0);
  });

  it('rejects when all HMAC headers are missing', async () => {
    await expect(guard.canActivate(buildContext(REAL_TOKEN))).rejects.toThrow(UnauthorizedException);
  });

  it('rejects a v1 signature (no X-Internal-Sig-Version header)', async () => {
    // RE-1: a request carrying sig + ts + nonce but no `sig-version: 2` is the
    // legacy replayable v1 form and must be rejected outright, before verifying.
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = signHmacV2(REAL_TOKEN, 'POST', DEFAULT_PATH, ts, NONCE);
    const ctx = buildContext(REAL_TOKEN, { ts, sig, nonce: NONCE }); // sigVersion omitted
    await expect(guard.canActivate(ctx)).rejects.toThrow(UnauthorizedException);
  });

  it('rejects when the nonce is missing', async () => {
    // v2 requires a non-empty nonce; sig + ts + version=2 but no nonce ⇒ rejected.
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = signHmacV2(REAL_TOKEN, 'POST', DEFAULT_PATH, ts, NONCE);
    const ctx = buildContext(REAL_TOKEN, { ts, sig, sigVersion: '2' }); // nonce omitted
    await expect(guard.canActivate(ctx)).rejects.toThrow(UnauthorizedException);
  });

  it('rejects when the HMAC signature is wrong', async () => {
    const ts = String(Math.floor(Date.now() / 1000));
    const ctx = buildContext(REAL_TOKEN, { ts, sig: 'badbadbadbad', nonce: NONCE, sigVersion: '2' });
    await expect(guard.canActivate(ctx)).rejects.toThrow(UnauthorizedException);
  });

  it('rejects when the timestamp is expired', async () => {
    const ts = String(Math.floor(Date.now() / 1000) - 60); // > 30s past the max age
    const sig = signHmacV2(REAL_TOKEN, 'POST', DEFAULT_PATH, ts, NONCE);
    const ctx = buildContext(REAL_TOKEN, { ts, sig, nonce: NONCE, sigVersion: '2' });
    await expect(guard.canActivate(ctx)).rejects.toThrow(UnauthorizedException);
  });

  it('accepts a matching v2 body-bound signature', async () => {
    const ts = String(Math.floor(Date.now() / 1000));
    const body = '{"runId":"abc"}';
    const nonce = makeNonce();
    const sig = signHmacV2(REAL_TOKEN, 'POST', DEFAULT_PATH, ts, nonce, body);
    const ctx = buildContext(REAL_TOKEN, { ts, sig, nonce, sigVersion: '2', body });
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
  });

  it('rejects when the body does not match the signed body hash (v2 body binding)', async () => {
    // The signature commits to sha256('') but the request carries a different
    // body ⇒ the recomputed hash differs ⇒ INVALID. This is the replay-on-a-
    // different-payload protection v2 adds over v1.
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = signHmacV2(REAL_TOKEN, 'POST', DEFAULT_PATH, ts, NONCE, '');
    const ctx = buildContext(REAL_TOKEN, { ts, sig, nonce: NONCE, sigVersion: '2', body: '{"tampered":true}' });
    await expect(guard.canActivate(ctx)).rejects.toThrow(UnauthorizedException);
  });

  // M19: the runner signs over the pathname only. svc must verify against the
  // pathname, stripping any query string from request.url so the canonical
  // signed value matches the runner's.
  it('accepts a request whose URL has a query string when the signature is over the pathname only', async () => {
    const ts = String(Math.floor(Date.now() / 1000));
    const nonce = makeNonce();
    const sig = signHmacV2(REAL_TOKEN, 'POST', DEFAULT_PATH, ts, nonce); // signed over the clean pathname
    const ctx = buildContext(REAL_TOKEN, { ts, sig, nonce, sigVersion: '2', url: `${DEFAULT_PATH}?cacheBust=123&x=y` });
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
  });

  it('does not let an attacker alter the signed material by appending a query string', async () => {
    // Signature computed over pathname+query would NOT match the guard's
    // pathname-only canonicalization, proving the guard strips the query rather
    // than trusting the raw URL.
    const ts = String(Math.floor(Date.now() / 1000));
    const sigOverFullUrl = signHmacV2(REAL_TOKEN, 'POST', `${DEFAULT_PATH}?evil=1`, ts, NONCE);
    const ctx = buildContext(REAL_TOKEN, { ts, sig: sigOverFullUrl, nonce: NONCE, sigVersion: '2', url: `${DEFAULT_PATH}?evil=1` });
    await expect(guard.canActivate(ctx)).rejects.toThrow(UnauthorizedException);
  });

  // XC-internal-channel-F2 / XC-jwt-cors-cookies-F3: nonce replay protection
  /**
   * RES-SVC-12: 409, not 401. A legitimate at-least-once retry that reuses its
   * nonce was indistinguishable from an attack, and the runner reads 401 as
   * permanent. A replay discloses nothing an attacker doesn't already hold —
   * they sent the nonce — so it needn't carry the timing-oracle 401 posture,
   * while a distinct code lets the caller re-sign and retry.
   */
  it('rejects a replayed nonce as a distinct 409 NONCE_REPLAYED, not a permanent 401', async () => {
    const nonce = makeNonce();
    const ctx1 = buildValidContext({ nonce });
    const ctx2 = buildValidContext({ nonce }); // same nonce, different request
    await expect(guard.canActivate(ctx1)).resolves.toBe(true);

    const caught = (await guard.canActivate(ctx2).catch((e: unknown) => e)) as HttpException;
    expect(caught).toBeInstanceOf(ConflictException);
    expect(caught).not.toBeInstanceOf(UnauthorizedException);
    expect(caught.getResponse()).toMatchObject({ code: 'NONCE_REPLAYED' });
  });

  it('stores the nonce in Redis with NX and TTL = INTERNAL_HMAC_MAX_AGE_SEC + 1', async () => {
    // The nonce TTL must be one second longer than the timestamp window so the
    // nonce key never expires while the corresponding timestamp is still valid.
    // At exactly T+MAX_AGE the timestamp passes (> vs >=); without +1 the Redis
    // key would have just evicted, opening a 1-second replay gap.
    const nonce = makeNonce();
    const ctx = buildValidContext({ nonce });
    await guard.canActivate(ctx);
    expect(redisMock.set).toHaveBeenCalledWith(`kf:hmac-nonce:${nonce}`, '1', 'EX', INTERNAL_HMAC_MAX_AGE_SEC + 1, 'NX');
  });

  it('fails open (allows request) when Redis is unavailable', async () => {
    redisMock.set.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const ctx = buildValidContext({ nonce: makeNonce() });
    // Should not throw — replay check is best-effort; the primary defences
    // (shared secret + timestamp window) remain in force.
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
  });

  it('fails open on the ioredis command-timeout rejection (RES-SVC-1)', async () => {
    // This is the rejection SHARED_REDIS_CLIENT's `commandTimeout` produces
    // during a Redis outage. Before RES-SVC-1 no rejection ever arrived — the
    // command parked in the offline queue — so this catch was unreachable and
    // every /internal/* request blocked here for the whole outage instead of
    // failing open. Pinning the timeout shape keeps that linkage visible.
    redisMock.set.mockRejectedValueOnce(new Error('Command timed out'));
    const ctx = buildValidContext({ nonce: makeNonce() });
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
  });
});
