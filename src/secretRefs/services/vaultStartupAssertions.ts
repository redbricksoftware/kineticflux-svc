export function assertVaultProductionConfig(): void {
  if (process.env.NODE_ENV !== 'production') return;

  const addr = process.env.VAULT_ADDR;
  if (!addr || !addr.startsWith('https://')) {
    throw new Error(
      `FATAL: VAULT_ADDR must be https:// in production (got: ${addr ?? '<unset>'})`,
    );
  }

  const method = (process.env.VAULT_AUTH_METHOD ?? '').toLowerCase();
  if (method !== 'approle') {
    throw new Error(
      `FATAL: VAULT_AUTH_METHOD must be 'approle' in production (got: ${method || '<unset>'})`,
    );
  }

  if (process.env.VAULT_TOKEN) {
    throw new Error(
      `FATAL: VAULT_TOKEN must be unset in production. Production uses AppRole.`,
    );
  }
}

export function logVaultAuthMethod(): void {
  const method = (process.env.VAULT_AUTH_METHOD ?? 'token').toLowerCase();
  const dev = process.env.NODE_ENV !== 'production';
  if (method === 'approle') {
    console.log(`[vault] auth method: AppRole (production-grade)`);
  } else if (dev) {
    console.log(`[vault] auth method: VAULT_TOKEN (dev mode)`);
  }
}
