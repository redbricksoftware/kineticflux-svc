import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import { CventOAuth2CredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/cvent-oauth2-credentials.dto';
import type { MaterialiserDeps, MaterialiserEntry } from '../context.js';
import type { ValidationEntry } from '../validation.types.js';
import { throwClassifiedMintError } from '../helpers.js';

/**
 * Cvent event-management platform OAuth2 (client_credentials grant). Two-field envelope:
 *   - clientId — non-secret → instance.metadata
 *   - clientSecret — type=password → Vault (SecretRef)
 *   - accessToken — minted JIT via POST to fixed token endpoint — NOT persisted
 *
 * Fixed token endpoint (same for all customers — NO per-tenant subdomain):
 *   POST https://api-platform.cvent.com/ea/oauth2/token
 *   Authorization: Basic base64(clientId:clientSecret)
 *   Body: grant_type=client_credentials&scope=read_event_basic read_attendee_basic
 */
export interface ResolvedCventOAuth2Credentials {
  readonly clientId: string;
  readonly accessToken: string;
}

/**
 * Cvent client_credentials OAuth2 materialiser.
 *
 * clientId is non-secret and lives on instance.metadata (written at credential-save
 * time by splitViaSchema). clientSecret (type=password) lives in Vault.
 * accessToken is minted JIT — NOT persisted.
 *
 * Fixed token endpoint (same for all customers — NO per-tenant subdomain):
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
  let accessToken: string;
  try {
    accessToken = await deps.cventToken.mintToken(merged.clientId, merged.clientSecret);
  } catch (err) {
    throwClassifiedMintError('Cvent', connectorInstanceId, err);
  }

  // clientSecret stays in svc (Vault) — never forwarded to the runner.
  return {
    clientId: merged.clientId,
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
    postValidate: async (_dto, ctx) => {
      const { credsJson } = ctx;
      // Verify credentials by minting a test token — proves clientId + clientSecret are valid.
      const cventTestResult = await ctx.deps.cventToken.testCredentials(credsJson.clientId as string, credsJson.clientSecret as string);
      if (!cventTestResult.ok) {
        throw new BadRequestException({
          message: `Cvent credentials test failed: ${cventTestResult.reason}`,
        });
      }
    },
  },
];
