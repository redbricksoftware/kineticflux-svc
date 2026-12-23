import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from '../context.js';
import { hasAppOf, refreshedAccessToken } from '../refreshedAccessToken.js';

/**
 * Airtable personal access token credentials (authType=AIRTABLE_PAT).
 * Single-field envelope — the token starts with "pat" and lives entirely in
 * Vault. No metadata split needed. Mirrors AirtablePatCredentialsDTO in
 * shared-dto.
 */
export interface ResolvedAirtablePatCredentials {
  readonly token: string;
}

/**
 * Airtable OAuth2 credentials (authType=AIRTABLE_OAUTH2). Single-field runner-facing
 * envelope — the accessToken produced by the PKCE OAuth2 handshake and stored
 * encrypted via SecretRef.
 *
 * `refreshToken` STAYS IN SVC (Vault): it is never forwarded to the runner or to
 * on-prem agents. svc renews the access token with it, see refreshedAccessToken.
 * Mirrors AirtableOAuth2CredentialsDTO in shared-dto.
 */
export interface ResolvedAirtableOAuth2Credentials {
  readonly accessToken: string;
}

function materialiseAirtablePat(connectorInstanceId: string, parsed: Record<string, unknown>): ResolvedAirtablePatCredentials {
  // The token is type=password → lives entirely in Vault payload (parsed).
  // No metadata split for AIRTABLE_PAT — single-field pure-Vault envelope.
  if (typeof parsed.token !== 'string' || !parsed.token) {
    throw new BadRequestException(`Airtable PAT vault secret for ConnectorInstance ${connectorInstanceId} is missing token`);
  }
  return { token: parsed.token };
}

export const airtableEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.AIRTABLE_PAT,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.AIRTABLE_PAT, creds: materialiseAirtablePat(ctx.connectorInstanceId, ctx.parsed) }),
  },
  {
    authType: ConnectorAuthTypeENUM.AIRTABLE_OAUTH2,
    renewsStoredToken: true,
    // https://airtable.com/developers/web/api/oauth-reference
    refreshTokenDays: 60,
    hasApp: hasAppOf('airtable'),
    materialise: async (ctx) => ({ authType: ConnectorAuthTypeENUM.AIRTABLE_OAUTH2, creds: { accessToken: await refreshedAccessToken('airtable', ctx) } satisfies ResolvedAirtableOAuth2Credentials }),
  },
];
