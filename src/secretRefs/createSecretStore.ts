import { DataSource } from 'typeorm';
import { buildPgConnection } from '../shared/config/dbConnection.js';
import { builtinStorePoolMax, DEFAULT_POOL_CONNECTION_TIMEOUT_MS, pgSessionExtra, poolConnectionTimeoutMs } from '../shared/config/dbPoolConfig.js';
import { pgPoolGuards } from '../shared/config/pgQueryDeadline.js';
import { BuiltinSecretStore } from './builtin/builtinSecretStore.js';
import type { MasterKey } from './builtin/masterKey.js';
import type { RecordAccess } from './services/secretStore.js';
import { DEFAULT_VAULT_FETCH_TIMEOUT_MS, VaultClient } from './services/vault.client.js';
import { AppRoleTokenProvider, StaticTokenProvider } from './services/vaultTokenProvider.js';

/** Vault as the VAULT_* variables say. */
export function createVaultClient(recordAccess: RecordAccess, env: NodeJS.ProcessEnv = process.env): VaultClient {
  const baseUrl = env.VAULT_ADDR ?? 'http://127.0.0.1:8200';
  // For the login too: it runs inside the first request, which would otherwise hang with it (SVC-PERF-002).
  const fetchTimeoutMs = vaultFetchTimeoutMs(env.VAULT_FETCH_TIMEOUT_MS);
  const tokenProvider =
    (env.VAULT_AUTH_METHOD ?? 'token').toLowerCase() === 'approle'
      ? new AppRoleTokenProvider({ baseUrl, roleId: env.VAULT_APPROLE_ROLE_ID ?? '', secretIdFile: env.VAULT_APPROLE_SECRET_ID_FILE ?? '', fetchTimeoutMs })
      : // In dev and test, VAULT_TOKEN need not be set.
        new StaticTokenProvider(env.VAULT_TOKEN || 'dev-placeholder-token');
  return new VaultClient({ baseUrl, tokenProvider, recordAccess, fetchTimeoutMs });
}

/** A typo stops the start, instead of making every call to Vault fail. */
function vaultFetchTimeoutMs(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_VAULT_FETCH_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`FATAL: VAULT_FETCH_TIMEOUT_MS must be a positive number of milliseconds, got "${raw}".`);
  return parsed;
}

/** Always with the primary: a replica may not have a value yet, or still one that was destroyed. */
export async function createBuiltinStore(masterKey: MasterKey, recordAccess: RecordAccess): Promise<BuiltinSecretStore> {
  const dataSource = new DataSource({
    type: 'postgres',
    ...buildPgConnection('primary'),
    entities: [],
    synchronize: false,
    logging: false,
    extra: {
      min: 0,
      max: builtinStorePoolMax(),
      connectionTimeoutMillis: poolConnectionTimeoutMs(process.env.DB_POOL_CONNECTION_TIMEOUT_MS, DEFAULT_POOL_CONNECTION_TIMEOUT_MS),
      ...pgSessionExtra(process.env.DB_STATEMENT_TIMEOUT_MS),
      ...pgPoolGuards(process.env.DB_STATEMENT_TIMEOUT_MS, process.env.DB_QUERY_DEADLINE_MS),
    },
  });
  return new BuiltinSecretStore({ dataSource: await dataSource.initialize(), masterKey, recordAccess });
}
