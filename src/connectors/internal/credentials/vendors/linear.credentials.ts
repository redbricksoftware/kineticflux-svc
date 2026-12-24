import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from '../context.js';
import { hasAppOf, refreshedAccessToken } from '../refreshedAccessToken.js';

/**
 * Linear API key credentials (authType=LINEAR_API_KEY).
 * Single-field pure-Vault envelope — the personal API key (lin_api_*) lives
 * entirely in Vault. No metadata split needed. Mirrors LinearApiKeyCredentialsDTO
 * in shared-dto.
 */
export interface ResolvedLinearApiKeyCredentials {
  readonly apiKey: string;
}

/**
 * Linear OAuth2 credentials (authType=LINEAR_OAUTH2). Single-field runner-facing
 * envelope — the accessToken produced by the OAuth2 handshake and stored encrypted
 * via SecretRef.
 *
 * `refreshToken` STAYS IN SVC (Vault): it is never forwarded to the runner or to
 * on-prem agents. svc renews the access token with it, see refreshedAccessToken.
 * Mirrors LinearOAuth2CredentialsDTO in shared-dto.
 */
export interface ResolvedLinearOAuth2Credentials {
  readonly accessToken: string;
}

function materialiseLinearApiKey(connectorInstanceId: string, parsed: Record<string, unknown>): ResolvedLinearApiKeyCredentials {
  // The apiKey (lin_api_*) is type=password → lives entirely in Vault payload (parsed).
  // Single-field pure-Vault envelope — no metadata split needed.
  if (typeof parsed.apiKey !== 'string' || !parsed.apiKey) {
    throw new BadRequestException(`Linear API key vault secret for ConnectorInstance ${connectorInstanceId} is missing apiKey`);
  }
  return { apiKey: parsed.apiKey };
}

export const linearEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.LINEAR_API_KEY,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.LINEAR_API_KEY, creds: materialiseLinearApiKey(ctx.connectorInstanceId, ctx.parsed) }),
  },
  {
    authType: ConnectorAuthTypeENUM.LINEAR_OAUTH2,
    renewsStoredToken: true,
    // https://linear.app/developers/oauth-2-0-authentication
    refreshTokenDays: 30,
    hasApp: hasAppOf('linear'),
    materialise: async (ctx) => ({ authType: ConnectorAuthTypeENUM.LINEAR_OAUTH2, creds: { accessToken: await refreshedAccessToken('linear', ctx) } satisfies ResolvedLinearOAuth2Credentials }),
  },
];
