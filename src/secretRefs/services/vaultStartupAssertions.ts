// svc-33-F4: use the structured project logger instead of console.log so vault
// boot messages flow through the pino pipeline with log-level metadata and
// redaction, and are visible in structured log aggregators.
import { Logger } from '@nestjs/common';
import { internalHttpHosts } from '../../shared/config/internalHttpHosts.js';
import { isDeployedEnv } from '../../shared/config/isDeployedEnv.js';
import { secretStoreKind } from '../secretStore.config.js';

const logger = new Logger('VaultStartup');

export function assertVaultProductionConfig(): void {
  // SVC-SEC-010: was `NODE_ENV !== 'production'`, so it never ran for 'staging' —
  // a deployed env the codebase otherwise treats as production-like
  // (isDeployedEnv/isProductionLike). Gate on isDeployedEnv() so staging enforces
  // the same VAULT_ADDR/AUTH_METHOD/VAULT_TOKEN checks as production.
  if (secretStoreKind() !== 'vault' || !isDeployedEnv()) return;

  const addr = process.env.VAULT_ADDR;
  const inPrivateNetwork = !!addr && URL.canParse(addr) && new URL(addr).protocol === 'http:' && internalHttpHosts().has(new URL(addr).hostname);
  if (!addr || !(addr.startsWith('https://') || inPrivateNetwork)) {
    throw new Error(`FATAL: VAULT_ADDR must be https:// in production (got: ${addr ?? '<unset>'}). For a Vault container in the same private network, name it in INTERNAL_HTTP_HOSTS. Without Vault, set SECRET_STORE=builtin.`);
  }

  const method = (process.env.VAULT_AUTH_METHOD ?? '').toLowerCase();
  if (method !== 'approle') {
    throw new Error(`FATAL: VAULT_AUTH_METHOD must be 'approle' in production (got: ${method || '<unset>'})`);
  }

  if (process.env.VAULT_TOKEN) {
    throw new Error(`FATAL: VAULT_TOKEN must be unset in production. Production uses AppRole.`);
  }
}

export function logVaultAuthMethod(): void {
  if (secretStoreKind() !== 'vault') return;
  const method = (process.env.VAULT_AUTH_METHOD ?? 'token').toLowerCase();
  const dev = !isDeployedEnv();
  if (method === 'approle') {
    logger.log('auth method: AppRole (production-grade)');
  } else if (dev) {
    logger.log('auth method: VAULT_TOKEN (dev mode)');
  }
}
