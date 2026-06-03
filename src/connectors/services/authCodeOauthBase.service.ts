import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Base state payload carried through every authorization-code OAuth round-trip.
 * Subclasses extend this with vendor-specific fields that must be bound into
 * the HMAC-signed state (e.g. Shopify carries `shop`, Zendesk carries
 * `subdomain`) — anything that determines the callback's token endpoint or
 * audience belongs here so a tampered/forged state cannot redirect the
 * exchange.
 */
export interface AuthCodeOauthStatePayload {
  organizationId: string;
  userId: string;
  nonce: string;
  expiresAt: number;
}

/**
 * Shared TTL for the signed state token AND its single-use Redis nonce claim.
 * 10 minutes — matches every per-vendor implementation this base replaces.
 */
export const AUTH_CODE_OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

/**
 * Abstract base for confidential authorization-code OAuth2 services that
 * centralizes the verbatim, security-critical state plumbing every vendor
 * service had duplicated: HMAC-signed `state` mint/verify (with
 * `timingSafeEqual`), the `nonce` `typeof`-string guard, the single-use
 * `kf:oauth:<vendor>:state:<nonce>` `SET … EX … NX` claim, replay rejection
 * (`OAUTH_STATE_REPLAYED`), the state-invalid / state-expired error codes, and
 * the env reader.
 *
 * CRITICAL: this logic is behaviorally identical to each migrated service's
 * prior hand-rolled copy — byte-for-byte same error codes, same Redis key
 * format, same ordering of checks. Do NOT reorder or weaken it.
 *
 * Mirrors the shape of {@link ../services/microsoftOauthBase.service.ts}
 * (`MicrosoftOauthBaseService`), which is the reference for the Microsoft
 * Azure-AD family. This base covers the non-Microsoft, single-endpoint
 * vendors (Slack, Google, Shopify, …).
 *
 * Per-vendor bits stay abstract / overridable:
 *   - {@link statePrefix}: the Redis key segment (`kf:oauth:<statePrefix>:…`),
 *     MUST be vendor-distinct so a nonce minted for one vendor cannot be
 *     replayed against another's callback.
 *   - {@link stateSecretEnvVar}: which env var holds the HMAC key.
 *   - {@link envOr}: env reader. Defaults to `process.env`; the services that
 *     adopted `ConfigService` (zoom/jira/quickbooks/xero) override it to read
 *     `this.config.get(...)`. Same env var NAMES, same runtime values.
 *   - {@link validateExtraStateFields}: hook to validate vendor-specific state
 *     fields (Shopify `shop`, Zendesk `subdomain`). Runs AFTER the base-field
 *     check and BEFORE the expiry check — exactly where those services placed
 *     their inline guard, preserving error ordering.
 *
 * Generic param S lets subclasses widen the state payload (e.g. `shop`).
 */
@Injectable()
export abstract class AuthCodeOauthBaseService<S extends AuthCodeOauthStatePayload = AuthCodeOauthStatePayload> {
  protected readonly logger: Logger;

  constructor() {
    this.logger = new Logger(this.constructor.name);
  }

  // ─── Subclass-supplied hooks ─────────────────────────────────────────────

  /**
   * Redis key prefix for OAuth state nonces — the `<vendor>` in
   * `kf:oauth:<vendor>:state:<nonce>`. MUST be vendor-distinct.
   */
  protected abstract readonly statePrefix: string;

  /** Name of the env var holding the HMAC key used to sign/verify `state`. */
  protected abstract readonly stateSecretEnvVar: string;

  /**
   * Validate vendor-specific state fields. Runs after the base-field check
   * and before the expiry check. Default no-op (most vendors carry only the
   * base fields). Throw `BadRequestException({ code: 'OAUTH_STATE_INVALID' })`
   * on a missing/invalid extra field, mirroring the service's prior inline
   * guard byte-for-byte (code + message).
   */
  protected validateExtraStateFields(_payload: S): void {
    // no-op by default
  }

  // ─── State token helpers ──────────────────────────────────────────────────

  /**
   * Build the base portion of an OAuth state payload (the fields every vendor
   * shares). Subclasses that carry extra signed fields merge their additions
   * on top of this and feed the result to {@link signState}; subclasses that
   * supply an externally-generated nonce (PKCE flows) pass it via `nonce`.
   */
  protected makeBaseStatePayload(organizationId: string, userId: string, nonce?: string): AuthCodeOauthStatePayload {
    return {
      organizationId,
      userId,
      nonce: nonce ?? randomBytes(16).toString('hex'),
      expiresAt: Date.now() + AUTH_CODE_OAUTH_STATE_TTL_MS,
    };
  }

  /**
   * HMAC-sign an already-constructed state payload into the `body.sig` wire
   * token. The base 4-field convenience overload mints a fresh nonce; vendors
   * with extra signed fields construct S themselves and call {@link signState}.
   */
  protected mintState(input: { organizationId: string; userId: string }): string {
    return this.signState(this.makeBaseStatePayload(input.organizationId, input.userId) as S);
  }

  /** HMAC-sign a fully-constructed state payload into the `body.sig` token. */
  protected signState(payload: S): string {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = this.hmac(body);
    return `${body}.${sig}`;
  }

  /**
   * Verify the `state` token: signature (timing-safe), parse, base-field
   * guard (incl. the `nonce` typeof-string guard), vendor extra-field guard,
   * expiry, then atomically claim the single-use nonce in Redis (SET NX).
   *
   * The Redis claim is the only async dependency — it is supplied by the
   * subclass via {@link claimStateNonce} so this base needs no `Redis`
   * injection of its own (each service already holds its own client).
   */
  protected async verifyState(state: string | undefined): Promise<S> {
    if (!state || typeof state !== 'string') {
      throw new BadRequestException({ code: 'OAUTH_STATE_INVALID', message: 'state missing' });
    }
    const dot = state.indexOf('.');
    if (dot <= 0 || dot === state.length - 1) {
      throw new BadRequestException({ code: 'OAUTH_STATE_INVALID', message: 'state malformed' });
    }
    const body = state.slice(0, dot);
    const sig = state.slice(dot + 1);
    const expected = this.hmac(body);

    const sigBuf = Buffer.from(sig);
    const expectedBuf = Buffer.from(expected);
    if (sigBuf.length !== expectedBuf.length || !timingSafeEqual(sigBuf, expectedBuf)) {
      throw new BadRequestException({ code: 'OAUTH_STATE_INVALID', message: 'state signature mismatch' });
    }

    let payload: S;
    try {
      payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as S;
    } catch {
      throw new BadRequestException({ code: 'OAUTH_STATE_INVALID', message: 'state payload unparseable' });
    }

    // nonce MUST be a non-empty string — it keys the single-use Redis claim
    // below. Without this guard a missing/non-string nonce would build the
    // key `kf:oauth:<vendor>:state:undefined`, collapsing every such request
    // onto one shared claim slot.
    if (!payload?.organizationId || !payload?.userId || typeof payload.expiresAt !== 'number' || typeof payload.nonce !== 'string' || !payload.nonce) {
      throw new BadRequestException({ code: 'OAUTH_STATE_INVALID', message: 'state payload incomplete' });
    }

    // Vendor-specific signed-field validation (Shopify shop / Zendesk
    // subdomain) — same position as the services' prior inline guard.
    this.validateExtraStateFields(payload);

    if (payload.expiresAt < Date.now()) {
      throw new BadRequestException({ code: 'OAUTH_STATE_EXPIRED' });
    }

    // Single-use state enforcement: claim the nonce in Redis with NX (only if
    // not exists). The first successful verify wins; any replay of the same
    // state token is rejected with OAUTH_STATE_REPLAYED.
    const ttlSeconds = Math.ceil(AUTH_CODE_OAUTH_STATE_TTL_MS / 1000);
    const claim = await this.claimStateNonce(`kf:oauth:${this.statePrefix}:state:${payload.nonce}`, ttlSeconds);
    if (claim === null) {
      throw new BadRequestException({ code: 'OAUTH_STATE_REPLAYED', message: 'state already consumed' });
    }
    return payload;
  }

  /**
   * Atomically claim a single-use state nonce key. Returns the Redis SET reply
   * (`'OK'` on first claim, `null` if the key already exists → replay).
   * Implemented by the subclass over its injected Redis client:
   * `this.redis.set(key, '1', 'EX', ttlSeconds, 'NX')`.
   */
  protected abstract claimStateNonce(key: string, ttlSeconds: number): Promise<string | null>;

  protected hmac(input: string): string {
    return createHmac('sha256', this.envOr(this.stateSecretEnvVar)!).update(input).digest('hex');
  }

  // ─── Env helpers ──────────────────────────────────────────────────────────

  /**
   * Read a deployment env value. Defaults to `process.env`; ConfigService-based
   * services override to read `this.config.get<string>(name)`. Same env var
   * NAMES, same runtime values either way. Empty strings are treated as unset.
   */
  protected envOr(name: string): string | undefined {
    const v = process.env[name];
    return v && v.length > 0 ? v : undefined;
  }
}
