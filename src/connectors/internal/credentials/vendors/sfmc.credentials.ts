import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { MaterialiserDeps, MaterialiserEntry } from '../context.js';
import { throwClassifiedMintError } from '../helpers.js';

/**
 * Salesforce Marketing Cloud (SFMC) client_credentials OAuth2. Five-field envelope:
 *   - subdomain (TSSD, format mc[a-z0-9]+) — non-secret → instance.metadata
 *   - clientId — non-secret → instance.metadata
 *   - clientSecret — type=password → Vault (SecretRef)
 *   - accessToken — minted JIT via POST /v2/token — NOT persisted
 *   - restInstanceUrl — returned in token response, per-tenant REST API base URL — NOT persisted
 */
export interface ResolvedSfmcOAuth2Credentials {
  readonly subdomain: string;
  readonly clientId: string;
  readonly accessToken: string;
  readonly restInstanceUrl: string;
}

/**
 * SFMC OAuth2 (client_credentials) materialiser.
 *
 * subdomain (TSSD) and clientId are non-secret → live on instance.metadata.
 * clientSecret (type=password) lives in Vault via SecretRef.
 * accessToken and restInstanceUrl are minted JIT via POST /v2/token — NOT persisted in Vault.
 * restInstanceUrl comes from the token response and is the per-tenant REST API base URL.
 *
 * Merge defensively: Vault wins on any collision so a regression that double-stores
 * a secret can never leak the metadata copy.
 */
async function materialiseSfmcOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>, deps: MaterialiserDeps): Promise<ResolvedSfmcOAuth2Credentials> {
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

  if (typeof merged.subdomain !== 'string' || !merged.subdomain) {
    throw new BadRequestException(`SFMC ConnectorInstance ${connectorInstanceId} is missing subdomain on metadata`);
  }
  if (typeof merged.clientId !== 'string' || !merged.clientId) {
    throw new BadRequestException(`SFMC ConnectorInstance ${connectorInstanceId} is missing clientId on metadata`);
  }
  if (typeof merged.clientSecret !== 'string' || !merged.clientSecret) {
    throw new BadRequestException(`SFMC vault secret for ConnectorInstance ${connectorInstanceId} is missing clientSecret`);
  }

  // Mint a fresh access token JIT — also returns restInstanceUrl.
  // Neither value is persisted in Vault; generated on every resolve call.
  let accessToken: string;
  let restInstanceUrl: string;
  try {
    ({ accessToken, restInstanceUrl } = await deps.sfmcToken.mintToken(merged.subdomain, merged.clientId, merged.clientSecret));
  } catch (err) {
    throwClassifiedMintError('SFMC', connectorInstanceId, err);
  }

  return {
    subdomain: merged.subdomain,
    clientId: merged.clientId,
    accessToken,
    restInstanceUrl,
  };
}

export const sfmcEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.SFMC_OAUTH2,
    materialise: async (ctx) => ({ authType: ConnectorAuthTypeENUM.SFMC_OAUTH2, creds: await materialiseSfmcOAuth2(ctx.connectorInstanceId, ctx.instance, ctx.parsed, ctx.deps) }),
  },
];
