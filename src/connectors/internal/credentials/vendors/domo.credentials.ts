import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { MaterialiserDeps, MaterialiserEntry } from '../context.js';
import { throwClassifiedMintError } from '../helpers.js';

/**
 * Domo data-platform OAuth2 (client_credentials grant). Three-field envelope:
 *   - clientId — non-secret → instance.metadata
 *   - clientSecret — type=password → Vault (SecretRef)
 *   - accessToken — minted JIT during resolution — NOT persisted
 *
 * Fixed token endpoint (same for all customers — NO per-tenant subdomain):
 *   POST https://api.domo.com/oauth/token?grant_type=client_credentials&scope=data%20user
 *   Authorization: Basic base64(clientId:clientSecret)
 *
 * NO SSRF guard needed — host is fixed to api.domo.com.
 * Vault stores only `{ clientSecret }`. Instance metadata stores `{ clientId }`.
 */
export interface ResolvedDomoOAuth2Credentials {
  readonly clientId: string;
  readonly accessToken: string;
}

/**
 * Domo OAuth2 (client_credentials) materialiser.
 *
 * clientId is non-secret → instance.metadata.
 * clientSecret is type=password → Vault payload (parsed).
 * accessToken is minted JIT — never persisted in Vault.
 *
 * Fixed token endpoint: https://api.domo.com/oauth/token (NO per-tenant subdomain).
 * NO SSRF guard needed.
 */
async function materialiseDomoOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>, deps: MaterialiserDeps): Promise<ResolvedDomoOAuth2Credentials> {
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

  if (typeof merged.clientId !== 'string' || !merged.clientId) {
    throw new BadRequestException(`Domo ConnectorInstance ${connectorInstanceId} is missing clientId on metadata`);
  }
  if (typeof merged.clientSecret !== 'string' || !merged.clientSecret) {
    throw new BadRequestException(`Domo vault secret for ConnectorInstance ${connectorInstanceId} is missing clientSecret`);
  }

  // Mint a fresh access token JIT — tokens are short-lived.
  // Never persisted in Vault; generated on every resolve call.
  let accessToken: string;
  try {
    accessToken = await deps.domoToken.mintToken(merged.clientId, merged.clientSecret);
  } catch (err) {
    throwClassifiedMintError('Domo', connectorInstanceId, err);
  }

  // clientSecret stays in svc (Vault) — never forwarded to the runner.
  return {
    clientId: merged.clientId,
    accessToken,
  };
}

export const domoEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.DOMO_OAUTH2,
    materialise: async (ctx) => ({ authType: ConnectorAuthTypeENUM.DOMO_OAUTH2, creds: await materialiseDomoOAuth2(ctx.connectorInstanceId, ctx.instance, ctx.parsed, ctx.deps) }),
  },
];
