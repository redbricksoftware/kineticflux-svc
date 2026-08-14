import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import { PaylocityOAuth2CredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/paylocity-oauth2-credentials.dto';
import type { MaterialiserDeps, MaterialiserEntry } from '../context.js';
import type { ValidationEntry } from '../validation.types.js';
import { throwClassifiedMintError } from '../helpers.js';

/**
 * Paylocity Web Link API client_credentials OAuth2. Four-field envelope:
 *   - companyId — non-secret → instance.metadata (path param on every API call)
 *   - clientId — non-secret → instance.metadata
 *   - clientSecret — type=password → Vault (SecretRef)
 *   - accessToken — minted JIT via POST to fixed token endpoint — NOT persisted
 *
 * There is NO per-customer subdomain. API base is always https://api.paylocity.com/api/v2/
 * Token endpoint: https://api.paylocity.com/IdentityServer/connect/token (HTTP Basic)
 * Scope: WebLinkAPI
 */
export interface ResolvedPaylocityOAuth2Credentials {
  readonly companyId: string;
  readonly clientId: string;
  readonly accessToken: string;
}

/**
 * Paylocity client_credentials OAuth2 materialiser.
 *
 * companyId and clientId are non-secret and live on instance.metadata
 * (written at credential-save time by splitViaSchema).
 * clientSecret (type=password) lives in Vault.
 * accessToken is minted JIT — NOT persisted.
 *
 * There is NO per-customer subdomain. Token endpoint:
 *   POST https://api.paylocity.com/IdentityServer/connect/token
 *   Authorization: Basic base64(clientId:clientSecret)
 *   Body: grant_type=client_credentials&scope=WebLinkAPI
 */
async function materialisePaylocityOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>, deps: MaterialiserDeps): Promise<ResolvedPaylocityOAuth2Credentials> {
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

  if (typeof merged.companyId !== 'string' || !merged.companyId) {
    throw new BadRequestException(`Paylocity ConnectorInstance ${connectorInstanceId} is missing companyId on metadata`);
  }
  if (typeof merged.clientId !== 'string' || !merged.clientId) {
    throw new BadRequestException(`Paylocity ConnectorInstance ${connectorInstanceId} is missing clientId on metadata`);
  }
  if (typeof merged.clientSecret !== 'string' || !merged.clientSecret) {
    throw new BadRequestException(`Paylocity vault secret for ConnectorInstance ${connectorInstanceId} is missing clientSecret`);
  }

  // Mint a fresh access token JIT — tokens are short-lived.
  // Never persisted in Vault; generated on every resolve call.
  let accessToken: string;
  try {
    accessToken = await deps.paylocityToken.mintToken(merged.clientId, merged.clientSecret);
  } catch (err) {
    throwClassifiedMintError('Paylocity', connectorInstanceId, err);
  }

  // clientSecret stays in svc (Vault) — never forwarded to the runner.
  return {
    companyId: merged.companyId,
    clientId: merged.clientId,
    accessToken,
  };
}

export const paylocityEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.PAYLOCITY_OAUTH2,
    materialise: async (ctx) => ({ authType: ConnectorAuthTypeENUM.PAYLOCITY_OAUTH2, creds: await materialisePaylocityOAuth2(ctx.connectorInstanceId, ctx.instance, ctx.parsed, ctx.deps) }),
  },
];

export const paylocityValidationEntries: ValidationEntry[] = [
  {
    // Paylocity uses server-to-server client_credentials — no browser OAuth flow.
    // Validate the three user-supplied fields: companyId (alphanumeric, path param),
    // clientId (length), clientSecret (length, stored in Vault only).
    authType: ConnectorAuthTypeENUM.PAYLOCITY_OAUTH2,
    dtoClass: PaylocityOAuth2CredentialsDTO,
    label: 'Paylocity',
    // Save-time validation is shape/format-only (see CredentialValidationService.validateCredsShape).
    // LIVE credential verification (test-token mint via paylocityToken) runs at Test-Connection:
    // ConnectorInstanceService.testInstance → ConnectorRegistryService.validateAndRun → the
    // 'paylocity' testAdapter. A save-time postValidate here was dead-on-arrival — paylocity is
    // schema-registered, so validateCredsShape returns on its schema branch first.
  },
];
