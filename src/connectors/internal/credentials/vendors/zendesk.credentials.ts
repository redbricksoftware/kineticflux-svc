import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from '../context.js';

/**
 * Zendesk credentials (authType=ZENDESK_OAUTH2). Two-field envelope:
 * subdomain is non-secret (lives on instance.metadata); accessToken is the
 * OAuth2 access token minted by the handshake (lives in Vault via SecretRef).
 * Mirrors ZendeskOAuth2CredentialsDTO in shared-dto.
 */
export interface ResolvedZendeskOAuth2Credentials {
  readonly subdomain: string;
  readonly accessToken: string;
}

/**
 * Zendesk credentials (authType=ZENDESK_API_TOKEN). Three-field envelope:
 * subdomain + email are non-secret in principle but live in the Vault payload
 * alongside apiToken so the entire envelope rotates atomically when an admin
 * re-issues the token. Mirrors ZendeskApiTokenCredentialsDTO in shared-dto.
 */
export interface ResolvedZendeskApiTokenCredentials {
  readonly subdomain: string;
  readonly email: string;
  readonly apiToken: string;
}

function materialiseZendesk(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedZendeskApiTokenCredentials {
  // subdomain + email are type=text in the credential schema → instance.metadata.
  // apiToken is type=password → Vault payload (parsed).
  // Merge defensively; Vault wins on collision so a regression that double-stores
  // the token can't leak the metadata copy.
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
  if (typeof merged.subdomain !== 'string' || !merged.subdomain) {
    throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} is missing subdomain on metadata`);
  }
  if (typeof merged.email !== 'string' || !merged.email) {
    throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} is missing email on metadata`);
  }
  if (typeof merged.apiToken !== 'string' || !merged.apiToken) {
    throw new BadRequestException(`Zendesk vault secret for ConnectorInstance ${connectorInstanceId} is missing apiToken`);
  }
  return { subdomain: merged.subdomain, email: merged.email, apiToken: merged.apiToken };
}

function materialiseZendeskOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedZendeskOAuth2Credentials {
  // subdomain is type=text in the credential schema → instance.metadata.
  // accessToken is type=password (handshake-minted) → Vault payload (parsed).
  // Merge defensively; Vault wins on collision so a regression that double-stores
  // the token can't leak the metadata copy.
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
  if (typeof merged.subdomain !== 'string' || !merged.subdomain) {
    throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} is missing subdomain on metadata`);
  }
  if (typeof merged.accessToken !== 'string' || !merged.accessToken) {
    throw new BadRequestException(`Zendesk OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing accessToken`);
  }
  return { subdomain: merged.subdomain, accessToken: merged.accessToken };
}

export const zendeskEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.ZENDESK_API_TOKEN,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.ZENDESK_API_TOKEN, creds: materialiseZendesk(ctx.connectorInstanceId, ctx.instance, ctx.parsed) }),
  },
  {
    authType: ConnectorAuthTypeENUM.ZENDESK_OAUTH2,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.ZENDESK_OAUTH2, creds: materialiseZendeskOAuth2(ctx.connectorInstanceId, ctx.instance, ctx.parsed) }),
  },
];
