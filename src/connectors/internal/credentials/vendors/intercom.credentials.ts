import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from '../context.js';

/**
 * Intercom personal access token credentials (authType=INTERCOM_ACCESS_TOKEN).
 * Single-field Vault envelope — the token lives entirely in Vault. Intercom
 * access tokens are permanent until revoked; there is no expiry or refresh.
 * Mirrors IntercomAccessTokenCredentialsDTO in shared-dto.
 */
export interface ResolvedIntercomAccessTokenCredentials {
  readonly accessToken: string;
}

/**
 * Intercom OAuth2 credentials (authType=INTERCOM_OAUTH2). Single-field Vault
 * envelope — the access token is produced by the Intercom OAuth2 handshake and
 * is PERMANENT until revoked. There is NO refresh token. Mirrors
 * IntercomOAuth2CredentialsDTO in shared-dto.
 */
export interface ResolvedIntercomOAuth2Credentials {
  readonly accessToken: string;
}

function materialiseIntercomAccessToken(connectorInstanceId: string, parsed: Record<string, unknown>): ResolvedIntercomAccessTokenCredentials {
  // The accessToken is type=password → lives entirely in Vault.
  // Single-field pure-Vault envelope — no metadata split needed for Intercom
  // personal access tokens. Tokens are permanent until revoked from the
  // Intercom Developer Hub.
  if (typeof parsed.accessToken !== 'string' || !parsed.accessToken) {
    throw new BadRequestException(`Intercom access token vault secret for ConnectorInstance ${connectorInstanceId} is missing accessToken`);
  }
  return { accessToken: parsed.accessToken };
}

function materialiseIntercomOAuth2(connectorInstanceId: string, parsed: Record<string, unknown>): ResolvedIntercomOAuth2Credentials {
  // The accessToken lives entirely in Vault — produced by the Intercom OAuth2
  // handshake. No refresh token — Intercom OAuth2 tokens are permanent until
  // revoked. Single-field pure-Vault envelope; no metadata split needed.
  if (typeof parsed.accessToken !== 'string' || !parsed.accessToken) {
    throw new BadRequestException(`Intercom OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing accessToken`);
  }
  return { accessToken: parsed.accessToken };
}

export const intercomEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.INTERCOM_ACCESS_TOKEN,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.INTERCOM_ACCESS_TOKEN, creds: materialiseIntercomAccessToken(ctx.connectorInstanceId, ctx.parsed) }),
  },
  {
    authType: ConnectorAuthTypeENUM.INTERCOM_OAUTH2,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.INTERCOM_OAUTH2, creds: materialiseIntercomOAuth2(ctx.connectorInstanceId, ctx.parsed) }),
  },
];
