import * as https from 'node:https';
import * as http from 'node:http';
import { createHash } from 'node:crypto';
import { BadRequestException, HttpException, HttpStatus, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ConnectorAuthTypeENUM, ConnectorInstance, FlowRun, RunStatusENUM, SecretRef } from '@kineticflux/shared-dto';
import { VaultClient } from '../../secretRefs/services/vault.client.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { ConnectorRegistryService } from '../services/connectorRegistry.service.js';
import { AdpProxyRequestDTO } from './adpProxy.request.dto.js';
import { AdpRefusedError } from './adpReached.js';
import { adpApiBase, adpTokenUrl, DEFAULT_ADP_REGION, isAdpRegion, type AdpRegion } from './adpRegions.js';
// Shared credential helpers (single source of truth — do NOT re-implement locally;
// see credentials/helpers.ts). throwClassifiedMintError/isTransientMintError map
// transient IdP/transport failures to 503 (retryable) and genuine 4xx to 400,
// exactly as every other JIT-mint vendor does.
import { readMetadataString, requireFieldFromMerged, throwClassifiedMintError } from './credentials/helpers.js';
import { isTransientMintError, TransientMintError } from './mintErrorClassifier.js';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';
import { readingForRun } from '../../orgVault/vaultRunContext.js';
import { findWithReplicaFallback } from '../../shared/db/findWithReplicaFallback.js';

// ─── Public constants (also exported for tests) ───────────────────────────────

/**
 * Safety margin for token cache expiry — evict a cached token when it has
 * less than this much time remaining. Prevents using a token that expires
 * mid-flight. 10 minutes matches GOOGLE_TOKEN_EXPIRY_SAFETY_MS pattern.
 */
export const ADP_TOKEN_EXPIRY_SAFETY_MS = 10 * 60 * 1000;

/**
 * Maximum ADP API response size (bytes). Requests that produce a larger body
 * are aborted to prevent memory exhaustion. Mirrors the runner's 10 MB cap.
 */
export const ADP_RESPONSE_MAX_BYTES = 10 * 1024 * 1024; // 10 MB

/**
 * Whole-CHAIN deadline (ms) across every leg of one proxied request: mint + resource +
 * (when the token is refused) re-mint + retry. Every leg takes what is left of it, and a leg that would
 * start past it is refused (transient → 503) instead of being dispatched.
 *
 * The runner gives up on this route after 30 s (`INTERNAL_REQUEST_TIMEOUT_MS` in its
 * `svcInternalAgent.ts`). svc has to be done before that: work that goes on after it is
 * a write that ADP does and the runner reports as failed, and may send again. The rest
 * is for the way there and back, the guards included. (svc-028-02)
 *
 * The clock starts at the top of executeForRun, so the DB lookups and the Vault
 * credential resolve are inside the budget too: what this bounds is how long svc
 * holds the caller, not just how long it talks to ADP.
 */
export const ADP_CHAIN_DEADLINE_MS = requirePosIntEnv('ADP_CHAIN_DEADLINE_MS', process.env['ADP_CHAIN_DEADLINE_MS'], 25_000, 1_000, 28_000);

/**
 * Connect-phase bound (ms), deliberately far below the chain deadline.
 *
 * A blackholed ADP host otherwise burns a full leg budget before anyone learns
 * the TCP/TLS handshake never completed — and with the 401 retry, two of them.
 * A host that is up answers the handshake in tens of milliseconds, so 5 s is
 * generous; a host that is down now costs 5 s instead of the whole deadline.
 */
export const ADP_CONNECT_TIMEOUT_MS = requirePosIntEnv('ADP_CONNECT_TIMEOUT_MS', process.env['ADP_CONNECT_TIMEOUT_MS'], 5_000, 100);

/**
 * Cap on the in-process token cache.
 *
 * The Map was unbounded and keyed by connectorInstanceId, so its ceiling was
 * "every ADP instance across every org that has ever run" — held indefinitely,
 * each entry containing a bearer token. Bounded FIFO with an expired-first
 * sweep: exceeding the cap costs a re-mint, never a leak.
 */
export const ADP_TOKEN_CACHE_MAX_ENTRIES = requirePosIntEnv('ADP_TOKEN_CACHE_MAX_ENTRIES', process.env['ADP_TOKEN_CACHE_MAX_ENTRIES'], 500, 1);

/**
 * Budget for the next leg of the chain: whatever is left of the whole-chain deadline.
 *
 * Throws `TransientMintError` when the deadline has already passed — the shared
 * classifier maps that to 503 (retryable), which is the honest answer: svc ran
 * out of time, the request may well succeed on a retry. Refusing here is the
 * point; dispatching a leg that cannot finish inside the budget is how the
 * ~120 s worst case happened.
 */
export function legTimeoutMs(deadlineAt: number, now: number = Date.now()): number {
  const remaining = deadlineAt - now;
  if (remaining <= 0) {
    throw new TransientMintError(`ADP proxy exceeded its ${ADP_CHAIN_DEADLINE_MS}ms overall deadline before the next call could start`);
  }
  return remaining;
}

// ─── Allowed HTTP methods ─────────────────────────────────────────────────────

const ALLOWED_METHODS: ReadonlySet<string> = new Set(['GET', 'POST', 'PATCH', 'PUT', 'DELETE']);

// ─── Helpers ─────────────────────────────────────────────────────────────────
//
// `readMetadataString` and `requireFieldFromMerged` are imported from
// credentials/helpers.ts (the shared single source of truth). They were
// previously re-implemented byte-for-byte here and had silently drifted before —
// centralised as of adpproxyserv-1-3.

/**
 * Reject path traversal sequences that would escape the ADP API path namespace.
 * Belt-and-suspenders on top of the DTO regex — the regex alone can't catch
 * mixed-case percent-encoding like `%2E`.
 */
export function assertSafePath(path: string): void {
  const lower = path.toLowerCase();
  // Reject traversal sequences AND consecutive slashes. `//` can't redirect the
  // host (it stays that of the region), but a `//evil.com`-style path is malformed and
  // lets a caller probe ADP's path-normalization behaviour as an oracle
  // (SEC-ADP review SEV-M). A leading single `/` is required by the DTO regex.
  if (lower.includes('..') || lower.includes('%2e') || lower.includes('%2f') || path.includes('//')) {
    throw new AdpRefusedError('request', 'ADP proxy path contains a forbidden sequence (.. / %2e / %2f / //)');
  }
}

function throwMintError(connectorInstanceId: string, err: unknown): never {
  try {
    throwClassifiedMintError('ADP', connectorInstanceId, err);
  } catch (classified) {
    throw classified instanceof BadRequestException ? new AdpRefusedError('credentials', classified.message) : classified;
  }
}

/**
 * ADP refused the token, so it did nothing. That is a 401, but by the first known issue of
 * https://developers.adp.com/articles/general/access-tokens at present a 400 with `invalid_request`. An
 * error of the API itself has a confirmMessage and no `error`.
 */
function isTokenRefused({ statusCode, body }: MtlsResponse): boolean {
  if (statusCode === 401) return true;
  if (statusCode !== 400 || typeof body !== 'object' || body === null) return false;
  const { error } = body as { error?: unknown };
  return error === 'invalid_request' || error === 'invalid_token';
}

// ─── mTLS HTTP layer ──────────────────────────────────────────────────────────

export interface MtlsRequestOptions {
  /** Full URL including protocol, host, path, and query. */
  url: string;
  method: string;
  headers: Record<string, string>;
  /** PEM-encoded client certificate for mTLS. NEVER log. */
  cert: string;
  /** PEM-encoded private key for mTLS. NEVER log. */
  key: string;
  /** Of an encrypted `key`. NEVER log. */
  passphrase?: string;
  /**
   * Pre-serialized request body bytes. If present, also set the appropriate
   * Content-Type and Content-Length in `headers`.
   */
  rawBody?: Buffer;
  /** Whole-request bound for THIS leg. */
  timeoutMs: number;
  /** Connect-phase bound, clamped to `timeoutMs`. Defaults to {@link ADP_CONNECT_TIMEOUT_MS}. */
  connectTimeoutMs?: number;
  /** Called once the connection is up: from here on, ADP may have received the request. */
  onConnected?: () => void;
}

export interface MtlsResponse {
  statusCode: number;
  body: unknown;
}

/** The connection failed, not the request: the same call may work a moment later. */
const TRANSPORT_ERROR_CODES: ReadonlySet<string> = new Set(['ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH']);

/**
 * Judges by the code: for a closed connection Node says "socket hang up" or "aborted",
 * and nothing at all when several addresses failed. (svc-028-03)
 */
function transportError(what: string, err: NodeJS.ErrnoException): Error {
  if (!err.code || !TRANSPORT_ERROR_CODES.has(err.code)) return new Error(`${what}: ${err.message}`);
  return new TransientMintError(`${what}: ${err.message.includes(err.code) ? err.message : `${err.code} ${err.message}`.trim()}`);
}

/**
 * Perform a single HTTPS request with a client certificate (mTLS).
 *
 * Uses `node:https` (svc has no undici dep). The cert/key are passed directly
 * in the request options so they are used for the TLS handshake. Enforces a
 * whole-request timeout and a response-body size cap.
 *
 * SECURITY: cert/key/tokens must NEVER appear in error messages or log lines.
 *
 * Exported so that tests can jest.mock('node:https') and control the behaviour.
 */
export function mtlsRequest(opts: MtlsRequestOptions): Promise<MtlsResponse> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(opts.url);
    const { timeoutMs } = opts;
    // Never let the connect bound exceed the leg budget — with a nearly-spent
    // chain deadline the leg budget is the smaller of the two.
    const connectTimeoutMs = Math.min(opts.connectTimeoutMs ?? ADP_CONNECT_TIMEOUT_MS, timeoutMs);

    const reqOptions: https.RequestOptions = {
      hostname: parsed.hostname,
      port: parsed.port ? parseInt(parsed.port, 10) : 443,
      path: parsed.pathname + (parsed.search ?? ''),
      method: opts.method,
      headers: opts.headers,
      cert: opts.cert,
      key: opts.key,
      passphrase: opts.passphrase,
      rejectUnauthorized: true,
    };

    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;

    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      clearTimeout(connectTimer);
      fn();
    };

    const req = https.request(reqOptions, (res: http.IncomingMessage) => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;

      res.on('data', (chunk: Buffer) => {
        totalBytes += chunk.length;
        if (totalBytes > ADP_RESPONSE_MAX_BYTES) {
          req.destroy(new Error(`ADP proxy response exceeded ${ADP_RESPONSE_MAX_BYTES} byte limit`));
          return;
        }
        chunks.push(chunk);
      });

      res.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        let parsedBody: unknown = rawBody;
        try {
          parsedBody = JSON.parse(rawBody);
        } catch {
          // Non-JSON body — return the raw string as-is.
        }
        settle(() => {
          resolve({
            statusCode: res.statusCode ?? 0,
            body: parsedBody,
          });
        });
      });

      res.on('error', (err: Error) => {
        settle(() => reject(transportError('ADP proxy response stream error', err)));
      });
    });

    timer = setTimeout(() => {
      settle(() => {
        req.destroy();
        // A whole-request timeout is transient/retryable — mark it explicitly with
        // TransientMintError so the shared classifier maps it to 503, independent of
        // the exact prose wording (the "timed out" string alone does not match the
        // regex). Node-level transport errors carry ECONNREFUSED/ETIMEDOUT/etc. and
        // are matched by message; the byte-limit abort stays a plain Error (genuine).
        reject(new TransientMintError(`ADP proxy request timed out after ${timeoutMs}ms`));
      });
    }, timeoutMs);
    // Allow the process to exit even if a timeout is pending (test hygiene).
    timer.unref();

    // Fast connect-phase bound, from now until the TLS handshake is done. Not
    // `req.setTimeout`: that one starts when the TCP connection is up and goes on
    // until the first byte of the answer, so it never saw a host that drops the
    // packets and ended every call ADP took longer over. (svc-028-01)
    const connectTimer = setTimeout(() => {
      settle(() => {
        req.destroy();
        reject(new TransientMintError(`ADP proxy connect timed out after ${connectTimeoutMs}ms`));
      });
    }, connectTimeoutMs);
    connectTimer.unref();

    const connected = (): void => {
      clearTimeout(connectTimer);
      opts.onConnected?.();
    };
    req.on('socket', (socket) => {
      // A connection the agent kept has its handshake behind it.
      if (req.reusedSocket) connected();
      else socket.once('secureConnect', connected);
    });

    req.on('error', (err: Error) => {
      settle(() => reject(transportError('ADP proxy request error', err)));
    });

    if (opts.rawBody) {
      req.write(opts.rawBody);
    }
    req.end();
  });
}

/**
 * A write failed after the connection was up, so ADP may have done it. There is no
 * idempotency key to send, so it must not become a 503, which the runner tries again.
 */
class WriteOutcomeUnknownError extends Error {
  constructor(cause: unknown) {
    super(`${cause instanceof Error ? cause.message : 'unknown error'}; the change may have been carried out at ADP, so it is not tried again`, { cause });
    this.name = 'WriteOutcomeUnknownError';
  }
}

/**
 * Transport-level failures (network blip / timeout) are transient → 503 (retryable),
 * classified via the SAME shared helper the mint path uses; a genuine error is a 400.
 * Neither says that a write may have been done, and the runner reads a 400 as proof that
 * it was not: that is a 424. (svc-936-01) mtlsRequest never puts cert/key/token in `msg`.
 */
function resourceCallFailure(what: string, err: unknown, msg: string): HttpException {
  if (err instanceof WriteOutcomeUnknownError) return new HttpException(`${what} failed: ${msg}`, HttpStatus.FAILED_DEPENDENCY);
  if (isTransientMintError(err)) return new ServiceUnavailableException(`${what} temporarily unavailable: ${msg}`);
  return new BadRequestException(`${what} failed: ${msg}`);
}

// ─── Token cache entry ────────────────────────────────────────────────────────

interface TokenCacheEntry {
  token: string;
  /** Epoch-ms when the token expires (as reported by `expires_in` from ADP). */
  expiresAt: number;
  /** `adpCredentialsId` of the credentials it was minted with. */
  credentialsId: string;
}

// ─── ADP credential shape (loaded from Vault + metadata) ─────────────────────

interface AdpCreds {
  clientId: string;
  /** NEVER log. */
  clientSecret: string;
  /** NEVER log. */
  certificatePem: string;
  /** NEVER log. */
  privateKeyPem: string;
  /** Of an encrypted `privateKeyPem`. NEVER log. */
  privateKeyPassphrase?: string;
  region: AdpRegion;
}

/**
 * Tells one set of credentials from another. The user can change them on the same
 * connection, in any of the replicas, and the token of the old ones is still good. (svc-028-04)
 */
export function adpCredentialsId(creds: AdpCreds): string {
  return createHash('sha256')
    .update(JSON.stringify([creds.clientId, creds.clientSecret, creds.certificatePem, creds.privateKeyPem, creds.privateKeyPassphrase, creds.region]))
    .digest('hex');
}

// ─── Service ─────────────────────────────────────────────────────────────────

/**
 * AdpProxyService — svc-side mTLS egress proxy for ADP API calls.
 *
 * The runner sends a request spec (`method`, `path`, `query?`, `body?`);
 * this service performs the full OAuth token mint (via mTLS) and the resource
 * call (also via mTLS) to ADP on the runner's behalf. cert/key/clientSecret
 * NEVER leave svc.
 *
 * SSRF controls:
 *  1. Both hosts come from the fixed table in adpRegions.ts — never runner-supplied.
 *  2. The region of the connection only picks a row of it; an unknown one is refused.
 *  3. Path is validated against a safe charset + traversal rejection.
 *  4. Method is restricted to GET/POST/PATCH/PUT/DELETE.
 *  5. Response capped at 10 MB, a 5s connect bound and a 25s deadline
 *     across the whole mint+resource+retry chain.
 *  6. Org binding: lookup is scoped to the org that owns the run (via
 *     X-KF-Run-Id → FlowRun.organizationId).
 *  7. cert/key/clientSecret/token are never logged (not even on errors).
 *
 * Spec: meta/todo_and_plans/_archive/2026-06-02-adp-mtls-egress-proxy.md
 */
@Injectable()
export class AdpProxyService {
  private readonly logger = new Logger(AdpProxyService.name);

  /**
   * Per-instance token cache. Map key = connectorInstanceId.
   * Tokens are evicted when they have less than ADP_TOKEN_EXPIRY_SAFETY_MS
   * remaining validity.
   */
  readonly tokenCache = new Map<string, TokenCacheEntry>();

  constructor(
    @InjectRepository(FlowRun, 'read')
    private readonly flowRunRead: Repository<FlowRun>,
    // RES-SVC-12r: primary fallback for a replica miss on the bootstrap lookup.
    @InjectRepository(FlowRun)
    private readonly flowRunPrimary: Repository<FlowRun>,
    @InjectRepository(ConnectorInstance, 'read')
    private readonly instanceRead: Repository<ConnectorInstance>,
    @InjectRepository(SecretRef, 'read')
    private readonly secretRefRead: Repository<SecretRef>,
    private readonly vault: VaultClient,
    private readonly secretRefService: SecretRefService,
    private readonly connectorRegistry: ConnectorRegistryService,
  ) {}

  /**
   * Execute an ADP API request on behalf of the runner.
   *
   * @param connectorInstanceId  The ADP ConnectorInstance id.
   * @param flowRunId            The current flow run id (X-KF-Run-Id). Used to
   *                             derive the owning org and scope the instance lookup.
   * @param spec                 The validated request spec from the runner.
   * @param onReached            Told `true` as soon as ADP may have received the request,
   *                             and `false` when ADP has refused the token without doing it.
   * @returns `{ statusCode, body }` — the raw ADP response. The runner decides
   *          `raise_on_status` and pagination; svc is a dumb single-request forwarder.
   */
  async executeForRun(connectorInstanceId: string, flowRunId: string, spec: AdpProxyRequestDTO, onReached: (reached: boolean) => void = () => undefined): Promise<{ statusCode: number; body: unknown }> {
    // Start the whole-chain clock HERE, not at the first ADP call: the runner is
    // blocked on this request from this point, and the DB lookups plus the Vault
    // credential resolve below are part of what it waits for.
    const deadlineAt = Date.now() + ADP_CHAIN_DEADLINE_MS;

    // ── 1. Validate method (belt-and-suspenders — DTO already validates) ──────
    if (!ALLOWED_METHODS.has(spec.method)) {
      throw new AdpRefusedError('request', `ADP proxy: method '${spec.method}' is not allowed`);
    }

    // ── 2. Validate path for traversal sequences ──────────────────────────────
    assertSafePath(spec.path);

    // ── 3. Derive org from the run (G2 IDOR pattern) ─────────────────────────
    // Cross-org by design: this is the bootstrap lookup that DISCOVERS the
    // run's org from flowRunId — mirrors the identical bootstrap pattern in
    // connectorInstanceInternal.resolveCredentialsEnvelopeForRun and
    // orgVault.resolveSecretsForRun. The `@cross-org:` marker opts this query
    // out of the dev/CI MissingOrgFilterGuard; without it every ADP proxy
    // request 500s in dev/staging.
    const run = await findWithReplicaFallback('adp_request', this.flowRunRead, this.flowRunPrimary, (repo) =>
      repo.findOne({
        where: { flowRunId },
        select: { flowRunId: true, organizationId: true, status: true },
        comment: '@cross-org: bootstrap lookup of org from runId (adp-request)',
      }),
    );
    if (!run) {
      throw new NotFoundException(`Run ${flowRunId} not found`);
    }
    if (run.status !== RunStatusENUM.RUNNING) {
      throw new ServiceUnavailableException(`Run ${flowRunId} is not running`);
    }

    // ── 4. Load connector instance — org-scoped ───────────────────────────────
    const instance = await this.instanceRead.findOne({
      where: { connectorInstanceId, organizationId: run.organizationId },
      relations: { connector: true },
    });
    if (!instance) {
      throw new NotFoundException(`ConnectorInstance ${connectorInstanceId} not found`);
    }

    if (!instance.enabled) {
      throw new AdpRefusedError('disabled', `ConnectorInstance ${connectorInstanceId} is disabled`);
    }

    const authType: ConnectorAuthTypeENUM | undefined = instance.authType ?? instance.connector?.authType;
    if (authType !== ConnectorAuthTypeENUM.MTLS_OAUTH2) {
      throw new BadRequestException(`ADP proxy only supports MTLS_OAUTH2 ConnectorInstances (got '${authType ?? 'undefined'}')`);
    }

    // ── 4b. Assert the connector is actually ADP (defense-in-depth) ───────────
    // authType alone does NOT identify a vendor (documented project lesson). Below,
    // loadAdpCreds hardcodes getSchema('adp') and this service POSTs the instance's
    // mTLS cert to the hosts of ADP. MTLS_OAUTH2 is ADP-exclusive today, but a
    // future second MTLS_OAUTH2 vendor's cert must NOT be sent to ADP under the ADP
    // schema. Fail-closed BEFORE any schema lookup or cert materialisation.
    const vendor = instance.connector?.vendor;
    if (vendor !== 'adp') {
      throw new BadRequestException(`ADP proxy: ConnectorInstance ${connectorInstanceId} is not an ADP connector (vendor='${vendor ?? 'undefined'}')`);
    }

    // ── 5. Load ADP credentials from Vault ───────────────────────────────────
    const creds = await readingForRun(flowRunId, () => this.loadAdpCreds(connectorInstanceId, instance));

    // ── 6. Get or mint access token (cached) ──────────────────────────────────
    let token = this.getCachedToken(connectorInstanceId, creds);
    if (!token) {
      token = await this.mintToken(connectorInstanceId, creds, deadlineAt);
    }

    // ── 7. Build the resource URL ─────────────────────────────────────────────
    // Host is that of the region — never taken from the runner.
    const resourceUrl = `${adpApiBase(creds.region)}${spec.path}${spec.query ? '?' + spec.query : ''}`;

    this.logger.debug(`ADP proxy: ${spec.method} ${resourceUrl} for instance=${connectorInstanceId}`);

    // ── 8. Execute the resource call ──────────────────────────────────────────
    let result: MtlsResponse;
    try {
      result = await this.doResourceRequest(resourceUrl, spec.method, token, creds, deadlineAt, onReached, spec.body);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'unknown error';
      this.logger.error(`ADP proxy resource call failed for instance=${connectorInstanceId}: ${msg}`);
      throw resourceCallFailure('ADP proxy resource call', err, msg);
    }

    // ── 9. Token refused → re-mint once + retry ───────────────────────────────────
    if (isTokenRefused(result)) {
      onReached(false);
      this.logger.debug(`ADP proxy: token refused with ${result.statusCode}, re-minting token for instance=${connectorInstanceId}`);
      this.invalidateCachedToken(connectorInstanceId);

      let freshToken: string;
      try {
        freshToken = await this.mintToken(connectorInstanceId, creds, deadlineAt);
      } catch (mintErr) {
        const msg = mintErr instanceof Error ? mintErr.message : 'unknown error';
        this.logger.error(`ADP proxy token re-mint failed for instance=${connectorInstanceId}: ${msg}`);
        // ADP cannot be reached at the moment. To the runner a 401 means wrong credentials. (svc-028-05)
        if (mintErr instanceof ServiceUnavailableException) throw mintErr;
        // The runner sees the terminal state, which it knows by the 401.
        return { statusCode: 401, body: result.body };
      }

      try {
        result = await this.doResourceRequest(resourceUrl, spec.method, freshToken, creds, deadlineAt, onReached, spec.body);
      } catch (retryErr) {
        const msg = retryErr instanceof Error ? retryErr.message : 'unknown error';
        this.logger.error(`ADP proxy retry resource call failed for instance=${connectorInstanceId}: ${msg}`);
        throw resourceCallFailure('ADP proxy resource call (retry)', retryErr, msg);
      }
    }

    // Return the raw response — runner decides raise_on_status + pagination.
    return { statusCode: result.statusCode, body: result.body };
  }

  // ─── Private helpers ───────────────────────────────────────────────────────

  /**
   * Build and execute the mTLS resource request to ADP.
   * JSON-encodes `body` for write methods.
   */
  private async doResourceRequest(url: string, method: string, token: string, creds: AdpCreds, deadlineAt: number, onReached: (reached: boolean) => void, body?: unknown): Promise<MtlsResponse> {
    // Throws (transient → 503) when the chain deadline is already spent, so an
    // over-budget leg is refused rather than dispatched.
    const timeoutMs = legTimeoutMs(deadlineAt);

    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
    };

    let rawBody: Buffer | undefined;
    if (method !== 'GET' && method !== 'DELETE' && method !== 'HEAD' && body !== undefined) {
      rawBody = Buffer.from(JSON.stringify(body), 'utf8');
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(rawBody.length);
    }

    let connected = false;
    try {
      return await mtlsRequest({
        url,
        method,
        headers,
        cert: creds.certificatePem,
        key: creds.privateKeyPem,
        passphrase: creds.privateKeyPassphrase,
        rawBody,
        timeoutMs,
        onConnected: () => {
          connected = true;
          onReached(true);
        },
      });
    } catch (err) {
      if (connected && method !== 'GET') throw new WriteOutcomeUnknownError(err);
      throw err;
    }
  }

  /**
   * Load ADP credentials from Vault + instance metadata using a schema-driven
   * merge (vault wins on overlap) so the field-location map is not hard-coded —
   * the same pattern the connector materialisers use. Field presence is enforced
   * via the shared `requireFieldFromMerged` helper.
   *
   * SECURITY: never log the returned creds object. The returned interface
   * carries cert/key/clientSecret.
   */
  private async loadAdpCreds(connectorInstanceId: string, instance: ConnectorInstance): Promise<AdpCreds> {
    if (!instance.secretRefId) {
      throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} has no associated SecretRef — cannot load ADP credentials`);
    }

    const secretRef = await this.secretRefRead.findOne({
      where: {
        secretRefId: instance.secretRefId,
        organizationId: instance.organizationId,
        isActive: true,
      },
    });
    if (!secretRef) {
      throw new NotFoundException(`SecretRef ${instance.secretRefId} for ConnectorInstance ${connectorInstanceId} not found`);
    }

    // Decrypt via Phase-aware resolve — handles Phase 1 (plaintext KV) and
    // Phase 2 (Transit-wrapped DEK + AES-GCM) so Phase-2 orgs' ADP credentials
    // are not returned as raw ciphertext (XC-secrets-F1).
    let rawValue: string;
    try {
      rawValue = await this.secretRefService.resolve(instance.organizationId, instance.secretRefId, 'adp-proxy');
    } catch (err) {
      // Do NOT include the vault path or any credential material in the message.
      this.logger.error(`ADP proxy: failed to read Vault secret for ConnectorInstance ${connectorInstanceId}: ${(err as Error).message}`);
      throw err;
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawValue) as Record<string, unknown>;
    } catch {
      throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is not valid JSON`);
    }

    // Schema-driven merge: vault wins on overlap (same pattern the materialisers use).
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

    const schema = this.connectorRegistry.getSchema('adp');
    const require = (key: string): string => requireFieldFromMerged(connectorInstanceId, schema, merged, key);

    const region = readMetadataString(instance.metadata, 'region') ?? DEFAULT_ADP_REGION;
    if (!isAdpRegion(region)) throw new AdpRefusedError('credentials', `ConnectorInstance ${connectorInstanceId} has an unknown ADP region '${region}'`);
    const passphrase = merged['privateKeyPassphrase'];

    return {
      clientId: require('clientId'),
      clientSecret: require('clientSecret'),
      certificatePem: require('certificatePem'),
      privateKeyPem: require('privateKeyPem'),
      ...(typeof passphrase === 'string' && passphrase !== '' ? { privateKeyPassphrase: passphrase } : {}),
      region,
    };
  }

  /**
   * Mint an ADP OAuth access token using the client_credentials grant over mTLS.
   * Caches the result per connectorInstanceId.
   *
   * SECURITY: clientSecret appears only in `rawBody` which is a Buffer — never
   * stored in a named variable that would show up in a stack trace or log line.
   * The returned token is also never logged.
   */
  private async mintToken(connectorInstanceId: string, creds: AdpCreds, deadlineAt: number): Promise<string> {
    this.logger.debug(`ADP proxy: minting token for instance=${connectorInstanceId}`);

    // Build form body — client credentials grant over mTLS.
    // clientSecret is only in the buffer and never in a log-eligible variable.
    const rawBody = Buffer.from(`grant_type=client_credentials&client_id=${encodeURIComponent(creds.clientId)}&client_secret=${encodeURIComponent(creds.clientSecret)}`, 'utf8');

    let resp: MtlsResponse;
    try {
      // Inside the try so an already-spent chain deadline is classified by the
      // same helper as any other transient mint failure (→ 503), not leaked raw.
      const timeoutMs = legTimeoutMs(deadlineAt);
      resp = await mtlsRequest({
        url: adpTokenUrl(creds.region),
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Content-Length': String(rawBody.length),
          Accept: 'application/json',
        },
        cert: creds.certificatePem,
        key: creds.privateKeyPem,
        passphrase: creds.privateKeyPassphrase,
        rawBody,
        timeoutMs,
      });
    } catch (err) {
      // Transport/network failures (ECONNREFUSED/ETIMEDOUT/timeout) are transient →
      // 503 (retryable); genuine failures stay 400. Classified via the SAME shared
      // helper every other JIT-mint vendor uses. mtlsRequest never puts
      // clientSecret/cert/key in the error message, so `err` is secret-free here.
      throwMintError(connectorInstanceId, err);
    }

    if (resp.statusCode < 200 || resp.statusCode >= 300) {
      // ADP's `error_description` can carry diagnostic context (e.g. client id /
      // cert serial). Log it to svc ops logs, but hand a GENERIC, secret-free
      // message to the runner so it isn't echoed into flow-run error output
      // (SEC-ADP review SEV-L). Classify status via the shared helper: a 5xx from
      // the IdP is a transient outage → 503 (retryable); a 4xx is a genuine
      // credential/config problem → 400.
      const errorDesc = resp.body != null && typeof resp.body === 'object' && 'error_description' in (resp.body as Record<string, unknown>) ? String((resp.body as Record<string, unknown>).error_description) : `HTTP ${resp.statusCode}`;
      this.logger.warn(`ADP token mint returned ${resp.statusCode} for ConnectorInstance ${connectorInstanceId}: ${errorDesc}`);
      throwMintError(connectorInstanceId, new Error(`ADP token mint returned HTTP ${resp.statusCode}`));
    }

    const tokenBody = resp.body as Record<string, unknown>;
    if (typeof tokenBody?.access_token !== 'string' || !tokenBody.access_token) {
      throw new BadRequestException(`ADP token response did not include an access_token for ConnectorInstance ${connectorInstanceId}`);
    }

    const accessToken: string = tokenBody.access_token;
    const expiresIn = typeof tokenBody.expires_in === 'number' ? tokenBody.expires_in : 3600;
    const expiresAt = Date.now() + expiresIn * 1000;

    this.cacheToken(connectorInstanceId, { token: accessToken, expiresAt, credentialsId: adpCredentialsId(creds) });
    this.logger.debug(`ADP proxy: token minted and cached for instance=${connectorInstanceId}, expiresIn=${expiresIn}s`);

    return accessToken;
  }

  /** Return the cached token if it is of these credentials and still valid within the safety margin; else null. */
  getCachedToken(connectorInstanceId: string, creds: AdpCreds): string | null {
    const entry = this.tokenCache.get(connectorInstanceId);
    if (entry?.credentialsId !== adpCredentialsId(creds)) return null;
    // Evict when the token has LESS than the safety margin remaining (strict >).
    if (Date.now() + ADP_TOKEN_EXPIRY_SAFETY_MS > entry.expiresAt) {
      this.tokenCache.delete(connectorInstanceId);
      return null;
    }
    return entry.token;
  }

  /**
   * Write a token into the bounded cache.
   *
   * Sweeps entries that are already past the expiry safety margin first — during
   * normal operation that alone keeps the map small — then, if still at the cap,
   * evicts oldest-inserted first (Map preserves insertion order). Deleting the
   * key before setting keeps a refreshed token from holding its original,
   * now-stale, position in that order.
   *
   * Overflow costs a re-mint on the evicted instance's next call, never a leak.
   */
  private cacheToken(connectorInstanceId: string, entry: TokenCacheEntry): void {
    const now = Date.now();
    for (const [id, cached] of this.tokenCache) {
      if (now + ADP_TOKEN_EXPIRY_SAFETY_MS > cached.expiresAt) this.tokenCache.delete(id);
    }
    this.tokenCache.delete(connectorInstanceId);
    while (this.tokenCache.size >= ADP_TOKEN_CACHE_MAX_ENTRIES) {
      const oldest = this.tokenCache.keys().next();
      if (oldest.done) break;
      this.tokenCache.delete(oldest.value);
    }
    this.tokenCache.set(connectorInstanceId, entry);
  }

  /** Evict the cached token for this instance (called on 401). */
  private invalidateCachedToken(connectorInstanceId: string): void {
    this.tokenCache.delete(connectorInstanceId);
  }
}
