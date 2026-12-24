import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { MaterialiserEntry, RenewingMaterialiseContext } from '../context.js';
import { readMetadataString } from '../helpers.js';
import { hasAppOf, refreshedTokenUntil, RINGCENTRAL_SAFETY_MS } from '../refreshedAccessToken.js';

/**
 * RingCentral OAuth2 (authType=RINGCENTRAL_OAUTH2). Four-field envelope:
 * environment ('sandbox'|'production'), accountId, and extensionId are non-secret
 * (live on instance.metadata, discovered via /restapi/v1.0/account/~/extension/~
 * immediately after the OAuth callback); accessToken lives in Vault via SecretRef.
 * Access tokens expire in ~1 hour.
 * svc renews them, see refreshedTokenUntil.
 *
 * `refreshToken` STAYS IN SVC (Vault) — it is never forwarded to the runner or to
 * on-prem agents (SVC-SEC-190 / RUN-SEC-071).
 */
export interface ResolvedRingcentralOAuth2Credentials {
  readonly environment: 'sandbox' | 'production';
  readonly accountId: string;
  readonly extensionId: string;
  readonly accessToken: string;
}

/** The ids and the environment come from the sign-in and are not secret, so they are in the metadata. */
async function materialiseRingcentralOAuth2(ctx: RenewingMaterialiseContext): Promise<{ creds: ResolvedRingcentralOAuth2Credentials; expiresAt?: string }> {
  const { connectorInstanceId, instance } = ctx;
  const environment = readMetadataString(instance.metadata, 'environment');
  if (environment !== 'sandbox' && environment !== 'production') {
    throw new BadRequestException(`RingCentral OAuth2 ConnectorInstance ${connectorInstanceId} is missing or invalid \`environment\` on metadata (must be "sandbox" or "production")`);
  }
  const accountId = readMetadataString(instance.metadata, 'accountId');
  if (!accountId) {
    throw new BadRequestException(`RingCentral OAuth2 ConnectorInstance ${connectorInstanceId} is missing accountId on metadata`);
  }
  const extensionId = readMetadataString(instance.metadata, 'extensionId');
  if (!extensionId) {
    throw new BadRequestException(`RingCentral OAuth2 ConnectorInstance ${connectorInstanceId} is missing extensionId on metadata`);
  }
  const { accessToken, expiresAt } = await refreshedTokenUntil(environment === 'sandbox' ? 'ringcentral-sandbox' : 'ringcentral', ctx);
  return { creds: { environment, accountId, extensionId, accessToken }, ...(expiresAt ? { expiresAt } : {}) };
}

export const ringcentralEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.RINGCENTRAL_OAUTH2,
    renewsStoredToken: true,
    // https://developers.ringcentral.com/guide/authentication/refresh-tokens
    refreshTokenDays: 7,
    hasApp: hasAppOf('ringcentral'),
    renewalMarginMs: RINGCENTRAL_SAFETY_MS,
    materialise: async (ctx) => ({ authType: ConnectorAuthTypeENUM.RINGCENTRAL_OAUTH2, ...(await materialiseRingcentralOAuth2(ctx)) }),
  },
];
