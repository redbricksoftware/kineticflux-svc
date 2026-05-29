import { Injectable, InternalServerErrorException, Logger, NotFoundException } from '@nestjs/common';
import { SecretAccessActionENUM, SecretAccessActorTypeENUM, SecretAccessSourceENUM } from '@kineticflux/shared-dto';
import type { VaultTokenProvider } from './vaultTokenProvider.js';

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
  recordAccess: (entry: SecretAccessLogEntry) => void;
}

@Injectable()
export class VaultClient {
  private readonly logger = new Logger(VaultClient.name);

  constructor(private readonly deps: VaultClientDeps) {}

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
    return this.execute<string>(path, ctx, SecretAccessActionENUM.READ, async (token) => {
      const res = await fetch(`${this.deps.baseUrl}/v1/secret/data/${path}`, {
        headers: { 'X-Vault-Token': token },
      });
      if (res.status === 401 || res.status === 403) return { kind: 'auth-error', status: res.status };
      if (!res.ok) return { kind: 'error', status: res.status };
      const body = (await res.json()) as { data: { data: { value: string } } };
      return { kind: 'ok', value: body.data.data.value };
    });
  }

  async write(path: string, value: string, ctx: AccessContext): Promise<void> {
    await this.execute<void>(path, ctx, SecretAccessActionENUM.WRITE, async (token) => {
      const res = await fetch(`${this.deps.baseUrl}/v1/secret/data/${path}`, {
        method: 'POST',
        headers: { 'X-Vault-Token': token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ data: { value } }),
      });
      if (res.status === 401 || res.status === 403) return { kind: 'auth-error', status: res.status };
      if (!res.ok) return { kind: 'error', status: res.status };
      return { kind: 'ok', value: undefined };
    });
  }

  async delete(path: string, ctx: AccessContext): Promise<void> {
    await this.execute<void>(path, ctx, SecretAccessActionENUM.DELETE, async (token) => {
      const res = await fetch(`${this.deps.baseUrl}/v1/secret/data/${path}`, {
        method: 'DELETE',
        headers: { 'X-Vault-Token': token },
      });
      if (res.status === 401 || res.status === 403) return { kind: 'auth-error', status: res.status };
      if (!res.ok) return { kind: 'error', status: res.status };
      return { kind: 'ok', value: undefined };
    });
  }

  // ---------------------------------------------------------------------------
  // Transit engine methods
  // ---------------------------------------------------------------------------

  async transitCreateKey(name: string): Promise<void> {
    const token = await this.deps.tokenProvider.getToken();
    const res = await fetch(`${this.deps.baseUrl}/v1/transit/keys/${name}`, {
      method: 'POST',
      headers: { 'X-Vault-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'aes256-gcm96', exportable: false, allow_plaintext_backup: false }),
    });
    if (!res.ok) throw new InternalServerErrorException(`Vault transitCreateKey failed (${res.status})`);
  }

  async transitEncrypt(keyName: string, plaintext: Buffer, opts?: { childToken?: string }): Promise<string> {
    const token = opts?.childToken ?? (await this.deps.tokenProvider.getToken());
    const res = await fetch(`${this.deps.baseUrl}/v1/transit/encrypt/${keyName}`, {
      method: 'POST',
      headers: { 'X-Vault-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ plaintext: plaintext.toString('base64') }),
    });
    if (!res.ok) throw new InternalServerErrorException(`Vault transitEncrypt failed (${res.status})`);
    const body = (await res.json()) as { data: { ciphertext: string } };
    return body.data.ciphertext;
  }

  /**
   * Decrypt using a per-request child token (NOT the parent AppRole).
   * Per spec §6.2, the caller (OrgVaultService) mints the child token via
   * tokenCreate() with org-scoped policies and passes it here. This method
   * uses that supplied token directly in X-Vault-Token — the parent AppRole
   * is never consulted for this call.
   */
  async transitDecrypt(keyName: string, ciphertext: string, opts: { childToken: string }): Promise<Buffer> {
    const res = await fetch(`${this.deps.baseUrl}/v1/transit/decrypt/${keyName}`, {
      method: 'POST',
      headers: { 'X-Vault-Token': opts.childToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ciphertext }),
    });
    if (!res.ok) throw new InternalServerErrorException(`Vault transitDecrypt failed (${res.status})`);
    const body = (await res.json()) as { data: { plaintext: string } };
    return Buffer.from(body.data.plaintext, 'base64');
  }

  async transitRotateKey(keyName: string): Promise<void> {
    const token = await this.deps.tokenProvider.getToken();
    const res = await fetch(`${this.deps.baseUrl}/v1/transit/keys/${keyName}/rotate`, {
      method: 'POST',
      headers: { 'X-Vault-Token': token, 'Content-Type': 'application/json' },
    });
    if (!res.ok) throw new InternalServerErrorException(`Vault transitRotateKey failed (${res.status})`);
  }

  async transitConfigKey(keyName: string, opts: { minDecryptionVersion?: number }): Promise<void> {
    const token = await this.deps.tokenProvider.getToken();
    const res = await fetch(`${this.deps.baseUrl}/v1/transit/keys/${keyName}/config`, {
      method: 'POST',
      headers: { 'X-Vault-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ min_decryption_version: opts.minDecryptionVersion }),
    });
    if (!res.ok) throw new InternalServerErrorException(`Vault transitConfigKey failed (${res.status})`);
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
    const token = await this.deps.tokenProvider.getToken();
    const res = await fetch(`${this.deps.baseUrl}/v1/transit/keys?list=true`, {
      method: 'GET',
      headers: { 'X-Vault-Token': token },
    });
    if (res.status === 404) return [];
    if (!res.ok) throw new InternalServerErrorException(`Vault transitListKeys failed (${res.status})`);
    const body = (await res.json()) as { data: { keys: string[] } };
    return body.data.keys ?? [];
  }

  // ---------------------------------------------------------------------------
  // KV v2 methods
  // ---------------------------------------------------------------------------

  async kvWriteVersion(path: string, value: string): Promise<{ version: number }> {
    const token = await this.deps.tokenProvider.getToken();
    const res = await fetch(`${this.deps.baseUrl}/v1/secret/data/${path}`, {
      method: 'POST',
      headers: { 'X-Vault-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: { value } }),
    });
    if (!res.ok) throw new InternalServerErrorException(`Vault kvWriteVersion failed (${res.status})`);
    const body = (await res.json()) as { data: { version: number } };
    return { version: body.data.version };
  }

  async kvReadVersion(path: string, version?: number): Promise<{ value: string; version: number }> {
    const token = await this.deps.tokenProvider.getToken();
    const url = version !== undefined ? `${this.deps.baseUrl}/v1/secret/data/${path}?version=${version}` : `${this.deps.baseUrl}/v1/secret/data/${path}`;
    const res = await fetch(url, {
      method: 'GET',
      headers: { 'X-Vault-Token': token },
    });
    // 404 is semantically distinct from a transient failure: Vault has no data
    // at this path. Callers (e.g. resolveSecretsForRun) catch this and surface
    // a clearer SECRET_VALUE_MISSING error instead of a generic 500.
    if (res.status === 404) throw new NotFoundException(`Vault has no data at path "${path}"`);
    if (!res.ok) throw new InternalServerErrorException(`Vault kvReadVersion failed (${res.status})`);
    const body = (await res.json()) as { data: { data: { value: string }; metadata: { version: number } } };
    return { value: body.data.data.value, version: body.data.metadata.version };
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
    const token = await this.deps.tokenProvider.getToken();
    const res = await fetch(`${this.deps.baseUrl}/v1/secret/destroy/${path}`, {
      method: 'POST',
      headers: { 'X-Vault-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ versions }),
    });
    if (!res.ok) throw new InternalServerErrorException(`Vault kvDestroyVersions failed (${res.status})`);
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
    const token = await this.deps.tokenProvider.getToken();
    const res = await fetch(`${this.deps.baseUrl}/v1/sys/policies/acl/${encodeURIComponent(name)}`, {
      method: 'PUT',
      headers: { 'X-Vault-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ policy: policyBody }),
    });
    if (!res.ok) throw new InternalServerErrorException(`Vault writePolicy(${name}) failed (${res.status})`);
  }

  // ---------------------------------------------------------------------------
  // Identity + Token methods
  // ---------------------------------------------------------------------------

  async identityCreateEntity(name: string, metadata: Record<string, string>): Promise<{ entityId: string }> {
    const token = await this.deps.tokenProvider.getToken();
    const res = await fetch(`${this.deps.baseUrl}/v1/identity/entity`, {
      method: 'POST',
      headers: { 'X-Vault-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, metadata }),
    });
    if (!res.ok) throw new InternalServerErrorException(`Vault identityCreateEntity failed (${res.status})`);
    const body = (await res.json()) as { data: { id: string } };
    return { entityId: body.data.id };
  }

  /**
   * Mint a child token with org-scoped policies. The caller (OrgVaultService)
   * passes this token to transitDecrypt() for decrypt operations, ensuring
   * the token's metadata.org_id matches the Transit key's org per spec §6.2.
   */
  async tokenCreate(opts: { policies: string[]; metadata: Record<string, string>; ttlSeconds: number }): Promise<{ clientToken: string }> {
    const token = await this.deps.tokenProvider.getToken();
    // Vault's POST /auth/token/create accepts the metadata map under the field
    // name `meta` (NOT `metadata`); when called with `metadata` Vault silently
    // ignores the field with a warning, leaving the minted token's metadata
    // null and breaking any templated policy that references
    // `{{token.metadata.<key>}}` (the policy-side field name is `metadata`,
    // even though the API-input field name is `meta` — a long-standing Vault
    // inconsistency). The internal map is still queryable as `token.metadata`
    // in policy templating after the rename.
    const res = await fetch(`${this.deps.baseUrl}/v1/auth/token/create`, {
      method: 'POST',
      headers: { 'X-Vault-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ policies: opts.policies, meta: opts.metadata, ttl: `${opts.ttlSeconds}s` }),
    });
    if (!res.ok) throw new InternalServerErrorException(`Vault tokenCreate failed (${res.status})`);
    const body = (await res.json()) as { auth: { client_token: string } };
    return { clientToken: body.auth.client_token };
  }

  private async execute<T>(path: string, ctx: AccessContext, action: SecretAccessActionENUM, op: (token: string) => Promise<{ kind: 'ok'; value: T } | { kind: 'error'; status: number } | { kind: 'auth-error'; status: number }>): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.deps.tokenProvider.getToken();
      const result = await op(token);
      if (result.kind === 'ok') {
        this.deps.recordAccess({ ...ctx, action, succeeded: true, ts: new Date() });
        return result.value;
      }
      if (result.kind === 'auth-error') {
        if (attempt === 0) {
          await this.deps.tokenProvider.forceRefresh();
          continue;
        }
        this.deps.recordAccess({
          ...ctx,
          action: SecretAccessActionENUM.AUTH_FAILED,
          succeeded: false,
          errorReason: `Vault ${result.status}`,
          ts: new Date(),
        });
        throw new InternalServerErrorException(`Vault auth failed (${result.status})`);
      }
      this.deps.recordAccess({
        ...ctx,
        action,
        succeeded: false,
        errorReason: `Vault ${result.status}`,
        ts: new Date(),
      });
      throw new InternalServerErrorException(`Vault ${action} failed (${result.status})`);
    }
    // Unreachable — loop always returns or throws.
    throw new InternalServerErrorException('Vault operation exhausted attempts');
  }
}
