import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { secretStoreKind } from '../../secretRefs/secretStore.config.js';
import { isDeployedEnv } from '../../shared/config/isDeployedEnv.js';

/**
 * RES-SVC-13: bound for the two dev auto-unseal probes. This is a boot-time,
 * best-effort local convenience — a Vault that does not answer promptly should
 * cost the boot a few seconds, never the OS TCP timeout.
 */
const AUTO_UNSEAL_FETCH_TIMEOUT_MS = 3_000;

/**
 * Dev-only auto-unsealer that runs at svc boot and POSTs the local Vault's
 * unseal key to `/v1/sys/unseal` so the developer never sees the sealed-state
 * loop. Closes the user-side half of bug #39 (the script-side half is
 * `meta/scripts/vault-init.sh`, which writes the artefact file on first init).
 *
 * Lifecycle: `onModuleInit` so this runs strictly BEFORE
 * `VaultPolicyProvisionerService` and `OrgVaultReconcilerService` (both on
 * `onApplicationBootstrap`), which is the order we need — both downstream
 * services hit Vault on bootstrap and would crash svc boot if Vault is sealed.
 *
 * Production gate: `isDeployedEnv()` (production OR staging) early-returns.
 * Unseal keys in a deployed env live in a KMS / Shamir holders — we DO NOT want
 * a file-on-disk auto-unsealer there. SVC-SEC-014: this used to gate on the raw
 * `NODE_ENV === 'production'`, so it stayed ACTIVE under `NODE_ENV=staging` (a
 * deployed env the codebase otherwise treats as production-like) and would
 * auto-unseal a staging Vault from a disk file if present.
 *
 * Failure mode: best-effort + clear logging. If the artefact file is missing,
 * unreachable, or fails to parse, we log and proceed. Downstream services will
 * fail with their own clearer messages if Vault is genuinely unusable. We
 * intentionally do NOT crash boot here because:
 *   - File missing on a CI box is expected (CI provisions its own Vault).
 *   - File missing on a dev box typically means the developer is using an
 *     external Vault and doesn't want auto-unseal; crashing would be hostile.
 */
@Injectable()
export class VaultAutoUnsealerService implements OnModuleInit {
  private readonly logger = new Logger(VaultAutoUnsealerService.name);

  async onModuleInit(): Promise<void> {
    if (secretStoreKind() !== 'vault') return;
    if (isDeployedEnv()) {
      // Silent in a deployed env — this code path should never be exercised
      // there anyway, but the explicit return keeps the no-op semantics
      // audit-clear.
      return;
    }

    const vaultAddr = process.env.VAULT_ADDR;
    if (!vaultAddr) {
      this.logger.debug('VAULT_ADDR unset — skipping auto-unseal');
      return;
    }

    const initFile = process.env.KF_VAULT_INIT_FILE ?? path.join(os.homedir(), '.kineticflux', 'vault-init.json');
    if (!fs.existsSync(initFile)) {
      this.logger.debug(`No vault-init artefact at ${initFile} — skipping auto-unseal (run \`meta/scripts/vault-init.sh\` to create one)`);
      return;
    }

    // -------- read seal status --------
    let sealStatus: { sealed?: boolean; initialized?: boolean };
    try {
      // RES-SVC-13: the only two Vault fetches in the codebase with no
      // AbortSignal. This runs in a boot hook, so an unreachable-but-not-
      // refusing Vault (a half-open socket) stalled BOOT until the OS TCP
      // timeout — minutes — for what is a best-effort dev convenience.
      const res = await fetch(`${vaultAddr}/v1/sys/seal-status`, { signal: AbortSignal.timeout(AUTO_UNSEAL_FETCH_TIMEOUT_MS) });
      if (!res.ok) {
        this.logger.warn(`Vault auto-unseal skipped — seal-status returned HTTP ${res.status}`);
        return;
      }
      sealStatus = (await res.json()) as { sealed?: boolean; initialized?: boolean };
    } catch (err) {
      this.logger.warn(`Vault auto-unseal skipped — unable to reach ${vaultAddr}: ${(err as Error).message}`);
      return;
    }

    if (sealStatus.initialized === false) {
      this.logger.warn(`Vault at ${vaultAddr} is uninitialized — run \`meta/scripts/vault-init.sh\``);
      return;
    }

    if (sealStatus.sealed === false) {
      this.logger.debug(`Vault at ${vaultAddr} already unsealed — skipping`);
      return;
    }

    // -------- read key --------
    let key: string | undefined;
    try {
      const raw = fs.readFileSync(initFile, 'utf8');
      const parsed = JSON.parse(raw) as { keys?: string[] };
      key = parsed.keys?.[0];
    } catch (err) {
      this.logger.warn(`Vault auto-unseal skipped — could not read ${initFile}: ${(err as Error).message}`);
      return;
    }
    if (!key) {
      this.logger.warn(`Vault auto-unseal skipped — ${initFile} missing .keys[0]`);
      return;
    }

    // -------- unseal --------
    try {
      const res = await fetch(`${vaultAddr}/v1/sys/unseal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key }),
        signal: AbortSignal.timeout(AUTO_UNSEAL_FETCH_TIMEOUT_MS),
      });
      if (!res.ok) {
        this.logger.warn(`Vault auto-unseal failed — POST /v1/sys/unseal returned HTTP ${res.status}`);
        return;
      }
      const body = (await res.json()) as { sealed?: boolean };
      if (body.sealed === false) {
        this.logger.log(`Vault auto-unsealed at ${vaultAddr} using key from ${initFile}`);
      } else {
        this.logger.warn(`Vault auto-unseal POST returned 200 but seal status is still sealed — check init file matches Vault's current generation`);
      }
    } catch (err) {
      this.logger.warn(`Vault auto-unseal POST failed: ${(err as Error).message}`);
    }
  }
}
