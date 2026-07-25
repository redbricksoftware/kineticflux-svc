import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { MaterialiserDeps, MaterialiserEntry } from '../context.js';
import { throwClassifiedMintError } from '../helpers.js';

/**
 * OneLogin OAuth2 client_credentials (authType=ONELOGIN_OAUTH2). Three-field envelope:
 * subdomain and clientId are non-secret (live on instance.metadata);
 * clientSecret is type=password (lives in Vault);
 * accessToken is minted JIT — never persisted in Vault.
 *
 * Token endpoint: POST https://{subdomain}.onelogin.com/auth/oauth2/v2/token
 * Authorization: Basic base64("{clientId}:{clientSecret}")
 *
 * SSRF guard: subdomain is validated against /^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$|^[a-z0-9]{2}$/i
 * at both the DTO layer and inside OneloginTokenService.mintToken.
 */
export interface ResolvedOneloginOAuth2Credentials {
  readonly subdomain: string;
  readonly clientId: string;
  readonly accessToken: string;
}

/**
 * OneLogin OAuth2 (client_credentials) materialiser.
 *
 * subdomain and clientId are non-secret → instance.metadata.
 * clientSecret is type=password → Vault payload (parsed).
 * accessToken is minted JIT — never persisted in Vault.
 *
 * Token endpoint: POST https://{subdomain}.onelogin.com/auth/oauth2/v2/token
 * Authorization: Basic base64("{clientId}:{clientSecret}")
 *
 * SSRF guard: OneloginTokenService.mintToken validates the subdomain regex
 * before constructing any URL (defense-in-depth alongside the svc guard, which
 * runs at egress — resolveCredentialsEnvelope → CredentialSsrfGuardService;
 * CONNSAVE-SSRF).
 */
async function materialiseOneloginOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>, deps: MaterialiserDeps): Promise<ResolvedOneloginOAuth2Credentials> {
  // subdomain and clientId are non-secret → instance.metadata
  // clientSecret is type=password → Vault (parsed)
  // Merge defensively; Vault wins on collision.
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

  if (typeof merged.subdomain !== 'string' || !merged.subdomain) {
    throw new BadRequestException(`OneLogin ConnectorInstance ${connectorInstanceId} is missing subdomain on metadata`);
  }
  if (typeof merged.clientId !== 'string' || !merged.clientId) {
    throw new BadRequestException(`OneLogin ConnectorInstance ${connectorInstanceId} is missing clientId on metadata`);
  }
  if (typeof merged.clientSecret !== 'string' || !merged.clientSecret) {
    throw new BadRequestException(`OneLogin vault secret for ConnectorInstance ${connectorInstanceId} is missing clientSecret`);
  }

  // Mint a fresh access token JIT — tokens are valid for 10 hours but we mint
  // fresh on every resolve call for simplicity. Never persisted in Vault.
  // OneloginTokenService.mintToken applies the SSRF-guard regex on subdomain
  // before constructing any URL.
  let accessToken: string;
  try {
    accessToken = await deps.oneloginToken.mintToken(merged.subdomain, merged.clientId, merged.clientSecret);
  } catch (err) {
    throwClassifiedMintError('OneLogin', connectorInstanceId, err);
  }

  return {
    subdomain: merged.subdomain,
    clientId: merged.clientId,
    accessToken,
  };
}

export const oneloginEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.ONELOGIN_OAUTH2,
    materialise: async (ctx) => ({ authType: ConnectorAuthTypeENUM.ONELOGIN_OAUTH2, creds: await materialiseOneloginOAuth2(ctx.connectorInstanceId, ctx.instance, ctx.parsed, ctx.deps) }),
  },
];
