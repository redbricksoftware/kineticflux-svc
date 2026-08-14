import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import { PaypalOAuth2CredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/paypal-oauth2-credentials.dto';
import type { MaterialiserDeps, MaterialiserEntry } from '../context.js';
import type { ValidationEntry } from '../validation.types.js';
import { throwClassifiedMintError } from '../helpers.js';

/**
 * PayPal client-credentials OAuth2 (authType=PAYPAL_OAUTH2). Three-field envelope:
 * environment ('sandbox' | 'live') and clientId are non-secret (live on
 * instance.metadata). accessToken is minted JIT by svc during resolution — NOT
 * persisted in Vault. The clientSecret NEVER leaves svc: it lives only in Vault
 * and is read solely by the resolve-time mint here (and the testAdapter); it is
 * NOT part of the resolved envelope handed to the runner.
 * API base: sandbox=https://api-m.sandbox.paypal.com  live=https://api-m.paypal.com
 */
export interface ResolvedPaypalOAuth2Credentials {
  readonly environment: 'sandbox' | 'live';
  readonly clientId: string;
  readonly accessToken: string;
}

/**
 * PayPal OAuth2 (client_credentials) materialiser.
 *
 * environment ('sandbox'|'live') and clientId are non-secret → live on instance.metadata.
 * clientSecret (type=password) lives in Vault via SecretRef.
 * accessToken is minted JIT via HTTP Basic — NOT persisted in Vault.
 *
 * Merge defensively: Vault wins on any collision so a regression that double-stores
 * a secret can never leak the metadata copy.
 */
async function materialisePaypalOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>, deps: MaterialiserDeps): Promise<ResolvedPaypalOAuth2Credentials> {
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

  if (typeof merged.environment !== 'string' || (merged.environment !== 'sandbox' && merged.environment !== 'live')) {
    throw new BadRequestException(`PayPal OAuth2 ConnectorInstance ${connectorInstanceId} is missing or invalid \`environment\` on metadata (must be "sandbox" or "live")`);
  }
  const environment = merged.environment;

  if (typeof merged.clientId !== 'string' || !merged.clientId) {
    throw new BadRequestException(`PayPal OAuth2 ConnectorInstance ${connectorInstanceId} is missing \`clientId\` on metadata`);
  }
  if (typeof merged.clientSecret !== 'string' || !merged.clientSecret) {
    throw new BadRequestException(`PayPal OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing \`clientSecret\``);
  }

  // Mint a fresh access token JIT — valid for ~9 hours (PayPal spec).
  // Never persisted in Vault; generated on every resolve call.
  let accessToken: string;
  try {
    accessToken = await deps.paypalToken.mintToken(environment, merged.clientId, merged.clientSecret);
  } catch (err) {
    throwClassifiedMintError('PayPal', connectorInstanceId, err);
  }

  // clientSecret is intentionally NOT returned — it stays in svc (Vault).
  // The runner receives only the short-lived JIT-minted accessToken.
  return {
    environment,
    clientId: merged.clientId,
    accessToken,
  };
}

export const paypalEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.PAYPAL_OAUTH2,
    materialise: async (ctx) => ({ authType: ConnectorAuthTypeENUM.PAYPAL_OAUTH2, creds: await materialisePaypalOAuth2(ctx.connectorInstanceId, ctx.instance, ctx.parsed, ctx.deps) }),
  },
];

export const paypalValidationEntries: ValidationEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.PAYPAL_OAUTH2,
    dtoClass: PaypalOAuth2CredentialsDTO,
    label: 'PayPal',
    // Save-time validation is shape/format-only (see CredentialValidationService.validateCredsShape).
    // LIVE credential verification (test-token mint via paypalToken) runs at Test-Connection:
    // ConnectorInstanceService.testInstance → ConnectorRegistryService.validateAndRun → the
    // 'paypal' testAdapter. A save-time postValidate here was dead-on-arrival — paypal is
    // schema-registered, so validateCredsShape returns on its schema branch first.
  },
];
