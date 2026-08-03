import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from '../context.js';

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
 * `refreshToken` STAYS IN SVC (Vault) — it is never forwarded to the runner or to
 * on-prem agents. Airtable rotates it on each use, but NOTHING consumes it today
 * (neither svc nor the runner — see SVC-BUG-247 for the missing-refresh gap), so
 * forwarding a rotating credential was strictly worse than AdRoll's strip-and-defer
 * model (SVC-SEC-190 / SVC-BUG-247). It remains Vault-side for the v2 refresh path.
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

function materialiseAirtableOAuth2(connectorInstanceId: string, parsed: Record<string, unknown>): ResolvedAirtableOAuth2Credentials {
  // Both accessToken and refreshToken are type=password → Vault payload (parsed).
  // Airtable PKCE OAuth2 handshake stores both tokens in the SecretRef Vault payload.
  if (typeof parsed.accessToken !== 'string' || !parsed.accessToken) {
    throw new BadRequestException(`Airtable OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing accessToken`);
  }
  // Validate the refresh token is present (confirms a complete OAuth handshake was
  // persisted) but do NOT forward it to the runner — see the withhold note on
  // ResolvedAirtableOAuth2Credentials. It stays Vault-side for v2 refresh.
  if (typeof parsed.refreshToken !== 'string' || !parsed.refreshToken) {
    throw new BadRequestException(`Airtable OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing refreshToken`);
  }
  return { accessToken: parsed.accessToken };
}

export const airtableEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.AIRTABLE_PAT,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.AIRTABLE_PAT, creds: materialiseAirtablePat(ctx.connectorInstanceId, ctx.parsed) }),
  },
  {
    authType: ConnectorAuthTypeENUM.AIRTABLE_OAUTH2,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.AIRTABLE_OAUTH2, creds: materialiseAirtableOAuth2(ctx.connectorInstanceId, ctx.parsed) }),
  },
];
