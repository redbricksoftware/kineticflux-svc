import jwt from 'jsonwebtoken';
import { MondayJwtStrategy } from './mondayJwt.strategy.js';
import type { VerifyArgs } from './signatureStrategy.js';

describe('MondayJwtStrategy', () => {
  const secret = 'monday-app-signing-secret';
  const body = Buffer.from(JSON.stringify({ event: { type: 'create_pulse' } }), 'utf8');
  const strategy = new MondayJwtStrategy();

  /**
   * Clock anchor. Captured ONCE at load and injected via `args.now`, so every
   * assertion below is deterministic (all offsets are relative to it).
   *
   * It is anchored to the wall clock rather than a hard-coded past instant on
   * purpose: `jwt.verify` uses its own `Date.now()` unless `clockTimestamp` is
   * passed, so a fixed 2024 anchor would make every fixture read as *expired*
   * to the pre-fix implementation and the HIGH-2 negative controls below would
   * fail for the wrong reason (REPLAY_WINDOW_EXPIRED instead of the {ok:true}
   * they are meant to catch).
   */
  const NOW_S = Math.floor(Date.now() / 1000);
  const NOW_MS = NOW_S * 1000;

  function sign(payload: Record<string, unknown>, opts?: jwt.SignOptions): string {
    return jwt.sign(payload, secret, { algorithm: 'HS256', ...opts });
  }

  /** A token monday would actually mint: signed, `iat` now, short `exp`. */
  function freshToken(payload: Record<string, unknown> = { accountId: 1 }): string {
    return sign({ ...payload, iat: NOW_S, exp: NOW_S + 60 });
  }

  function args(overrides: Partial<VerifyArgs> = {}): VerifyArgs {
    return {
      secret,
      rawBody: body,
      headers: { authorization: freshToken() },
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'Authorization',
      now: () => NOW_MS,
      ...overrides,
    };
  }

  it('accepts a well-formed HS256 JWT signed with the correct secret', () => {
    expect(strategy.verify(args({ headers: { authorization: freshToken({ accountId: 1, userId: 2, aud: 'https://kf.example/webhooks/f/t' }) } }))).toEqual({ ok: true });
  });

  it('accepts a JWT presented with a "Bearer " prefix', () => {
    expect(strategy.verify(args({ headers: { authorization: `Bearer ${freshToken()}` } }))).toEqual({ ok: true });
  });

  it('rejects a JWT signed with the wrong secret', () => {
    const wrongToken = jwt.sign({ accountId: 1, iat: NOW_S, exp: NOW_S + 60 }, 'not-the-real-secret', { algorithm: 'HS256' });
    expect(strategy.verify(args({ headers: { authorization: wrongToken } }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects a token signed with a different algorithm (alg-confusion negative control)', () => {
    // "none" alg is rejected by jsonwebtoken.verify by default (no algorithms
    // list includes it), proving alg pinning holds even against a
    // maliciously-crafted unsigned token.
    const unsignedHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({ accountId: 1, iat: NOW_S, exp: NOW_S + 60 })).toString('base64url');
    const noneToken = `${unsignedHeader}.${payload}.`;
    expect(strategy.verify(args({ headers: { authorization: noneToken } }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects an expired token as REPLAY_WINDOW_EXPIRED', () => {
    const expiredToken = sign({ accountId: 1, iat: NOW_S - 120, exp: NOW_S - 60 });
    expect(strategy.verify(args({ headers: { authorization: expiredToken } }))).toEqual({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' });
  });

  it('rejects a malformed token (not a JWT at all)', () => {
    expect(strategy.verify(args({ headers: { authorization: 'not-a-jwt-at-all' } }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects when the header is absent', () => {
    expect(strategy.verify(args({ headers: {} }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects an empty "Bearer " token', () => {
    expect(strategy.verify(args({ headers: { authorization: 'Bearer ' } }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('exposes the MONDAY_JWT strategy id', () => {
    expect(strategy.id).toBe('MONDAY_JWT');
  });

  // ── HIGH-2 (2026-08-03 trigger-workstream security review) ────────────────
  // Each of the four assertions below returned `{ok:true}` against the
  // pre-fix `jwt.verify(token, secret, { algorithms: ['HS256'] })`.

  describe('`exp` is REQUIRED (jsonwebtoken only checks it when present)', () => {
    it('rejects a correctly-signed token carrying NO exp claim', () => {
      // The pre-fix implementation verified this forever: signature is valid,
      // and jsonwebtoken skips the expiry check when the claim is absent.
      const noExp = sign({ accountId: 1, iat: NOW_S });
      expect(jwt.decode(noExp)).not.toHaveProperty('exp'); // fixture integrity
      expect(strategy.verify(args({ headers: { authorization: noExp } }))).toEqual({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' });
    });

    it('rejects a token with no exp AND no iat (`noTimestamp`) — the review’s reproduction', () => {
      const bare = sign({ accountId: 1 }, { noTimestamp: true });
      const decoded = jwt.decode(bare) as Record<string, unknown>;
      expect(decoded['exp']).toBeUndefined();
      expect(decoded['iat']).toBeUndefined();
      expect(strategy.verify(args({ headers: { authorization: bare } }))).toEqual({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' });
    });
  });

  describe('token age is bounded independently of the sender-chosen `exp`', () => {
    it('rejects a 10-year-old token whose exp is still far in the future', () => {
      // A monday-side misconfiguration (or a hostile minter holding the shared
      // App Signing Secret) can set exp arbitrarily far out; `iat` age is the
      // bound that does not depend on the sender's choice.
      const tenYears = 10 * 365 * 24 * 3600;
      const ancient = sign({ accountId: 1, iat: NOW_S - tenYears, exp: NOW_S + tenYears });
      expect(strategy.verify(args({ headers: { authorization: ancient } }))).toEqual({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' });
    });

    it('rejects a FUTURE-dated iat (clock-skew abuse), matching the other strategies', () => {
      const future = sign({ accountId: 1, iat: NOW_S + 3600, exp: NOW_S + 7200 });
      expect(strategy.verify(args({ headers: { authorization: future } }))).toEqual({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' });
    });

    it('accepts right at the max-age edge and rejects one second past it', () => {
      const atEdge = sign({ accountId: 1, iat: NOW_S - 300, exp: NOW_S + 60 });
      const pastEdge = sign({ accountId: 1, iat: NOW_S - 301, exp: NOW_S + 60 });
      expect(strategy.verify(args({ headers: { authorization: atEdge } }))).toEqual({ ok: true });
      expect(strategy.verify(args({ headers: { authorization: pastEdge } }))).toEqual({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' });
    });

    it('honours the per-trigger replayWindowSeconds as the max age', () => {
      const token = sign({ accountId: 1, iat: NOW_S - 61, exp: NOW_S + 60 });
      expect(strategy.verify(args({ headers: { authorization: token }, replayWindowSeconds: 60 }))).toEqual({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' });
      expect(strategy.verify(args({ headers: { authorization: token }, replayWindowSeconds: 300 }))).toEqual({ ok: true });
    });

    describe('max-age env override', () => {
      const ENV = 'KF_MONDAY_JWT_MAX_AGE_SECONDS';
      afterEach(() => {
        delete process.env[ENV];
      });

      it('lets the env override win', () => {
        const token = sign({ accountId: 1, iat: NOW_S - 800, exp: NOW_S + 60 });
        expect(strategy.verify(args({ headers: { authorization: token } }))).toEqual({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' });
        process.env[ENV] = '900';
        expect(strategy.verify(args({ headers: { authorization: token } }))).toEqual({ ok: true });
      });

      it.each(['0', '-1', 'nope'])('ignores the invalid env value %p instead of disabling the check', (rawEnv) => {
        process.env[ENV] = rawEnv;
        const stale = sign({ accountId: 1, iat: NOW_S - 301, exp: NOW_S + 60 });
        expect(strategy.verify(args({ headers: { authorization: stale } }))).toEqual({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' });
        expect(strategy.verify(args())).toEqual({ ok: true });
      });

      it('clamps an absurd env value to MAX_TOLERANCE_SECONDS', () => {
        process.env[ENV] = '864000';
        const tooOld = sign({ accountId: 1, iat: NOW_S - 3601, exp: NOW_S + 60 });
        expect(strategy.verify(args({ headers: { authorization: tooOld } }))).toEqual({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' });
      });
    });
  });

  describe('`aud` is enforced WHEN CONFIGURED', () => {
    const OURS = 'https://kf.example/webhooks/flow-1/trigger-1';
    const THEIRS = 'https://OTHER-TENANT.example/webhooks/flow-9/trigger-9';

    it('rejects a token minted for a DIFFERENT endpoint of the same monday app', () => {
      // The App Signing Secret is shared across every webhook that app creates
      // for every customer, so this token is genuinely, correctly signed —
      // `aud` is the only thing that distinguishes it. Pre-fix: {ok:true}.
      const foreign = sign({ accountId: 1, aud: THEIRS, iat: NOW_S, exp: NOW_S + 60 });
      expect(strategy.verify(args({ headers: { authorization: foreign }, expectedAudience: OURS }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
    });

    it('accepts a token whose aud matches', () => {
      const ours = sign({ accountId: 1, aud: OURS, iat: NOW_S, exp: NOW_S + 60 });
      expect(strategy.verify(args({ headers: { authorization: ours }, expectedAudience: OURS }))).toEqual({ ok: true });
    });

    it('rejects a token carrying NO aud at all when an audience is configured', () => {
      const noAud = sign({ accountId: 1, iat: NOW_S, exp: NOW_S + 60 });
      expect(strategy.verify(args({ headers: { authorization: noAud }, expectedAudience: OURS }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
    });

    it.each([
      ['undefined', undefined],
      ['null', null],
      ['empty string', ''],
    ])('does NOT enforce aud when expectedAudience is %s — the documented residual until SEC-MONDAY-AUD is plumbed', (_label, expectedAudience) => {
      const foreign = sign({ accountId: 1, aud: THEIRS, iat: NOW_S, exp: NOW_S + 60 });
      expect(strategy.verify(args({ headers: { authorization: foreign }, expectedAudience }))).toEqual({ ok: true });
    });
  });

  // ── Empty-secret structural guard (INFO-1) ────────────────────────────────

  it.each([
    ['empty', ''],
    ['whitespace-only', '   '],
  ])('rejects a JWT validly signed with a %s secret', (_label, emptySecret) => {
    // `jwt.sign` refuses an empty key, so the token is assembled by hand —
    // which is exactly what an attacker aware of the misconfiguration would do.
    // node's HMAC accepts a zero-length key, so pre-guard this token verified.
    const { createHmac } = jest.requireActual<typeof import('node:crypto')>('node:crypto');
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const claims = Buffer.from(JSON.stringify({ accountId: 1, iat: NOW_S, exp: NOW_S + 60 })).toString('base64url');
    const signingInput = `${header}.${claims}`;
    const mac = createHmac('sha256', emptySecret).update(signingInput).digest('base64url');
    const forged = `${signingInput}.${mac}`;

    expect(strategy.verify(args({ secret: emptySecret, headers: { authorization: forged } }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('does not read the body — the JWT authenticates the SENDER, not the payload', () => {
    // Documents the weaker property in an executable form: the same token
    // verifies against an attacker-chosen body. This is NOT a bug to "fix"
    // here (monday signs no body); it is the reason exp/iat/aud must bite.
    const token = freshToken();
    const attackerBody = Buffer.from('{"event":{"type":"delete_pulse","pulseId":999}}', 'utf8');
    expect(strategy.verify(args({ headers: { authorization: token }, rawBody: attackerBody }))).toEqual({ ok: true });
  });
});
