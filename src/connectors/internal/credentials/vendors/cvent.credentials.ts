import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import { CventOAuth2CredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/cvent-oauth2-credentials.dto';
import type { MaterialiserDeps, MaterialiserEntry } from '../context.js';
import type { ValidationEntry } from '../validation.types.js';
import { readMetadataString, throwClassifiedMintError } from '../helpers.js';

/**
 * Cvent event-management platform OAuth2 (client_credentials grant). Envelope:
 *   - clientId — non-secret → instance.metadata
 *   - clientSecret — type=password → Vault (SecretRef)
 *   - region — `na` or `eu`, non-secret → instance.metadata; the runner calls the API there (runner-190-02)
 *   - accessToken — minted JIT via POST to the fixed token endpoint of the region — NOT persisted
 *
 * Fixed token endpoint for each region (NO per-tenant subdomain), here North America:
 *   POST https://api-platform.cvent.com/ea/oauth2/token
 *   Authorization: Basic base64(clientId:clientSecret)
 *   Body: grant_type=client_credentials&scope=read_event_basic read_attendee_basic
 */
export interface ResolvedCventOAuth2Credentials {
  readonly clientId: string;
  readonly region: string;
  readonly accessToken: string;
}

/**
 * Cvent client_credentials OAuth2 materialiser.
 *
 * clientId is non-secret and lives on instance.metadata (written at credential-save
 * time by splitViaSchema). clientSecret (type=password) lives in Vault.
 * accessToken is minted JIT — NOT persisted.
 *
 * Fixed token endpoint for each region (NO per-tenant subdomain), here North America:
 *   POST https://api-platform.cvent.com/ea/oauth2/token
 *   Authorization: Basic base64(clientId:clientSecret)
 *   Body: grant_type=client_credentials&scope=read_event_basic read_attendee_basic
 */
async function materialiseCventOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>, deps: MaterialiserDeps): Promise<ResolvedCventOAuth2Credentials> {
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

  if (typeof merged.clientId !== 'string' || !merged.clientId) {
    throw new BadRequestException(`Cvent ConnectorInstance ${connectorInstanceId} is missing clientId on metadata`);
  }
  if (typeof merged.clientSecret !== 'string' || !merged.clientSecret) {
    throw new BadRequestException(`Cvent vault secret for ConnectorInstance ${connectorInstanceId} is missing clientSecret`);
  }

  // Mint a fresh access token JIT — tokens are short-lived.
  // Never persisted in Vault; generated on every resolve call.
  const region = readMetadataString(merged, 'region') || 'na';
  let accessToken: string;
  try {
    accessToken = await deps.cventToken.mintToken(merged.clientId, merged.clientSecret, region);
  } catch (err) {
    throwClassifiedMintError('Cvent', connectorInstanceId, err);
  }

  // clientSecret stays in svc (Vault) — never forwarded to the runner.
  return {
    clientId: merged.clientId,
    region,
    accessToken,
  };
}

export const cventEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.CVENT_OAUTH2,
    materialise: async (ctx) => ({ authType: ConnectorAuthTypeENUM.CVENT_OAUTH2, creds: await materialiseCventOAuth2(ctx.connectorInstanceId, ctx.instance, ctx.parsed, ctx.deps) }),
  },
];

export const cventValidationEntries: ValidationEntry[] = [
  {
    // Cvent uses server-to-server client_credentials — no browser OAuth flow.
    // Validate the two user-supplied fields: clientId (length) and
    // clientSecret (length, stored in Vault only).
    authType: ConnectorAuthTypeENUM.CVENT_OAUTH2,
    dtoClass: CventOAuth2CredentialsDTO,
    label: 'Cvent',
    // Save-time validation is shape/format-only (see CredentialValidationService.validateCredsShape).
    // LIVE credential verification (test-token mint via cventToken) runs at Test-Connection:
    // ConnectorInstanceService.testInstance → ConnectorRegistryService.validateAndRun → the
    // 'cvent' testAdapter. A save-time postValidate here was dead-on-arrival — cvent is
    // schema-registered, so validateCredsShape returns on its schema branch first.
  },
];
