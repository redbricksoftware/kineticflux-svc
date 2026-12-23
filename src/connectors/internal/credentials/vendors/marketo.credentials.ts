import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import { MarketoOAuth2CredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/marketo-oauth2-credentials.dto';
import type { MaterialiserDeps, MaterialiserEntry } from '../context.js';
import type { ValidationEntry } from '../validation.types.js';
import { throwClassifiedMintError } from '../helpers.js';
import type { MarketoToken } from '../../../services/marketoToken.service.js';

/**
 * Marketo Engage OAuth2 (client_credentials) credentials. Four-field envelope:
 * munchkinId (per-customer Marketo identifier, determines API base URL, non-secret)
 * and clientId live on instance.metadata; clientSecret lives in Vault.
 * accessToken is minted JIT during resolution — NOT persisted in Vault.
 * Tokens live for an hour, and Marketo gives out the same one until it ends: `expiresAt`
 * tells the runner when to ask again.
 * API base: `https://{munchkinId}.mktorest.com/rest/v1/`
 */
export interface ResolvedMarketoOAuth2Credentials {
  readonly munchkinId: string;
  readonly clientId: string;
  readonly accessToken: string;
}

/**
 * Materialise Marketo OAuth2 (client_credentials) credentials.
 *
 * Vault payload: `{ clientSecret }` — only the secret is persisted.
 * Instance metadata: `{ munchkinId, clientId }` — non-secret identifiers.
 *
 * The accessToken is minted JIT via GET /identity/oauth/token on every
 * resolution call. It is NOT stored in Vault.
 *
 * The Vault payload and instance.metadata are merged defensively — Vault
 * wins on any collision so a regression that double-stores the secret
 * can never leak the metadata copy.
 */
async function materialiseMarketoOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>, deps: MaterialiserDeps): Promise<{ creds: ResolvedMarketoOAuth2Credentials; expiresAt: string }> {
  // munchkinId and clientId are non-secret → live on instance.metadata
  // clientSecret is type=password → lives in Vault (parsed payload)
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

  if (typeof merged.munchkinId !== 'string' || !merged.munchkinId) {
    throw new BadRequestException(`Marketo ConnectorInstance ${connectorInstanceId} is missing munchkinId on metadata`);
  }
  if (typeof merged.clientId !== 'string' || !merged.clientId) {
    throw new BadRequestException(`Marketo ConnectorInstance ${connectorInstanceId} is missing clientId on metadata`);
  }
  if (typeof merged.clientSecret !== 'string' || !merged.clientSecret) {
    throw new BadRequestException(`Marketo vault secret for ConnectorInstance ${connectorInstanceId} is missing clientSecret`);
  }

  // Ask for the access token JIT.
  // Never persisted in Vault; generated on every resolve call.
  let token: MarketoToken;
  try {
    token = await deps.marketoToken.mintToken(merged.munchkinId, merged.clientId, merged.clientSecret);
  } catch (err) {
    throwClassifiedMintError('Marketo', connectorInstanceId, err);
  }

  // clientSecret stays in svc (Vault) — never forwarded to the runner.
  return {
    creds: { munchkinId: merged.munchkinId, clientId: merged.clientId, accessToken: token.accessToken },
    expiresAt: token.expiresAt.toISOString(),
  };
}

export const marketoEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.MARKETO_OAUTH2,
    materialise: async (ctx) => ({ authType: ConnectorAuthTypeENUM.MARKETO_OAUTH2, ...(await materialiseMarketoOAuth2(ctx.connectorInstanceId, ctx.instance, ctx.parsed, ctx.deps)) }),
  },
];

export const marketoValidationEntries: ValidationEntry[] = [
  {
    // Marketo uses server-to-server client_credentials — no browser OAuth flow.
    // Validate the three user-supplied fields: munchkinId (format-validated),
    // clientId (length), clientSecret (length, stored in Vault only).
    authType: ConnectorAuthTypeENUM.MARKETO_OAUTH2,
    dtoClass: MarketoOAuth2CredentialsDTO,
    label: 'Marketo',
    // Save-time validation is shape/format-only (see CredentialValidationService.validateCredsShape).
    // LIVE credential verification (test-token mint via marketoToken) runs at Test-Connection:
    // ConnectorInstanceService.testInstance → ConnectorRegistryService.validateAndRun → the
    // 'marketo' testAdapter. A save-time postValidate here was dead-on-arrival — marketo is
    // schema-registered, so validateCredsShape returns on its schema branch before the
    // VALIDATION_TABLE arm (and its hooks) can run.
  },
];
