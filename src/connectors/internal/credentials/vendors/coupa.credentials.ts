import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import { CoupaOAuth2CredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/coupa-oauth2-credentials.dto';
import type { MaterialiserDeps, MaterialiserEntry } from '../context.js';
import type { ValidationEntry } from '../validation.types.js';
import { readMetadataString, throwClassifiedMintError } from '../helpers.js';

/**
 * Coupa spend-management platform OAuth2 (client_credentials grant). Envelope:
 *   - instanceName — per-tenant subdomain (e.g. `acme`) — non-secret → instance.metadata
 *   - clientId — non-secret → instance.metadata
 *   - clientSecret — type=password → Vault (SecretRef)
 *   - scopes — optional, non-secret → instance.metadata; stays in svc
 *   - accessToken — minted JIT during resolution — NOT persisted
 *
 * Per-customer token endpoint:
 *   POST https://{instanceName}.coupahost.com/oauth2/token
 *   Authorization: Basic base64(clientId:clientSecret)
 *   Body: grant_type=client_credentials&scope=<scopes, or COUPA_DEFAULT_SCOPES>
 * Per-customer API base: https://{instanceName}.coupahost.com/api/
 *
 * SSRF guard: instanceName is validated against /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/i
 * at both the DTO layer and inside CoupaTokenService.mintToken.
 */
export interface ResolvedCoupaOAuth2Credentials {
  readonly instanceName: string;
  readonly clientId: string;
  readonly accessToken: string;
}

async function materialiseCoupaOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>, deps: MaterialiserDeps): Promise<ResolvedCoupaOAuth2Credentials> {
  // instanceName and clientId are non-secret → instance.metadata
  // clientSecret is type=password → Vault (parsed)
  // Merge defensively; Vault wins on collision.
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

  if (typeof merged.instanceName !== 'string' || !merged.instanceName) {
    throw new BadRequestException(`Coupa ConnectorInstance ${connectorInstanceId} is missing instanceName on metadata`);
  }
  if (typeof merged.clientId !== 'string' || !merged.clientId) {
    throw new BadRequestException(`Coupa ConnectorInstance ${connectorInstanceId} is missing clientId on metadata`);
  }
  if (typeof merged.clientSecret !== 'string' || !merged.clientSecret) {
    throw new BadRequestException(`Coupa vault secret for ConnectorInstance ${connectorInstanceId} is missing clientSecret`);
  }

  // Mint a fresh access token JIT — tokens are short-lived.
  // Never persisted in Vault; generated on every resolve call.
  // CoupaTokenService.mintToken applies the SSRF-guard regex on instanceName
  // before constructing any URL.
  let accessToken: string;
  try {
    accessToken = await deps.coupaToken.mintToken(merged.instanceName, merged.clientId, merged.clientSecret, readMetadataString(merged, 'scopes'));
  } catch (err) {
    throwClassifiedMintError('Coupa', connectorInstanceId, err);
  }

  // clientSecret stays in svc (Vault) — never forwarded to the runner.
  return {
    instanceName: merged.instanceName,
    clientId: merged.clientId,
    accessToken,
  };
}

export const coupaEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.COUPA_OAUTH2,
    materialise: async (ctx) => ({ authType: ConnectorAuthTypeENUM.COUPA_OAUTH2, creds: await materialiseCoupaOAuth2(ctx.connectorInstanceId, ctx.instance, ctx.parsed, ctx.deps) }),
  },
];

export const coupaValidationEntries: ValidationEntry[] = [
  {
    // Coupa uses server-to-server client_credentials — no browser OAuth flow.
    // Validate the three user-supplied fields: instanceName (subdomain regex, SSRF guard),
    // clientId (length), clientSecret (length, stored in Vault only).
    authType: ConnectorAuthTypeENUM.COUPA_OAUTH2,
    dtoClass: CoupaOAuth2CredentialsDTO,
    label: 'Coupa',
    // Save-time validation is shape/format-only (see CredentialValidationService.validateCredsShape).
    // LIVE credential verification (test-token mint via coupaToken) runs at Test-Connection:
    // ConnectorInstanceService.testInstance → ConnectorRegistryService.validateAndRun → the
    // 'coupa' testAdapter. A save-time postValidate here was dead-on-arrival — coupa is
    // schema-registered, so validateCredsShape returns on its schema branch first.
  },
];
