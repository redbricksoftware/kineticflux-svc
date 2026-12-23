import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { MaterialiserDeps, MaterialiserEntry } from '../context.js';
import { throwClassifiedMintError } from '../helpers.js';

/**
 * SugarCRM OAuth2 (password grant). Four-field envelope:
 *   - instanceUrl — non-secret → instance.metadata (SSRF-guarded at egress)
 *   - username    — non-secret → instance.metadata
 *   - clientId    — non-secret → instance.metadata (default 'sugar')
 *   - accessToken — minted JIT during resolution — NOT persisted
 *
 * Token endpoint: POST {instanceUrl}/rest/v11/oauth2/token
 * Body: { grant_type: 'password', client_id, client_secret, username, password, platform }
 *
 * SSRF guard on instanceUrl runs at egress (resolveCredentialsEnvelope →
 * CredentialSsrfGuardService; CONNSAVE-SSRF) and in the runner client factory (assertPublicUrl).
 * Vault stores: `{ password, clientSecret? }`. Instance metadata stores: `{ instanceUrl, username, clientId }`.
 */
export interface ResolvedSugarcrmOAuth2Credentials {
  readonly instanceUrl: string;
  readonly username: string;
  readonly clientId: string;
  readonly accessToken: string;
}

/**
 * SugarCRM OAuth2 (password grant) materialiser.
 *
 * instanceUrl + username + clientId are non-secret → instance.metadata.
 * password is type=password → Vault payload (parsed).
 * clientSecret is type=password → Vault payload (parsed, optional — defaults to '').
 * accessToken is minted JIT — never persisted in Vault.
 *
 * Token endpoint: POST {instanceUrl}/rest/v11/oauth2/token
 * SSRF guard on instanceUrl: runs at egress (resolveCredentialsEnvelope →
 * CredentialSsrfGuardService; CONNSAVE-SSRF).
 */
async function materialiseSugarcrmOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>, deps: MaterialiserDeps): Promise<ResolvedSugarcrmOAuth2Credentials> {
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

  if (typeof merged.instanceUrl !== 'string' || !merged.instanceUrl) {
    throw new BadRequestException(`SugarCRM ConnectorInstance ${connectorInstanceId} is missing instanceUrl on metadata`);
  }
  if (typeof merged.username !== 'string' || !merged.username) {
    throw new BadRequestException(`SugarCRM ConnectorInstance ${connectorInstanceId} is missing username on metadata`);
  }
  if (typeof merged.password !== 'string' || !merged.password) {
    throw new BadRequestException(`SugarCRM vault secret for ConnectorInstance ${connectorInstanceId} is missing password`);
  }

  const clientId = typeof merged.clientId === 'string' && merged.clientId ? merged.clientId : 'sugar';
  const clientSecret = typeof merged.clientSecret === 'string' ? merged.clientSecret : '';

  const platform = typeof merged.platform === 'string' && merged.platform ? merged.platform : 'base';

  // Mint a fresh access token JIT — tokens are short-lived.
  // Never persisted in Vault; generated on every resolve call.
  let accessToken: string;
  try {
    accessToken = await deps.sugarcrmToken.mintToken(merged.instanceUrl, merged.username, merged.password, clientId, clientSecret, platform);
  } catch (err) {
    throwClassifiedMintError('SugarCRM', connectorInstanceId, err);
  }

  return {
    instanceUrl: merged.instanceUrl,
    username: merged.username,
    clientId,
    accessToken,
  };
}

export const sugarcrmEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.SUGARCRM_OAUTH2,
    materialise: async (ctx) => ({ authType: ConnectorAuthTypeENUM.SUGARCRM_OAUTH2, creds: await materialiseSugarcrmOAuth2(ctx.connectorInstanceId, ctx.instance, ctx.parsed, ctx.deps) }),
  },
];
