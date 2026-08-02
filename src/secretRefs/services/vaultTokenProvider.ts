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
    return Promise.reject(new Error('StaticTokenProvider: cannot refresh a static token'));
  }
  stop(): Promise<void> {
    // no-op
    return Promise.resolve();
  }
}

import { readFile } from 'node:fs/promises';
// Runtime value import; `vault.client.ts`'s reciprocal import of
// `VaultTokenProvider` is type-only and therefore erased, so there is no ESM cycle.
import { DEFAULT_VAULT_FETCH_TIMEOUT_MS } from './vault.client.js';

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

export class AppRoleTokenProvider implements VaultTokenProvider {
  private currentToken: string | null = null;
  private renewTimer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(private readonly config: AppRoleTokenProviderConfig) {
    if (!config.baseUrl) throw new Error('AppRoleTokenProvider: baseUrl required');
    if (!config.roleId) throw new Error('AppRoleTokenProvider: roleId required');
    if (!config.secretIdFile) throw new Error('AppRoleTokenProvider: secretIdFile required');
  }

  async getToken(): Promise<string> {
    if (this.stopped) throw new Error('AppRoleTokenProvider: stopped');
    if (this.currentToken) return this.currentToken;
    return this.exchange();
  }

  async forceRefresh(): Promise<string> {
    if (this.stopped) throw new Error('AppRoleTokenProvider: stopped');
    this.currentToken = null;
    if (this.renewTimer) {
      clearTimeout(this.renewTimer);
      this.renewTimer = null;
    }
    return this.exchange();
  }

  stop(): Promise<void> {
    this.stopped = true;
    if (this.renewTimer) {
      clearTimeout(this.renewTimer);
      this.renewTimer = null;
    }
    return Promise.resolve();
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
   * The TimeoutError is re-thrown as a plain Error with an actionable message
   * (rather than the opaque platform `DOMException: The operation was aborted
   * due to timeout`). Name-checked duck-typing, not `instanceof DOMException`,
   * for the same cross-realm reason `vaultFetch` documents.
   */
  private async exchange(): Promise<string> {
    const secretId = (await readFile(this.config.secretIdFile, 'utf-8')).trim();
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
        throw new Error(`Vault AppRole login timed out after ${timeoutMs}ms`, { cause: err });
      }
      throw err;
    }
    if (!res.ok) {
      // svc-33-F5: truncate the response body before embedding it in the thrown
      // Error so that an unexpected Vault proxy response cannot flood error logs
      // or leak surprising upstream content.  The status code is the actionable
      // signal; the excerpt is for debugging.
      const rawBody = await res.text().catch(() => '');
      const excerpt = rawBody.slice(0, 200);
      throw new Error(`Vault AppRole login failed (${res.status}): ${excerpt}`);
    }
    const json = (await res.json()) as { auth: { client_token: string; lease_duration: number } };
    this.currentToken = json.auth.client_token;
    this.scheduleRenew(json.auth.lease_duration);
    return this.currentToken;
  }

  private scheduleRenew(leaseDurationSec: number): void {
    if (this.stopped) return;
    if (this.renewTimer) clearTimeout(this.renewTimer);
    const ms = Math.max(1000, Math.floor(leaseDurationSec * 1000 * 0.5));
    this.renewTimer = setTimeout(() => {
      void this.exchange().catch(() => {
        // Renewal failed — clear cached token so the next getToken() retries.
        this.currentToken = null;
      });
    }, ms);
    // Don't keep Node alive on this timer.
    this.renewTimer.unref?.();
  }
}
