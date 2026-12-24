/**
 * Real-Vault testcontainer harness for the OrgVault e2e suites.
 *
 * Boots a single `hashicorp/vault` container in dev mode, enables the Transit
 * secrets engine (KV v2 + identity are mounted automatically in dev mode), and
 * publishes its `baseUrl` + root token so suites can exercise the production
 * `VaultClient` against a real backend instead of the in-memory stub used by
 * earlier revisions.
 *
 * Lifecycle is owned by Jest globalSetup / globalTeardown so the container
 * starts ONCE per `jest --config jest-e2e.json` run and is reused across all
 * three orgVault e2e suites. Each suite seeds a fresh organization with a
 * unique UUID, so the per-org Transit key (`org-kek-<orgId>`) and KV paths
 * (`orgs/<orgId>/...`) are naturally isolated — no cross-suite state leakage.
 *
 * Set `KF_E2E_VAULT=skip` to bypass the container (useful when Docker is
 * unavailable in CI). Suites read `isVaultE2EEnabled()` and call
 * `describe.skip` accordingly.
 */
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';

export interface VaultHandle {
  container: StartedTestContainer;
  baseUrl: string;
  rootToken: string;
}

const VAULT_IMAGE = process.env.KF_E2E_VAULT_IMAGE ?? 'hashicorp/vault:1.18';
const ROOT_TOKEN = 'e2e-vault-root-token';
const INTERNAL_PORT = 8200;

/**
 * Boot a Vault container in dev mode, wait for it to become healthy, and
 * enable Transit. Returns a handle the caller must pass to `stopVault`.
 *
 * Throws if Docker is unreachable. Callers should gate the call behind
 * `isVaultE2EEnabled()` — this function does NOT swallow startup failures
 * because a partially-booted container would silently break the e2e suites.
 */
export async function startVault(): Promise<VaultHandle> {
  const container = await new GenericContainer(VAULT_IMAGE)
    .withEnvironment({
      VAULT_DEV_ROOT_TOKEN_ID: ROOT_TOKEN,
      VAULT_DEV_LISTEN_ADDRESS: `0.0.0.0:${INTERNAL_PORT}`,
    })
    // Vault's container image needs IPC_LOCK to mlock memory; without it the
    // process logs a warning but starts. We set the capability to suppress the
    // warning + match production deployment hygiene.
    .withAddedCapabilities('IPC_LOCK')
    .withExposedPorts(INTERNAL_PORT)
    .withWaitStrategy(
      // `vault status` exits 0 only when initialized + unsealed; in dev mode
      // that's true within a few hundred ms of boot.
      Wait.forHttp('/v1/sys/health', INTERNAL_PORT).forStatusCode(200).withStartupTimeout(30_000),
    )
    .start();

  const baseUrl = `http://${container.getHost()}:${container.getMappedPort(INTERNAL_PORT)}`;
  const handle: VaultHandle = { container, baseUrl, rootToken: ROOT_TOKEN };

  await enableTransit(handle);
  return handle;
}

export async function stopVault(handle: VaultHandle | undefined): Promise<void> {
  if (!handle) return;
  await handle.container.stop({ timeout: 5_000 }).catch(() => {
    // Swallow shutdown errors — the container will be reaped by the Docker
    // daemon either way, and we don't want teardown noise to mask real test
    // failures in the Jest output.
  });
}

/**
 * Suites read this to decide whether to skip themselves. `KF_E2E_VAULT=skip`
 * is the only opt-out (CI without Docker). `VAULT_ADDR` alone says nothing: it
 * is always set, without the container to an address where no Vault is.
 */
export function isVaultE2EEnabled(): boolean {
  if (process.env.KF_E2E_VAULT === 'skip') return false;
  return Boolean(process.env.VAULT_ADDR && process.env.VAULT_TOKEN);
}

async function enableTransit(handle: VaultHandle): Promise<void> {
  // Dev-mode Vault auto-mounts KV v2 at `secret/` and ships with the identity
  // engine built in, but the Transit secrets engine is NOT enabled by default.
  // The OrgVault flow needs Transit for the org-scoped KEK keys, so we mount
  // it here before any suite runs.
  const res = await fetch(`${handle.baseUrl}/v1/sys/mounts/transit`, {
    method: 'POST',
    headers: {
      'X-Vault-Token': handle.rootToken,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ type: 'transit' }),
  });
  // 204 = mounted; 400 with "path is already in use" can happen if a previous
  // run left a stale mount inside the same container (only possible if the
  // caller reuses a handle, which we don't, but be defensive).
  if (!res.ok && res.status !== 400) {
    const body = await res.text().catch(() => '');
    throw new Error(`Failed to mount Transit on Vault testcontainer (${res.status}): ${body}`);
  }
}
