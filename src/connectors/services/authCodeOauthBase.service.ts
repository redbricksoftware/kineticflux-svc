import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Repository } from 'typeorm';
import type { Connector } from '@kineticflux/shared-dto';
import { fetchNoRedirect } from '../../shared/network/fetchNoRedirect.js';
import { resolveConnectorAppEnv } from '../../connector-apps/connectorAppConfig.store.js';

/**
 * Deployment-wide fallback for every `*_OAUTH_STATE_SECRET`. Lets an operator
 * set ONE key instead of 23 per-vendor copies of the same value.
 */
const SHARED_STATE_SECRET_ENV = 'OAUTH_STATE_SECRET';

/** Repo-wide env convention: a set-but-empty value means unset. */
function nonEmpty(value: string | undefined): string | undefined {
  return value && value.length > 0 ? value : undefined;
}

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
  /** The connection to renew. Without it, also in a state of an older svc: the one of whichever account it is. */
  connectorInstanceId?: string;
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
 *   - {@link envRaw}: raw deployment-config reader. Defaults to `process.env`;
 *     the services that adopted `ConfigService` (zoom/jira/quickbooks/xero)
 *     override it to read `this.config.get(...)`. Same env var NAMES, same
 *     runtime values. {@link envOr} — store-first resolution plus the shared
 *     state-secret fallback — wraps it and is NOT overridden by anyone.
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
  protected mintState(input: { organizationId: string; userId: string; connectorInstanceId?: string }): string {
    return this.signState({ ...this.makeBaseStatePayload(input.organizationId, input.userId), connectorInstanceId: input.connectorInstanceId } as S);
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

  /**
   * HMAC of `<statePrefix>.<input>` under this vendor's state secret.
   *
   * The vendor is bound INSIDE the signed material, not just into the Redis
   * nonce key. Without it, two vendors whose services resolve the same HMAC key
   * produce mutually-verifiable state tokens: a state minted at vendor A's
   * /start verifies at vendor B's callback, and the per-vendor Redis prefix
   * cannot catch it (that prefix stops a nonce being replayed twice, not a
   * FRESH token being presented to a different vendor). Shared keys are no
   * longer hypothetical — `envOr` now falls back to one deployment-wide
   * `OAUTH_STATE_SECRET` — so this binding is unconditional rather than
   * conditional on how the key was resolved.
   *
   * `statePrefix` is a dot-free slug and `input` is base64url, so the `.`
   * separator cannot be pushed across the boundary to forge a different
   * (prefix, body) split.
   *
   * Every signer and verifier goes through here — `signState`, `verifyState`,
   * and the subclass paths that build their own payload (`mintSubdomainState`,
   * the PKCE/external-nonce flows) — so sign and verify cannot drift apart.
   */
  protected hmac(input: string): string {
    return createHmac('sha256', this.envOr(this.stateSecretEnvVar)!).update(`${this.statePrefix}.${input}`).digest('hex');
  }

  // ─── Env helpers ──────────────────────────────────────────────────────────

  /**
   * Read a deployment config value, store-first.
   *
   * Resolution order for the vendor app's credentials:
   *   1. the platform admin's registration in `connector_oauth_apps` (DB row +
   *      Vault blob, published into the process-local snapshot), then
   *   2. the legacy `*_OAUTH_*` env var.
   *
   * An `enabled:false` registration short-circuits to `undefined`: turning a
   * vendor off in the admin UI must actually turn it off, not silently hand the
   * flow back to whatever env credentials the deployment still carries. A
   * vendor with NO registration (every pre-migration deployment, and every
   * existing unit spec) resolves purely from env, exactly as before.
   *
   * `*_OAUTH_STATE_SECRET` is deliberately NOT store-backed — see
   * {@link resolveConnectorAppEnv}, which returns 'miss' for it. It signs OUR
   * `state` parameter rather than being part of the vendor's app registration,
   * so it stays operator-supplied and picks up the shared-key fallback below.
   *
   * Empty strings are treated as unset, everywhere, as they always were.
   */
  protected envOr(name: string): string | undefined {
    const resolved = resolveConnectorAppEnv(name);
    if (resolved.kind === 'value') return resolved.value;
    if (resolved.kind === 'disabled') return undefined;

    const direct = nonEmpty(this.envRaw(name));
    if (direct !== undefined) return direct;

    // Shared state-secret fallback. It lives HERE rather than in `envRaw`
    // because the four ConfigService-based services replace `envRaw` wholesale;
    // putting it there would quietly exclude zoom/jira/quickbooks/xero from the
    // shared key while every other vendor honoured it. Reached only when the
    // per-vendor value is unset OR empty — `.env.example` ships
    // `SLACK_OAUTH_STATE_SECRET=` and friends, so set-but-empty is the shape a
    // real deployment arrives in and a nullish check would never fall through.
    if (name.endsWith('_OAUTH_STATE_SECRET')) return nonEmpty(this.envRaw(SHARED_STATE_SECRET_ENV));
    return undefined;
  }

  /**
   * Raw deployment-config read — the seam under {@link envOr}, and the ONLY
   * thing a subclass should override. Defaults to `process.env`; the services
   * that adopted `ConfigService` (zoom/jira/quickbooks/xero) override this to
   * read `this.config.get<string>(name)`. Same var NAMES, same runtime values.
   *
   * Overriding this rather than `envOr` is what keeps those four inside
   * store-first resolution and the shared-state-secret fallback.
   */
  protected envRaw(name: string): string | undefined {
    return process.env[name];
  }

  // ─── Shared config / token-exchange / connector-lookup helpers ────────────

  protected areEnvVarsSet(names: readonly string[]): boolean {
    return names.every((name) => Boolean(this.envOr(name)));
  }

  protected requireConfiguredVars(names: readonly string[], code: string, message?: string): void {
    if (!this.areEnvVarsSet(names)) {
      throw new ServiceUnavailableException(message ? { code, message } : { code });
    }
  }

  protected async requireConnector(connectorRead: Repository<Connector>, vendor: string, notSeededCode: string): Promise<Connector> {
    const connector = await connectorRead.findOne({ where: { vendor } });
    if (!connector) {
      throw new BadRequestException({ code: notSeededCode });
    }
    return connector;
  }

  protected async exchangeTokenForm<T>(opts: {
    url: string;
    body: URLSearchParams;
    headers?: Record<string, string>;
    includeAccept?: boolean;
    vendorLabel: string;
    errorCode: string;
    errorMessage?: (status: number) => string;
    warnMessage?: (status: number) => string;
    timeoutMs?: number;
  }): Promise<T> {
    const resp = await fetchNoRedirect(opts.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        ...(opts.includeAccept === false ? {} : { Accept: 'application/json' }),
        ...opts.headers,
      },
      body: opts.body.toString(),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
    });

    if (!resp.ok) {
      this.logger.warn(opts.warnMessage ? opts.warnMessage(resp.status) : `${opts.vendorLabel} token endpoint returned HTTP ${resp.status}`);
      throw new BadRequestException({
        code: opts.errorCode,
        message: opts.errorMessage ? opts.errorMessage(resp.status) : `${opts.vendorLabel} token endpoint returned HTTP ${resp.status}`,
      });
    }

    return (await resp.json()) as T;
  }

  protected async fetchOauthJson<T>(opts: {
    url: string;
    accessToken: string;
    vendorLabel: string;
    errorCode: string;
    errorMessage?: (status: number) => string;
    warnMessage?: (status: number) => string;
    headers?: Record<string, string>;
    timeoutMs?: number;
  }): Promise<T> {
    const resp = await fetchNoRedirect(opts.url, {
      headers: {
        Authorization: `Bearer ${opts.accessToken}`,
        Accept: 'application/json',
        ...opts.headers,
      },
      signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
    });

    if (!resp.ok) {
      this.logger.warn(opts.warnMessage ? opts.warnMessage(resp.status) : `${opts.vendorLabel} API returned HTTP ${resp.status}`);
      throw new BadRequestException({
        code: opts.errorCode,
        message: opts.errorMessage ? opts.errorMessage(resp.status) : `Unable to fetch ${opts.vendorLabel}: HTTP ${resp.status}`,
      });
    }

    return (await resp.json()) as T;
  }
}
