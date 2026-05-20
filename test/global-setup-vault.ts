/**
 * Jest globalSetup callback — runs ONCE before any e2e suite resolves imports.
 *
 * Boots the shared Vault testcontainer and stashes its handle on the Node
 * `globalThis` so globalTeardown can reach it. Also publishes the connection
 * details onto `process.env.VAULT_ADDR` + `process.env.VAULT_TOKEN` so that
 * the production `secretRefs.module.ts` wiring (which reads those env vars at
 * module construction time) points the real `VaultClient` at the container.
 *
 * Set `KF_E2E_VAULT=skip` to bypass — useful when running e2e on a host
 * without Docker. The three orgVault suites will detect this and call
 * `describe.skip` cleanly.
 */
import { startVault, type VaultHandle } from './helpers/vaultTestcontainer';

declare global {
  // eslint-disable-next-line no-var
  var __KF_VAULT_HANDLE: VaultHandle | undefined;
}

export default async function setup(): Promise<void> {
  if (process.env.KF_E2E_VAULT === 'skip') {
    // Explicit skip — leave env vars unset so suites short-circuit cleanly.
    // eslint-disable-next-line no-console
    console.log('[vault-e2e] KF_E2E_VAULT=skip — skipping testcontainer boot; orgVault suites will describe.skip.');
    return;
  }

  // The default vault-init artefact path can break a fresh testcontainer if a
  // developer has a local file at `~/.kineticflux/vault-init.json` (the auto-
  // unsealer would try to apply the wrong unseal key). Dev-mode Vault is
  // already unsealed, so the unsealer's seal-status check no-ops harmlessly
  // — but pointing the path at a guaranteed-missing file removes even that
  // best-effort fetch from the boot path.
  process.env.KF_VAULT_INIT_FILE = '/var/empty/kf-e2e-no-vault-init-file';

  try {
    const handle = await startVault();
    globalThis.__KF_VAULT_HANDLE = handle;
    process.env.VAULT_ADDR = handle.baseUrl;
    process.env.VAULT_TOKEN = handle.rootToken;
    // eslint-disable-next-line no-console
    console.log(`[vault-e2e] Vault testcontainer ready at ${handle.baseUrl}`);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`[vault-e2e] Failed to boot Vault testcontainer: ${(err as Error).message}`);
    console.error('[vault-e2e] Set KF_E2E_VAULT=skip to bypass on hosts without Docker.');
    throw err;
  }
}
