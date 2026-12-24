import { Injectable, InternalServerErrorException, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { SecretAccessActionENUM, SecretAccessActorTypeENUM, SecretAccessSourceENUM } from '@kineticflux/shared-dto';
import { pathSegment } from '../../shared/http/pathSegment.js';
import type { VaultTokenProvider } from './vaultTokenProvider.js';

/**
 * Thrown by {@link VaultClient} when a Vault operation fails. Extends
 * InternalServerErrorException, so every existing caller keeps the exact same
 * HTTP 500 + message it got before — but it additionally carries the raw Vault
 * HTTP status in `vaultStatus`, so a caller can distinguish "secret missing"
 * (404) from other failures WITHOUT string-matching the message. See
 * `AssistConfigService.resolveForOrg`, which maps a 404 (the DB row/path exists
 * but Vault holds no value — e.g. after a dev-vault reset) to NOT_CONFIGURED
 * instead of surfacing an opaque 500.
 */
export class VaultOperationError extends InternalServerErrorException {
  constructor(
    message: string,
    readonly vaultStatus: number,
    /** What Vault refused: the access to a stored value, or something else, like using a key or a policy. */
    readonly about: 'value' | 'other' = 'value',
  ) {
    super(message);
  }
}

/**
 * Vault answered, and there is no value at the path. Not true for a 404 to
 * anything else, like a Transit engine that is not mounted: callers go on without
 * the value, and some of them then store what they have in its place.
 */
export function isVaultValueMissing(err: unknown): boolean {
  return err instanceof VaultOperationError && err.vaultStatus === 404 && err.about === 'value';
}

/** How long a caller should wait before retrying a Vault-unavailable 503. */
export const VAULT_UNAVAILABLE_RETRY_AFTER_SECONDS = 5;

/**
 * Thrown when Vault could not be REACHED (timeout, connection refused, DNS/TLS
 * failure) or answered 5xx — as opposed to answering with a decision (404 no
 * such secret, 403 denied), which stays a {@link VaultOperationError} 500.
 *
 * Being a 503 is the point (RES-SVC-5). The same Vault outage previously
 * surfaced as 503 on the PHASE2 transit path, 500 on PHASE1, and 500 on
 * `GET /internal/connector-instances/:id/resolved-credentials` — one outage,
 * three contracts, none of which told the runner whether to retry.
 *
 * Carries `vaultStatus` so the existing `vaultStatus === 404` call sites keep
 * their shape if this class ever appears where they look, and
 * `retryAfterSeconds`, which the global exception filter turns into a
 * `Retry-After` header.
 */
export class VaultUnavailableException extends ServiceUnavailableException {
  readonly retryAfterSeconds = VAULT_UNAVAILABLE_RETRY_AFTER_SECONDS;

  constructor(
    message: string,
    /** Vault's HTTP status, or 0 when no response was ever received. */
    readonly vaultStatus: number,
  ) {
    super(message);
  }
}

/** A value of a KV-v2 path, with the number of its version and when Vault made it. */
export interface StoredVersion {
  value: string | null;
  version: number;
  writtenAt: Date | null;
}

export interface AccessContext {
  // null = platform-level operation with no owning organization.
  organizationId: string | null;
  secretRefId?: string;
  actorType: SecretAccessActorTypeENUM;
  actorId: string;
  source: SecretAccessSourceENUM;
  ipAddress?: string;
}

export interface SecretAccessLogEntry extends AccessContext {
  action: SecretAccessActionENUM;
  succeeded: boolean;
  errorReason?: string;
  ts: Date;
}

export interface VaultClientDeps {
  baseUrl: string;
  tokenProvider: VaultTokenProvider;
  // SVC-SEC-012: may return a Promise so execute() can AWAIT the audit write before
  // the Vault op returns (reliable audit, no silent async drop). A `void`-returning
  // impl remains valid (awaiting void is a no-op).
  recordAccess: (entry: SecretAccessLogEntry) => void | Promise<void>;
  /**
   * Bounds every Vault HTTP call (SVC-PERF-002). Node's global `fetch` has NO
   * default timeout, so a hung/half-open Vault socket would otherwise block the
   * awaiting request until the OS-level TCP timeout (minutes) — and VaultClient
   * sits on the per-secret-resolution hot path (SecretRefService.resolve,
   * runner credential-resolve, ADP proxy, webhook ingress, Assist). Optional so
   * every pre-existing direct `new VaultClient(...)` construction (this file's
   * own spec has ~30) keeps compiling; defaults to
   * {@link DEFAULT_VAULT_FETCH_TIMEOUT_MS}. Production wiring
   * (`secretRefs.module.ts`) sources it from `VAULT_FETCH_TIMEOUT_MS`.
   */
  fetchTimeoutMs?: number;
}

/** Default per-request Vault fetch timeout (ms) — overridable via `VAULT_FETCH_TIMEOUT_MS`. */
export const DEFAULT_VAULT_FETCH_TIMEOUT_MS = 5_000;

@Injectable()
export class VaultClient {
  private readonly logger = new Logger(VaultClient.name);

  constructor(private readonly deps: VaultClientDeps) {}

  /**
   * The ONLY place any Vault HTTP call is issued. Every method below routes
   * through this instead of calling `fetch` directly so the timeout bound
   * (SVC-PERF-002) applies uniformly and can't be forgotten on a new method.
   *
   * EVERY failure to reach Vault — the `AbortSignal.timeout()` `TimeoutError`
   * and any other fetch-level failure (DNS, connection refused, TLS) — becomes
   * a {@link VaultUnavailableException} with `vaultStatus: 0`, the sentinel for
   * "no real Vault HTTP status was ever received" (it never collides with
   * `AssistConfigService`'s `vaultStatus === 404` check). That is what makes
   * an outage a 503 all the way out to the caller instead of a bare 500
   * (RES-SVC-5), and it stops a raw DOMException/TypeError propagating out of a
   * fetch four stack frames from the caller.
   */
  private async vaultFetch(url: string, init: RequestInit, op: string): Promise<Response> {
    const timeoutMs = this.deps.fetchTimeoutMs ?? DEFAULT_VAULT_FETCH_TIMEOUT_MS;
    try {
      return await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      // Duck-typed rather than `err instanceof DOMException`/`instanceof Error`:
      // AbortSignal.timeout's rejection is a platform DOMException whose
      // prototype chain does not reliably satisfy `instanceof` checks across
      // module/realm boundaries (observed under Jest's ESM vm-module runner —
      // real production code runs single-realm, but the identity check must
      // still be robust either way). `name` is a plain string property.
      const errorName = err !== null && typeof err === 'object' && 'name' in err ? err.name : undefined;
      if (errorName === 'TimeoutError') {
        throw new VaultUnavailableException(`Vault ${op} timed out after ${timeoutMs}ms`, 0);
      }
      const detail = err instanceof Error ? err.message : String(err);
      throw new VaultUnavailableException(`Vault ${op} could not reach Vault: ${detail}`, 0);
    }
  }

  /**
   * The single classifier for "Vault answered, but not OK" (RES-SVC-5).
   *
   * 5xx means Vault is not serving — indistinguishable from unreachable as far
   * as the caller is concerned — so it becomes a retryable 503. 4xx is a
   * DECISION (404 no such secret, 403 denied, 400 bad request): retrying will
   * not change it, so it is a 500-class {@link VaultOperationError} with the status,
   * from which a caller can tell what Vault decided (svc-925-01).
   */
  private statusFailure(op: string, status: number): Error {
    if (status >= 500) return new VaultUnavailableException(`Vault ${op} failed (${status})`, status);
    return new VaultOperationError(`Vault ${op} failed (${status})`, status, 'other');
  }

  /**
   * SVC-BUG-007: run a SERVICE-token-authenticated Vault request with a single
   * refresh-and-retry on a 401/403.
   *
   * The Transit/KV/token methods fetched the service token once and threw
   * immediately on any `!res.ok`, so the first Phase-2 create/resolve after a
   * revoked/early-expired AppRole token surfaced a raw 500 instead of
   * transparently re-authing — while the Phase-1 read/write/delete path (execute())
   * already refresh-and-retried. This is the single choke point that brings every
   * service-token method to parity: `initFor` is re-invoked with the FRESHLY-fetched
   * token so the retry rebuilds the request with the new token. The `attempt < 2`
   * bound is the load-bearing guard against a re-entrant retry loop (an unguarded
   * retry against a persistently-403 Vault is a self-DoS).
   *
   * Child-token calls (transitDecrypt) deliberately do NOT route through here: a
   * service-token refresh cannot fix an expired/invalid per-request child token —
   * the caller re-mints it by re-running the whole resolve.
   */
  private async serviceTokenFetch(url: string, initFor: (token: string) => RequestInit, op: string): Promise<Response> {
    let res!: Response;
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.deps.tokenProvider.getToken();
      res = await this.vaultFetch(url, initFor(token), op);
      if ((res.status === 401 || res.status === 403) && attempt === 0) {
        await this.deps.tokenProvider.forceRefresh();
        continue;
      }
      break;
    }
    return res;
  }

  /**
   * Percent-encode each SEGMENT of a slash-delimited Vault path while preserving
   * the `/` separators (which are meaningful KV-v2 hierarchy delimiters). Without
   * this, an org/ref id containing a `/`, `..`, `?`, `#`, or other URL-special
   * character could traverse or inject the Vault path namespace (e.g. escape the
   * `orgs/<orgId>/` prefix, or smuggle a `?list=true` query). Stored DB paths are
   * built from UUIDs today, but encoding here is defense-in-depth so the client is
   * safe regardless of what a caller passes. Empty segments are rejected — a
   * leading/trailing/double slash is never a legitimate KV path.
   */
  private encodePath(path: string): string {
    const segments = path.split('/');
    return segments
      .map((seg) => {
        if (seg.length === 0) {
          // Don't echo the raw Vault path to the caller (reveals the secret-store
          // path structure; OWASP A05). The path layout is internal. (F5-FU2)
          throw new InternalServerErrorException('Invalid Vault path — empty segment');
        }
        return this.encodeSegment(seg);
      })
      .join('/');
  }

  /**
   * Percent-encode a single-segment Vault name (Transit key name, etc.). A key
   * name must never contain a `/`; reject it rather than silently splitting into
   * sub-paths.
   */
  private encodeSegment(name: string): string {
    if (name.includes('/')) {
      throw new InternalServerErrorException(`Invalid Vault key name "${name}" — must not contain '/'`);
    }
    // The URL parser would resolve it, also when it is encoded.
    if (/^\.{1,2}$/.test(name)) throw new InternalServerErrorException('Invalid Vault path — dot segment');
    return encodeURIComponent(name);
  }

  /**
   * Validate the SHAPE of a parsed Vault JSON response before any field is fed
   * into crypto. Vault's responses are nested (`{ data: { data: { value } } }`
   * for KV reads, `{ data: { ciphertext } }` for Transit encrypt, etc.); a
   * malformed or tampered body would otherwise either crash with an opaque
   * `cannot read property of undefined` or — worse — feed `undefined` into a
   * decrypt. The `assertObject` / `assertString` / `assertNumber` helpers below
   * check one hop at a time (composed to walk the nested accessor) and throw a
   * typed InternalServerErrorException naming the operation if any hop is missing
   * or the leaf is the wrong type. NO field VALUE is included in the error (it may
   * be ciphertext / a token) — only the operation name + which key was malformed.
   */
  private assertObject(value: unknown, op: string, where: string): Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new InternalServerErrorException(`Vault ${op} returned a malformed response (expected an object at ${where})`);
    }
    return value as Record<string, unknown>;
  }

  private assertString(value: unknown, op: string, where: string): string {
    if (typeof value !== 'string') {
      throw new InternalServerErrorException(`Vault ${op} returned a malformed response (expected a string at ${where})`);
    }
    return value;
  }

  private assertNumber(value: unknown, op: string, where: string): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new InternalServerErrorException(`Vault ${op} returned a malformed response (expected a number at ${where})`);
    }
    return value;
  }

  // ---------------------------------------------------------------------------
  // KV v2 high-level methods
  //
  // `path` is the SUFFIX under the `secret/` KV mount — e.g. `orgs/<orgId>/<refId>`.
  // The `secret/data/` (KV v2 data endpoint) prefix is added internally so callers
  // never embed it in stored paths. This matches the contract of the lower-level
  // kv* helpers below and keeps DB rows independent of the mount name.
  //
  // These methods auto-emit a SecretAccessLog entry via deps.recordAccess; use
  // them when audit logging is desired. Use the kvReadVersion/kvWriteVersion/
  // kvDelete helpers when audit is handled separately or not needed.
  // ---------------------------------------------------------------------------

  async read(path: string, ctx: AccessContext): Promise<string> {
    const encodedPath = this.encodePath(path);
    return this.execute<string>(path, ctx, SecretAccessActionENUM.READ, async (token) => {
      const res = await this.vaultFetch(
        `${this.deps.baseUrl}/v1/secret/data/${encodedPath}`,
        {
          headers: { 'X-Vault-Token': token },
        },
        'read',
      );
      if (res.status === 401 || res.status === 403) return { kind: 'auth-error', status: res.status };
      if (!res.ok) return { kind: 'error', status: res.status };
      const body: unknown = await res.json();
      const data = this.assertObject(this.assertObject(this.assertObject(body, 'read', 'root').data, 'read', 'data').data, 'read', 'data.data');
      return { kind: 'ok', value: this.assertString(data.value, 'read', 'data.data.value') };
    });
  }

  /** `read` with the version of the value, for `writeAtVersion`, and when Vault made it. Without a value it is null; the version is 0 if there never was one. */
  async readWithVersion(path: string, ctx: AccessContext): Promise<StoredVersion> {
    const encodedPath = this.encodePath(path);
    return this.execute<StoredVersion>(path, ctx, SecretAccessActionENUM.READ, async (token) => {
      const res = await this.vaultFetch(`${this.deps.baseUrl}/v1/secret/data/${encodedPath}`, { headers: { 'X-Vault-Token': token } }, 'read');
      if (res.status === 401 || res.status === 403) return { kind: 'auth-error', status: res.status };
      if (!res.ok && res.status !== 404) return { kind: 'error', status: res.status };
      // A 404 says the version too when the last value was deleted.
      const { data } = this.assertObject(await res.json(), 'read', 'root');
      if (res.status === 404) {
        const metadata = (data as { metadata?: Record<string, unknown> } | null | undefined)?.metadata;
        return { kind: 'ok', value: { value: null, ...(metadata ? this.versionOf(metadata) : { version: 0, writtenAt: null }) } };
      }
      const outer = this.assertObject(data, 'read', 'data');
      const value = this.assertString(this.assertObject(outer.data, 'read', 'data.data').value, 'read', 'data.data.value');
      return { kind: 'ok', value: { value, ...this.versionOf(this.assertObject(outer.metadata, 'read', 'data.metadata')) } };
    });
  }

  private versionOf(metadata: Record<string, unknown>): Omit<StoredVersion, 'value'> {
    const writtenAt = typeof metadata.created_time === 'string' ? new Date(metadata.created_time) : null;
    return { version: this.assertNumber(metadata.version, 'read', 'data.metadata.version'), writtenAt: writtenAt && !Number.isNaN(writtenAt.getTime()) ? writtenAt : null };
  }

  /** Writes only when the path still has this version (0: nothing). Returns the new version, or null when somebody else wrote meanwhile. */
  async writeAtVersion(path: string, value: string, version: number, ctx: AccessContext): Promise<number | null> {
    const encodedPath = this.encodePath(path);
    return this.execute<number | null>(path, ctx, SecretAccessActionENUM.WRITE, async (token) => {
      const res = await this.vaultFetch(
        `${this.deps.baseUrl}/v1/secret/data/${encodedPath}`,
        {
          method: 'POST',
          headers: { 'X-Vault-Token': token, 'Content-Type': 'application/json' },
          body: JSON.stringify({ options: { cas: version }, data: { value } }),
        },
        'write',
      );
      if (res.status === 401 || res.status === 403) return { kind: 'auth-error', status: res.status };
      if (res.status === 400 && (await res.text()).includes('check-and-set')) return { kind: 'ok', value: null };
      if (!res.ok) return { kind: 'error', status: res.status };
      const data = this.assertObject(this.assertObject(await res.json(), 'write', 'root').data, 'write', 'data');
      return { kind: 'ok', value: this.assertNumber(data.version, 'write', 'data.version') };
    });
  }

  async write(path: string, value: string, ctx: AccessContext): Promise<void> {
    const encodedPath = this.encodePath(path);
    await this.execute<void>(path, ctx, SecretAccessActionENUM.WRITE, async (token) => {
      const res = await this.vaultFetch(
        `${this.deps.baseUrl}/v1/secret/data/${encodedPath}`,
        {
          method: 'POST',
          headers: { 'X-Vault-Token': token, 'Content-Type': 'application/json' },
          body: JSON.stringify({ data: { value } }),
        },
        'write',
      );
      if (res.status === 401 || res.status === 403) return { kind: 'auth-error', status: res.status };
      if (!res.ok) return { kind: 'error', status: res.status };
      return { kind: 'ok', value: undefined };
    });
  }

  async delete(path: string, ctx: AccessContext): Promise<void> {
    const encodedPath = this.encodePath(path);
    await this.execute<void>(path, ctx, SecretAccessActionENUM.DELETE, async (token) => {
      const res = await this.vaultFetch(
        `${this.deps.baseUrl}/v1/secret/data/${encodedPath}`,
        {
          method: 'DELETE',
          headers: { 'X-Vault-Token': token },
        },
        'delete',
      );
      if (res.status === 401 || res.status === 403) return { kind: 'auth-error', status: res.status };
      if (!res.ok) return { kind: 'error', status: res.status };
      return { kind: 'ok', value: undefined };
    });
  }

  /**
   * PURGE a KV-v2 path: `DELETE /v1/secret/metadata/<path>` irreversibly removes
   * EVERY version of the secret plus the path's metadata, in one call.
   *
   * This is NOT `delete()` above. `delete()` hits the KV-v2 *data* endpoint,
   * which soft-deletes only the CURRENT version — every prior version stays
   * readable via `kvReadVersion(path, n)` and the path's metadata persists. That
   * is the right primitive for "retire this value", and the wrong one for
   * "this secret is gone": a rotated Phase-1 ref's original plaintext, and every
   * pre-update value, remain recoverable by anyone who can reach Vault.
   *
   * Use this wherever the contract is destruction rather than retirement — the
   * user-facing hard delete, and the compensating cleanup after a failed create
   * (where the path was minted for a `secretRefId` that will never exist).
   *
   * Routed through `execute()` like `delete()` so it keeps the same
   * SecretAccessLog emission, auth-error classification and service-token
   * refresh-and-retry behaviour.
   */
  async kvDeleteMetadata(path: string, ctx: AccessContext, recordAccess = this.deps.recordAccess): Promise<void> {
    const encodedPath = this.encodePath(path);
    await this.execute<void>(
      path,
      ctx,
      SecretAccessActionENUM.DELETE,
      async (token) => {
        const res = await this.vaultFetch(
          `${this.deps.baseUrl}/v1/secret/metadata/${encodedPath}`,
          {
            method: 'DELETE',
            headers: { 'X-Vault-Token': token },
          },
          'kvDeleteMetadata',
        );
        if (res.status === 401 || res.status === 403) return { kind: 'auth-error', status: res.status };
        // 404 means the path is already gone — the desired end state, not a failure.
        if (res.status === 404) return { kind: 'ok', value: undefined };
        if (!res.ok) return { kind: 'error', status: res.status };
        return { kind: 'ok', value: undefined };
      },
      recordAccess,
    );
  }

  /** Removes these versions for ever; the path and its count of versions stay. Vault passes over numbers that it does not have. */
  async destroyVersions(path: string, versions: number[], ctx: AccessContext): Promise<void> {
    const encodedPath = this.encodePath(path);
    await this.execute<void>(path, ctx, SecretAccessActionENUM.DELETE, async (token) => {
      const res = await this.vaultFetch(`${this.deps.baseUrl}/v1/secret/destroy/${encodedPath}`, { method: 'POST', headers: { 'X-Vault-Token': token, 'Content-Type': 'application/json' }, body: JSON.stringify({ versions }) }, 'destroyVersions');
      if (res.status === 401 || res.status === 403) return { kind: 'auth-error', status: res.status };
      if (!res.ok) return { kind: 'error', status: res.status };
      return { kind: 'ok', value: undefined };
    });
  }

  // ---------------------------------------------------------------------------
  // Transit engine methods
  // ---------------------------------------------------------------------------

  async transitCreateKey(name: string): Promise<void> {
    const res = await this.serviceTokenFetch(
      `${this.deps.baseUrl}/v1/transit/keys/${this.encodeSegment(name)}`,
      (token) => ({
        method: 'POST',
        headers: { 'X-Vault-Token': token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'aes256-gcm96', exportable: false, allow_plaintext_backup: false }),
      }),
      'transitCreateKey',
    );
    if (!res.ok) throw this.statusFailure('transitCreateKey', res.status);
  }

  async transitEncrypt(keyName: string, plaintext: Buffer): Promise<string> {
    // Always the service-token path — encrypt is a parent-AppRole (KEK-wrap)
    // operation, so it gets the SVC-BUG-007 refresh-and-retry via serviceTokenFetch
    // like every other write method here. (transitDecrypt is the only child-token
    // method; it deliberately does NOT route through serviceTokenFetch.)
    const res = await this.serviceTokenFetch(
      `${this.deps.baseUrl}/v1/transit/encrypt/${this.encodeSegment(keyName)}`,
      (token) => ({
        method: 'POST',
        headers: { 'X-Vault-Token': token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ plaintext: plaintext.toString('base64') }),
      }),
      'transitEncrypt',
    );
    if (!res.ok) throw this.statusFailure('transitEncrypt', res.status);
    const data = this.assertObject(this.assertObject(await res.json(), 'transitEncrypt', 'root').data, 'transitEncrypt', 'data');
    return this.assertString(data.ciphertext, 'transitEncrypt', 'data.ciphertext');
  }

  /**
   * Decrypt using a per-request child token (NOT the parent AppRole).
   * Per spec §6.2, the caller (OrgVaultService) mints the child token via
   * tokenCreate() with org-scoped policies and passes it here. This method
   * uses that supplied token directly in X-Vault-Token — the parent AppRole
   * is never consulted for this call.
   */
  async transitDecrypt(keyName: string, ciphertext: string, opts: { childToken: string }): Promise<Buffer> {
    const res = await this.vaultFetch(
      `${this.deps.baseUrl}/v1/transit/decrypt/${this.encodeSegment(keyName)}`,
      {
        method: 'POST',
        headers: { 'X-Vault-Token': opts.childToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ciphertext }),
      },
      'transitDecrypt',
    );
    if (!res.ok) throw this.statusFailure('transitDecrypt', res.status);
    const data = this.assertObject(this.assertObject(await res.json(), 'transitDecrypt', 'root').data, 'transitDecrypt', 'data');
    return Buffer.from(this.assertString(data.plaintext, 'transitDecrypt', 'data.plaintext'), 'base64');
  }

  /**
   * Decrypt using the SERVICE (parent AppRole) token — the `transitEncrypt`
   * counterpart to the per-request-child-token `transitDecrypt` above.
   *
   * RES-X-4 (K_derived sealed persistence): the ONLY caller is org-unseal
   * (`org-unseal-<orgId>` Transit key), never `org-kek-<orgId>`. Per spec §5.1,
   * the unseal decrypt deliberately uses the parent token instead of minting a
   * per-request child token — a child token scoped by `org_id` metadata buys
   * nothing on Vault OSS (no `token.metadata.*` policy templating, bug #35) and
   * the unseal runs before any per-org request context exists to mint one
   * from. Routes through `serviceTokenFetch` for the same refresh-and-retry on
   * 401/403 every other parent-token method gets.
   */
  async transitDecryptServiceToken(keyName: string, ciphertext: string): Promise<Buffer> {
    const res = await this.serviceTokenFetch(
      `${this.deps.baseUrl}/v1/transit/decrypt/${this.encodeSegment(keyName)}`,
      (token) => ({
        method: 'POST',
        headers: { 'X-Vault-Token': token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ciphertext }),
      }),
      'transitDecryptServiceToken',
    );
    if (!res.ok) throw this.statusFailure('transitDecryptServiceToken', res.status);
    const data = this.assertObject(this.assertObject(await res.json(), 'transitDecryptServiceToken', 'root').data, 'transitDecryptServiceToken', 'data');
    return Buffer.from(this.assertString(data.plaintext, 'transitDecryptServiceToken', 'data.plaintext'), 'base64');
  }

  async transitRotateKey(keyName: string): Promise<void> {
    const res = await this.serviceTokenFetch(
      `${this.deps.baseUrl}/v1/transit/keys/${this.encodeSegment(keyName)}/rotate`,
      (token) => ({
        method: 'POST',
        headers: { 'X-Vault-Token': token, 'Content-Type': 'application/json' },
      }),
      'transitRotateKey',
    );
    if (!res.ok) throw this.statusFailure('transitRotateKey', res.status);
  }

  /**
   * Read the Transit key's CURRENT `latest_version`.
   *
   * Vault is the authority on the KEK version, not `organization_vaults`. Every
   * rotation path used to derive the new version as `orgVault.kekVersion + 1`
   * without ever asking Vault, which is only true while the two are in step —
   * exactly what a rotation that failed part-way breaks. Reading the real value
   * is what lets a retry recognise a rotation Vault already applied instead of
   * rotating a second time (RW-SVC; see OrgVaultService.applyTransitRotation).
   *
   * Throws (like every sibling here) rather than returning a sentinel: a caller
   * that cannot learn the true version must not proceed to guess one.
   */
  async transitReadLatestVersion(keyName: string): Promise<number> {
    return this.readTransitKeyVersion(keyName, 'latest_version', 'transitReadLatestVersion');
  }

  /** The lowest version of a Transit key that Vault still decrypts with. */
  async transitReadMinDecryptionVersion(keyName: string): Promise<number> {
    return this.readTransitKeyVersion(keyName, 'min_decryption_version', 'transitReadMinDecryptionVersion');
  }

  private async readTransitKeyVersion(keyName: string, field: 'latest_version' | 'min_decryption_version', op: string): Promise<number> {
    const res = await this.serviceTokenFetch(
      `${this.deps.baseUrl}/v1/transit/keys/${this.encodeSegment(keyName)}`,
      (token) => ({
        method: 'GET',
        headers: { 'X-Vault-Token': token },
      }),
      op,
    );
    if (!res.ok) throw this.statusFailure(op, res.status);
    const data = this.assertObject(this.assertObject(await res.json(), op, 'root').data, op, 'data');
    const version = this.assertNumber(data[field], op, `data.${field}`);
    if (!Number.isInteger(version) || version < 1) {
      throw new InternalServerErrorException(`Vault ${op} returned a malformed response (expected a positive integer at data.${field})`);
    }
    return version;
  }

  async transitConfigKey(keyName: string, opts: { minDecryptionVersion?: number }): Promise<void> {
    // Validate the optional field BEFORE the request: `JSON.stringify` drops an
    // `undefined` value, so an absent minDecryptionVersion would POST `{}` — which
    // Vault accepts as a 2xx no-op, silently configuring nothing. Fail loudly on
    // undefined / non-positive-integer so an invalid call is a caught error rather
    // than a phantom success. (vaultclient-1-3)
    const minDecryptionVersion = opts.minDecryptionVersion;
    if (typeof minDecryptionVersion !== 'number' || !Number.isInteger(minDecryptionVersion) || minDecryptionVersion < 1) {
      throw new InternalServerErrorException('Vault transitConfigKey requires a positive integer minDecryptionVersion');
    }
    const res = await this.serviceTokenFetch(
      `${this.deps.baseUrl}/v1/transit/keys/${this.encodeSegment(keyName)}/config`,
      (token) => ({
        method: 'POST',
        headers: { 'X-Vault-Token': token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ min_decryption_version: minDecryptionVersion }),
      }),
      'transitConfigKey',
    );
    if (!res.ok) throw this.statusFailure('transitConfigKey', res.status);
  }

  /**
   * List every Transit key name currently known to Vault.
   *
   * Vault LIST endpoints use a non-standard `LIST` HTTP verb; we use the
   * documented `GET ?list=true` alias so this works with stock `fetch` (which
   * does not allow arbitrary HTTP methods). Returns `[]` on a 404 — Vault
   * returns 404 when the mount has zero keys, which is a "successfully listed
   * nothing" answer, NOT an error.
   *
   * Used by `OrgVaultReconcilerService` on boot to detect rows in
   * `organization_vaults` whose `transitKeyName` no longer exists in Vault
   * (bug #38 — STRANDED detection after dev re-init).
   */
  async transitListKeys(): Promise<string[]> {
    const res = await this.serviceTokenFetch(
      `${this.deps.baseUrl}/v1/transit/keys?list=true`,
      (token) => ({
        method: 'GET',
        headers: { 'X-Vault-Token': token },
      }),
      'transitListKeys',
    );
    if (res.status === 404) return [];
    if (!res.ok) throw this.statusFailure('transitListKeys', res.status);
    const data = this.assertObject(this.assertObject(await res.json(), 'transitListKeys', 'root').data, 'transitListKeys', 'data');
    const keys = data.keys;
    if (keys === undefined || keys === null) return [];
    if (!Array.isArray(keys) || keys.some((k) => typeof k !== 'string')) {
      throw new InternalServerErrorException('Vault transitListKeys returned a malformed response (expected a string[] at data.keys)');
    }
    return keys as string[];
  }

  // ---------------------------------------------------------------------------
  // KV v2 methods
  // ---------------------------------------------------------------------------

  async kvWriteVersion(path: string, value: string): Promise<{ version: number }> {
    const res = await this.serviceTokenFetch(
      `${this.deps.baseUrl}/v1/secret/data/${this.encodePath(path)}`,
      (token) => ({
        method: 'POST',
        headers: { 'X-Vault-Token': token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ data: { value } }),
      }),
      'kvWriteVersion',
    );
    if (!res.ok) throw this.statusFailure('kvWriteVersion', res.status);
    const data = this.assertObject(this.assertObject(await res.json(), 'kvWriteVersion', 'root').data, 'kvWriteVersion', 'data');
    return { version: this.assertNumber(data.version, 'kvWriteVersion', 'data.version') };
  }

  async kvReadVersion(path: string, version?: number): Promise<{ value: string; version: number }> {
    const encodedPath = this.encodePath(path);
    const url = version !== undefined ? `${this.deps.baseUrl}/v1/secret/data/${encodedPath}?version=${version}` : `${this.deps.baseUrl}/v1/secret/data/${encodedPath}`;
    const res = await this.serviceTokenFetch(
      url,
      (token) => ({
        method: 'GET',
        headers: { 'X-Vault-Token': token },
      }),
      'kvReadVersion',
    );
    // 404 is semantically distinct from a transient failure: Vault has no data
    // at this path. Callers (e.g. resolveSecretsForRun) catch this and surface
    // a clearer SECRET_VALUE_MISSING error instead of a generic 500.
    if (res.status === 404) throw new NotFoundException('Vault has no data at the requested path');
    if (!res.ok) throw this.statusFailure('kvReadVersion', res.status);
    const body = this.assertObject(await res.json(), 'kvReadVersion', 'root');
    const outer = this.assertObject(body.data, 'kvReadVersion', 'data');
    const inner = this.assertObject(outer.data, 'kvReadVersion', 'data.data');
    const metadata = this.assertObject(outer.metadata, 'kvReadVersion', 'data.metadata');
    return {
      value: this.assertString(inner.value, 'kvReadVersion', 'data.data.value'),
      version: this.assertNumber(metadata.version, 'kvReadVersion', 'data.metadata.version'),
    };
  }

  /**
   * Vault has no single "rollback" API. This method fetches the target version
   * with GET /v1/secret/data/<path>?version=<v>, then writes its value as a
   * new current version via POST /v1/secret/data/<path>. The net effect is
   * that the KV path's current version now has the content from the old version,
   * while the full version history is preserved.
   */
  async kvRollback(path: string, version: number): Promise<void> {
    const old = await this.kvReadVersion(path, version);
    await this.kvWriteVersion(path, old.value);
  }

  async kvDestroyVersions(path: string, versions: number[]): Promise<void> {
    const res = await this.serviceTokenFetch(
      `${this.deps.baseUrl}/v1/secret/destroy/${this.encodePath(path)}`,
      (token) => ({
        method: 'POST',
        headers: { 'X-Vault-Token': token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ versions }),
      }),
      'kvDestroyVersions',
    );
    if (!res.ok) throw this.statusFailure('kvDestroyVersions', res.status);
  }

  /**
   * Persist arbitrary string→string `custom_metadata` on a KV-v2 path (Vault's
   * `POST /v1/secret/metadata/<path>` endpoint, a merge-update on the metadata
   * object). Used by the migration task to durably record the pre-migration KV
   * version BEFORE it overwrites the path with ciphertext, so a crash that loses
   * the in-memory `prevVersion` doesn't strand the sweeper guessing `latest-1`.
   * custom_metadata is NOT secret material — it stores only an integer version.
   */
  async kvWriteCustomMetadata(path: string, customMetadata: Record<string, string>): Promise<void> {
    const res = await this.serviceTokenFetch(
      `${this.deps.baseUrl}/v1/secret/metadata/${this.encodePath(path)}`,
      (token) => ({
        method: 'POST',
        headers: { 'X-Vault-Token': token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ custom_metadata: customMetadata }),
      }),
      'kvWriteCustomMetadata',
    );
    if (!res.ok) throw this.statusFailure('kvWriteCustomMetadata', res.status);
  }

  /** The number of the last version written to a KV-v2 path, 0 when there is none. Does not read the value. */
  async kvCurrentVersion(path: string): Promise<number> {
    const res = await this.serviceTokenFetch(`${this.deps.baseUrl}/v1/secret/metadata/${this.encodePath(path)}`, (token) => ({ method: 'GET', headers: { 'X-Vault-Token': token } }), 'kvCurrentVersion');
    if (res.status === 404) return 0;
    if (!res.ok) throw this.statusFailure('kvCurrentVersion', res.status);
    const data = this.assertObject(this.assertObject(await res.json(), 'kvCurrentVersion', 'root').data, 'kvCurrentVersion', 'data');
    return this.assertNumber(data.current_version, 'kvCurrentVersion', 'data.current_version');
  }

  /**
   * Read the `custom_metadata` map off a KV-v2 path (`GET /v1/secret/metadata/<path>`).
   * Returns `{}` on 404 (no metadata yet) and validates the response shape before
   * use. The map is non-secret routing data only.
   */
  async kvReadCustomMetadata(path: string): Promise<Record<string, string>> {
    const res = await this.serviceTokenFetch(
      `${this.deps.baseUrl}/v1/secret/metadata/${this.encodePath(path)}`,
      (token) => ({
        method: 'GET',
        headers: { 'X-Vault-Token': token },
      }),
      'kvReadCustomMetadata',
    );
    if (res.status === 404) return {};
    if (!res.ok) throw this.statusFailure('kvReadCustomMetadata', res.status);
    const data = this.assertObject(this.assertObject(await res.json(), 'kvReadCustomMetadata', 'root').data, 'kvReadCustomMetadata', 'data');
    const custom = data.custom_metadata;
    if (custom === undefined || custom === null) return {};
    const obj = this.assertObject(custom, 'kvReadCustomMetadata', 'data.custom_metadata');
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === 'string') out[k] = v;
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // System policy methods
  // ---------------------------------------------------------------------------

  /**
   * Idempotently install (or overwrite) an ACL policy.
   *
   * Used by `VaultPolicyProvisionerService` at svc boot to write the
   * `svc-org-vault-decrypt` policy without requiring an operator to follow
   * the manual `vault-deployment.md` §9.4 runbook step (closes #33).
   *
   * Vault's API endpoint is `PUT /v1/sys/policies/acl/<name>` — a PUT
   * unconditionally replaces the policy body, so re-running on every boot
   * costs one round-trip but converges on the intended state regardless of
   * what was there before.
   */
  async writePolicy(name: string, policyBody: string): Promise<void> {
    const res = await this.serviceTokenFetch(
      `${this.deps.baseUrl}/v1/sys/policies/acl/${pathSegment('policy name', name)}`,
      (token) => ({
        method: 'PUT',
        headers: { 'X-Vault-Token': token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ policy: policyBody }),
      }),
      'writePolicy',
    );
    if (!res.ok) throw this.statusFailure(`writePolicy(${name})`, res.status);
  }

  // ---------------------------------------------------------------------------
  // Identity + Token methods
  // ---------------------------------------------------------------------------

  /** Makes the entity, or finds it when an earlier attempt has made it: Vault answers then with 204 and no body (web-910-02). */
  async identityCreateEntity(name: string, metadata: Record<string, string>): Promise<{ entityId: string }> {
    let res = await this.serviceTokenFetch(
      `${this.deps.baseUrl}/v1/identity/entity`,
      (token) => ({
        method: 'POST',
        headers: { 'X-Vault-Token': token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, metadata }),
      }),
      'identityCreateEntity',
    );
    if (res.status === 204) {
      res = await this.serviceTokenFetch(`${this.deps.baseUrl}/v1/identity/entity/name/${encodeURIComponent(name)}`, (token) => ({ method: 'GET', headers: { 'X-Vault-Token': token } }), 'identityCreateEntity');
    }
    if (!res.ok) throw this.statusFailure('identityCreateEntity', res.status);
    const data = this.assertObject(this.assertObject(await res.json(), 'identityCreateEntity', 'root').data, 'identityCreateEntity', 'data');
    return { entityId: this.assertString(data.id, 'identityCreateEntity', 'data.id') };
  }

  /**
   * Mint a child token with org-scoped policies. The caller (OrgVaultService)
   * passes this token to transitDecrypt() for decrypt operations, ensuring
   * the token's metadata.org_id matches the Transit key's org per spec §6.2.
   */
  async tokenCreate(opts: { policies: string[]; metadata: Record<string, string>; ttlSeconds: number }): Promise<{ clientToken: string }> {
    // Vault's POST /auth/token/create accepts the metadata map under the field
    // name `meta` (NOT `metadata`); when called with `metadata` Vault silently
    // ignores the field with a warning, leaving the minted token's metadata
    // null and breaking any templated policy that references
    // `{{token.metadata.<key>}}` (the policy-side field name is `metadata`,
    // even though the API-input field name is `meta` — a long-standing Vault
    // inconsistency). The internal map is still queryable as `token.metadata`
    // in policy templating after the rename.
    const res = await this.serviceTokenFetch(
      `${this.deps.baseUrl}/v1/auth/token/create`,
      (token) => ({
        method: 'POST',
        headers: { 'X-Vault-Token': token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ policies: opts.policies, meta: opts.metadata, ttl: `${opts.ttlSeconds}s` }),
      }),
      'tokenCreate',
    );
    if (!res.ok) throw this.statusFailure('tokenCreate', res.status);
    const auth = this.assertObject(this.assertObject(await res.json(), 'tokenCreate', 'root').auth, 'tokenCreate', 'auth');
    return { clientToken: this.assertString(auth.client_token, 'tokenCreate', 'auth.client_token') };
  }

  /**
   * Coarse, SECRET-FREE classification of a transport/parse failure, used for the
   * audit row's `errorReason` and the operational log line. Never includes a field
   * VALUE: the `assertObject`/`assertString`/`assertNumber` errors already exclude values, and a raw `err.message`
   * could in principle carry op-specific detail, so we key off the typed
   * `vaultStatus` / `err.name` only. The audit row is the system of record; the
   * thrown error itself still propagates to the caller unchanged.
   */
  private classifyTransportFailure(err: unknown): string {
    if (err instanceof VaultUnavailableException) {
      return 'Vault unreachable';
    }
    if (err instanceof VaultOperationError) {
      // vaultStatus 0 is the timeout sentinel (see vaultFetch); any other value is
      // a real Vault HTTP status carried through.
      return err.vaultStatus === 0 ? 'Vault request timed out' : `Vault ${err.vaultStatus}`;
    }
    if (err instanceof Error) {
      return `Vault transport error (${err.name})`;
    }
    return 'Vault transport error';
  }

  private async execute<T>(
    path: string,
    ctx: AccessContext,
    action: SecretAccessActionENUM,
    op: (token: string) => Promise<{ kind: 'ok'; value: T } | { kind: 'error'; status: number } | { kind: 'auth-error'; status: number }>,
    recordAccess = this.deps.recordAccess,
  ): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt++) {
      let result: { kind: 'ok'; value: T } | { kind: 'error'; status: number } | { kind: 'auth-error'; status: number };
      try {
        // RES-SVC-13: `getToken()` moved INSIDE the audited try. It performs the
        // AppRole login when the token cache is cold, so a Vault outage with a
        // cold token threw from here — before any audit row was written — and
        // the access attempt vanished entirely, defeating the SVC-SEC-012
        // control this catch exists to enforce ("a failed access attempt must
        // never vanish"). Same treatment, same re-throw of the original error.
        const token = await this.deps.tokenProvider.getToken();
        result = await op(token);
      } catch (err) {
        // F2 / SVC-SEC-012: a transport-level failure throws out of `op` BEFORE any
        // of the discriminated-union branches below record an audit row — a Vault
        // timeout (VaultOperationError, vaultStatus 0), a raw fetch failure
        // (ECONNREFUSED → TypeError), or an assertObject/assertString/assertNumber/res.json() parse throw.
        // Left un-audited, an HTTP 500 records succeeded:false while a
        // timeout/parse-failure vanished from the trail — inconsistent with
        // SVC-SEC-012 ("a failed access attempt must never vanish"). Record the
        // failure, then RE-THROW the ORIGINAL error unchanged so every caller
        // contract holds (VaultOperationError vaultStatus===404 → NOT_CONFIGURED,
        // the timeout's typed rejection, a raw fetch TypeError). This does NOT
        // retry: a throw is not an auth-error, so the single-attempt /
        // no-forceRefresh behaviour for a hung Vault is unchanged. recordAccess is
        // awaited bare, matching the status-branch handlers below (its prod sink
        // swallows its own errors — the "never throws" contract).
        const errorReason = this.classifyTransportFailure(err);
        this.logger.warn(`Vault ${action} failed at the transport/parse layer (${errorReason}) — recording failed access`);
        await recordAccess({ ...ctx, action, succeeded: false, errorReason, ts: new Date() });
        throw err;
      }
      if (result.kind === 'ok') {
        // SVC-SEC-012: await so the Phase-1 access-log write completes (or fails +
        // ERROR-logs) before the vault op returns — no fire-and-forget silent drop.
        // recordAccess never throws, so the op's success is unaffected.
        await recordAccess({ ...ctx, action, succeeded: true, ts: new Date() });
        return result.value;
      }
      if (result.kind === 'auth-error') {
        if (attempt === 0) {
          // RES-SVC-13: the re-login on a 401/403 is another cold-login site
          // that could throw un-audited. Record the auth failure first, then
          // refresh — so a Vault outage during the retry leaves a trail either
          // way, and a forceRefresh throw propagates with the row already
          // written rather than instead of it.
          try {
            await this.deps.tokenProvider.forceRefresh();
          } catch (err) {
            const errorReason = this.classifyTransportFailure(err);
            this.logger.warn(`Vault ${action} token refresh failed (${errorReason}) — recording failed access`);
            await recordAccess({ ...ctx, action: SecretAccessActionENUM.AUTH_FAILED, succeeded: false, errorReason, ts: new Date() });
            throw err;
          }
          continue;
        }
        await recordAccess({
          ...ctx,
          action: SecretAccessActionENUM.AUTH_FAILED,
          succeeded: false,
          errorReason: `Vault ${result.status}`,
          ts: new Date(),
        });
        throw new VaultOperationError(`Vault auth failed (${result.status})`, result.status);
      }
      await recordAccess({
        ...ctx,
        action,
        succeeded: false,
        errorReason: `Vault ${result.status}`,
        ts: new Date(),
      });
      // Vault answered, but with its own failure. 5xx means Vault is not
      // serving — the same condition as an unreachable Vault from the caller's
      // point of view, so it gets the same retryable 503 (RES-SVC-5). 4xx is a
      // decision (no such secret, denied) and stays a 500-shaped
      // VaultOperationError, which existing `vaultStatus === 404` call sites
      // depend on.
      if (result.status >= 500) {
        throw new VaultUnavailableException(`Vault ${action} failed (${result.status})`, result.status);
      }
      throw new VaultOperationError(`Vault ${action} failed (${result.status})`, result.status);
    }
    // Unreachable — loop always returns or throws.
    throw new InternalServerErrorException('Vault operation exhausted attempts');
  }
}
