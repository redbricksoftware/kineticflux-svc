import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from '../context.js';

/**
 * Notion internal integration token credentials (authType=NOTION_INTERNAL).
 * Single-field envelope — the token (secret_* or ntn_*) lives entirely in
 * Vault. No metadata split needed because the only non-secret context is the
 * token prefix, which is implicit in the token string itself.
 */
export interface ResolvedNotionInternalCredentials {
  readonly token: string;
}

/**
 * Notion OAuth2 credentials (authType=NOTION_OAUTH2). Single-field Vault
 * envelope — the access token is produced by the Notion OAuth2 handshake and
 * is PERMANENT until revoked. There is NO refresh token. Mirrors
 * NotionOAuth2CredentialsDTO in shared-dto.
 */
export interface ResolvedNotionOAuth2Credentials {
  readonly accessToken: string;
}

function materialiseNotionInternal(connectorInstanceId: string, parsed: Record<string, unknown>): ResolvedNotionInternalCredentials {
  // The token (secret_* or ntn_*) lives entirely in Vault — single-field
  // pure-Vault envelope. No metadata split needed.
  if (typeof parsed.token !== 'string' || !parsed.token) {
    throw new BadRequestException(`Notion internal token vault secret for ConnectorInstance ${connectorInstanceId} is missing token`);
  }
  return { token: parsed.token };
}

function materialiseNotionOAuth2(connectorInstanceId: string, parsed: Record<string, unknown>): ResolvedNotionOAuth2Credentials {
  // The accessToken lives entirely in Vault — produced by the Notion OAuth2
  // handshake. No refresh token — Notion tokens are permanent until revoked.
  if (typeof parsed.accessToken !== 'string' || !parsed.accessToken) {
    throw new BadRequestException(`Notion OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing accessToken`);
  }
  return { accessToken: parsed.accessToken };
}

export const notionEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.NOTION_INTERNAL,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.NOTION_INTERNAL, creds: materialiseNotionInternal(ctx.connectorInstanceId, ctx.parsed) }),
  },
  {
    authType: ConnectorAuthTypeENUM.NOTION_OAUTH2,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.NOTION_OAUTH2, creds: materialiseNotionOAuth2(ctx.connectorInstanceId, ctx.parsed) }),
  },
];
