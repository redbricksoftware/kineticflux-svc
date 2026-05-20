/**
 * Jest globalTeardown — stops the shared Vault testcontainer booted by
 * `global-setup-vault.ts`. Best-effort: never throws, so a stop failure
 * cannot mask real test failures in the Jest output.
 */
import { stopVault, type VaultHandle } from './helpers/vaultTestcontainer';

declare global {
  // eslint-disable-next-line no-var
  var __KF_VAULT_HANDLE: VaultHandle | undefined;
}

export default async function teardown(): Promise<void> {
  const handle = globalThis.__KF_VAULT_HANDLE;
  if (!handle) return;
  await stopVault(handle);
  globalThis.__KF_VAULT_HANDLE = undefined;
}
