// svc-33-F4: use the structured project logger instead of console.log so vault
// boot messages flow through the pino pipeline with log-level metadata and
// redaction, and are visible in structured log aggregators.
import { Logger } from '@nestjs/common';

const logger = new Logger('VaultStartup');

export function assertVaultProductionConfig(): void {
  if (process.env.NODE_ENV !== 'production') return;

  const addr = process.env.VAULT_ADDR;
  if (!addr || !addr.startsWith('https://')) {
    throw new Error(`FATAL: VAULT_ADDR must be https:// in production (got: ${addr ?? '<unset>'})`);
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
  const method = (process.env.VAULT_AUTH_METHOD ?? 'token').toLowerCase();
  const dev = process.env.NODE_ENV !== 'production';
  if (method === 'approle') {
    logger.log('auth method: AppRole (production-grade)');
  } else if (dev) {
    logger.log('auth method: VAULT_TOKEN (dev mode)');
  }
}
