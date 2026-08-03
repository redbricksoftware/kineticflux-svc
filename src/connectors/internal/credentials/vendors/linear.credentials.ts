import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from '../context.js';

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
 * `refreshToken` STAYS IN SVC (Vault) — it is never forwarded to the runner or to
 * on-prem agents. Under v1 deferred-refresh NOTHING consumes it (neither svc nor the
 * runner), so forwarding a long-lived credential was pure exposure (SVC-SEC-190 /
 * RUN-SEC-071). It remains Vault-side for the v2 refresh path. Same withhold bar as
 * AdRoll (the matched deferred-refresh control).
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

function materialiseLinearOAuth2(connectorInstanceId: string, parsed: Record<string, unknown>): ResolvedLinearOAuth2Credentials {
  // Both accessToken and refreshToken are type=password → Vault payload (parsed).
  // Linear OAuth2 handshake stores both tokens in the SecretRef Vault payload.
  // Access tokens expire (~10 min); refresh tokens are long-lived.
  if (typeof parsed.accessToken !== 'string' || !parsed.accessToken) {
    throw new BadRequestException(`Linear OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing accessToken`);
  }
  // Validate the refresh token is present (confirms a complete OAuth handshake was
  // persisted) but do NOT forward it to the runner — see the withhold note on
  // ResolvedLinearOAuth2Credentials. It stays Vault-side for v2 refresh.
  if (typeof parsed.refreshToken !== 'string' || !parsed.refreshToken) {
    throw new BadRequestException(`Linear OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing refreshToken`);
  }
  return { accessToken: parsed.accessToken };
}

export const linearEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.LINEAR_API_KEY,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.LINEAR_API_KEY, creds: materialiseLinearApiKey(ctx.connectorInstanceId, ctx.parsed) }),
  },
  {
    authType: ConnectorAuthTypeENUM.LINEAR_OAUTH2,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.LINEAR_OAUTH2, creds: materialiseLinearOAuth2(ctx.connectorInstanceId, ctx.parsed) }),
  },
];
