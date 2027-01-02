export interface VaultTokenProvider {
  getToken(): Promise<string>;
  forceRefresh(): Promise<string>;
  stop(): Promise<void>;
}

export class StaticTokenProvider implements VaultTokenProvider {
  constructor(private readonly token: string) {
    if (!token) throw new Error('StaticTokenProvider: empty token');
  }
  getToken(): Promise<string> {
    return Promise.resolve(this.token);
  }
  forceRefresh(): Promise<string> {
    return Promise.reject(new InternalServerErrorException('StaticTokenProvider: cannot refresh a static token'));
  }
  stop(): Promise<void> {
    // no-op
    return Promise.resolve();
  }
}

import { readFile } from 'node:fs/promises';
// Runtime value import; `vault.client.ts`'s reciprocal import of
// `VaultTokenProvider` is type-only and therefore erased, so there is no ESM cycle.
import { InternalServerErrorException, Logger } from '@nestjs/common';
import { VaultUnavailableException } from './secretStore.js';
import { DEFAULT_VAULT_FETCH_TIMEOUT_MS } from './vault.client.js';
import { cleanAndCut } from '../../shared/cleanAndCut.js';

export interface AppRoleTokenProviderConfig {
  baseUrl: string;
  roleId: string;
  secretIdFile: string;
  /**
   * SVC-PERF-002: per-request bound on the AppRole login fetch. Defaults to the
   * same {@link DEFAULT_VAULT_FETCH_TIMEOUT_MS} every other Vault call uses;
   * `secretRefs.module.ts` threads the validated `VAULT_FETCH_TIMEOUT_MS` value
   * through so login and data-plane calls share one operator-set budget.
   */
  fetchTimeoutMs?: number;
}

/**
 * RES-SVC-13: backoff schedule for a FAILED token renew. The renew is a
 * re-login, and on failure the old code nulled the cached token and rescheduled
 * NOTHING — so the provider sat dead until the next request happened to call
 * `getToken()`, which then paid a synchronous login in the request path. Every
 * in-flight caller stalled behind that one cold login, during exactly the Vault
 * incident where the pod should have been quietly retrying in the background.
 *
 * Jittered so a fleet of pods whose leases expire together does not re-login in
 * lockstep against a Vault that is already struggling.
 */
const RENEW_RETRY_BASE_MS = 1_000;
const RENEW_RETRY_MAX_MS = 60_000;

export class AppRoleTokenProvider implements VaultTokenProvider {
  private currentToken: string | null = null;
  /** When Vault stops accepting `currentToken`. */
  private currentTokenEndsAt = 0;
  private renewTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  /**
   * RES-SVC-13: the in-flight login, shared by every concurrent caller.
   *
   * `getToken()` is called once per Vault operation, and a run resolving N
   * secrets calls it N times. With a cold cache — boot, post-`forceRefresh`,
   * after a failed renew — each of those started its OWN AppRole login, so a
   * single burst produced N logins against Vault, N secret_id file reads, and N
   * racing writes to `currentToken`. Single-flighting collapses them into one.
   */
  private inFlightLogin: Promise<string> | null = null;
  /** Consecutive failed renews, for the backoff above. Reset on any success. */
  private renewFailures = 0;

  private readonly logger = new Logger(AppRoleTokenProvider.name);

  constructor(private readonly config: AppRoleTokenProviderConfig) {
    if (!config.baseUrl) throw new Error('AppRoleTokenProvider: baseUrl required');
    if (!config.roleId) throw new Error('AppRoleTokenProvider: roleId required');
    if (!config.secretIdFile) throw new Error('AppRoleTokenProvider: secretIdFile required');
  }

  async getToken(): Promise<string> {
    if (this.stopped) throw new Error('AppRoleTokenProvider: stopped');
    if (this.currentToken && Date.now() < this.currentTokenEndsAt) return this.currentToken;
    return this.loginOnce();
  }

  async forceRefresh(): Promise<string> {
    if (this.stopped) throw new Error('AppRoleTokenProvider: stopped');
    this.currentToken = null;
    if (this.renewTimer) {
      clearTimeout(this.renewTimer);
      this.renewTimer = null;
    }
    // Deliberately does NOT join an in-flight login: the caller is telling us
    // the token it just used was REJECTED, so a login that started before that
    // rejection may well mint the same doomed token. Drop the shared promise and
    // start a fresh exchange, which then becomes the one other callers join.
    this.inFlightLogin = null;
    return this.loginOnce();
  }

  stop(): Promise<void> {
    this.stopped = true;
    this.inFlightLogin = null;
    if (this.renewTimer) {
      clearTimeout(this.renewTimer);
      this.renewTimer = null;
    }
    return Promise.resolve();
  }

  /**
   * RES-SVC-13: single-flight wrapper around {@link exchange}. Concurrent
   * callers share one login; the shared promise is cleared in `finally` on BOTH
   * outcomes, so a failure never sticks a rejected promise to which every later
   * caller would be permanently joined.
   */
  private loginOnce(): Promise<string> {
    this.inFlightLogin ??= this.exchange().finally(() => {
      this.inFlightLogin = null;
    });
    return this.inFlightLogin;
  }

  /**
   * SVC-PERF-002: the AppRole login is a raw `fetch`, and `getToken()` runs it
   * SYNCHRONOUSLY in the request path whenever the token cache is cold (boot,
   * after `forceRefresh`, after a failed renew). `VaultClient.vaultFetch` bounds
   * every other Vault call with `AbortSignal.timeout`; without the same bound
   * here, a hung/half-open Vault socket during login blocks the awaiting request
   * until the OS TCP timeout (minutes) — the svc-wide-outage class that was
   * fixed one layer up, reintroduced underneath it. The background renewer
   * reuses this method, so an unbounded hang there would also pin the timer's
   * promise forever.
   *
   * Failures are the same errors as those of `VaultClient` (svc-910-05), so that a
   * caller can tell a problem with Vault from any other: an unreachable or failing
   * Vault is a `VaultUnavailableException`, and a refused login a 500-class
   * `InternalServerErrorException`. Their messages can reach a client, so Vault's
   * answer and the path of the secret_id file are only logged. The TimeoutError is
   * name-checked duck-typing, not `instanceof DOMException`,
   * for the same cross-realm reason `vaultFetch` documents.
   */
  private async exchange(): Promise<string> {
    let secretId: string;
    try {
      secretId = (await readFile(this.config.secretIdFile, 'utf-8')).trim();
    } catch (err) {
      this.logger.error(`Vault AppRole secret_id file could not be read: ${(err as Error).message}`);
      throw new InternalServerErrorException('Vault AppRole login failed (no secret_id)');
    }
    const timeoutMs = this.config.fetchTimeoutMs ?? DEFAULT_VAULT_FETCH_TIMEOUT_MS;
    let res: Response;
    try {
      res = await fetch(`${this.config.baseUrl}/v1/auth/approle/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role_id: this.config.roleId, secret_id: secretId }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const errorName = err !== null && typeof err === 'object' && 'name' in err ? err.name : undefined;
      if (errorName === 'TimeoutError') {
        throw new VaultUnavailableException(`Vault AppRole login timed out after ${timeoutMs}ms`, 0);
      }
      throw new VaultUnavailableException(`Vault AppRole login could not reach Vault: ${err instanceof Error ? err.message : String(err)}`, 0);
    }
    if (!res.ok) {
      // svc-33-F5: truncate the response body so that an unexpected Vault proxy
      // response cannot flood error logs or leak surprising upstream content. The
      // status code is the actionable signal; the excerpt is for debugging.
      const rawBody = await res.text().catch(() => '');
      const excerpt = cleanAndCut(rawBody, 200);
      this.logger.warn(`Vault AppRole login failed (${res.status}): ${excerpt}`);
      const message = `Vault AppRole login failed (${res.status})`;
      throw res.status >= 500 ? new VaultUnavailableException(message, res.status) : new InternalServerErrorException(message);
    }
    const json = (await res.json()) as { auth: { client_token: string; lease_duration: number } };
    this.currentToken = json.auth.client_token;
    // A lease of 0 is one that does not end.
    this.currentTokenEndsAt = json.auth.lease_duration > 0 ? Date.now() + json.auth.lease_duration * 1000 : Infinity;
    this.scheduleRenew(json.auth.lease_duration);
    return this.currentToken;
  }

  private scheduleRenew(leaseDurationSec: number): void {
    if (this.stopped) return;
    this.renewFailures = 0;
    const ms = Math.max(1000, Math.floor(leaseDurationSec * 1000 * 0.5));
    this.armRenew(ms);
  }

  /**
   * RES-SVC-13: a failed renew now RESCHEDULES with jittered exponential
   * backoff instead of going silent. Previously it only nulled the cached token,
   * leaving no background attempt at all — the provider stayed dead until some
   * request paid a synchronous cold login in its own path.
   */
  private scheduleRenewRetry(): void {
    if (this.stopped) return;
    this.renewFailures += 1;
    const backoff = Math.min(RENEW_RETRY_MAX_MS, RENEW_RETRY_BASE_MS * 2 ** (this.renewFailures - 1));
    // Full jitter: a fleet whose leases expire together must not re-login in
    // lockstep against an already-struggling Vault.
    this.armRenew(Math.max(RENEW_RETRY_BASE_MS, Math.floor(backoff * (0.5 + Math.random() * 0.5))));
  }

  private armRenew(ms: number): void {
    if (this.renewTimer) clearTimeout(this.renewTimer);
    this.renewTimer = setTimeout(() => {
      // Route through loginOnce so a renew firing alongside a request burst
      // still produces exactly one login.
      void this.loginOnce().catch(() => {
        // The token that is there stays valid until its lease ends, so requests go on
        // with it (svc-102-03). A background attempt stays armed so recovery does not
        // depend on request traffic arriving.
        this.scheduleRenewRetry();
      });
    }, ms);
    // Don't keep Node alive on this timer.
    this.renewTimer.unref?.();
  }
}
