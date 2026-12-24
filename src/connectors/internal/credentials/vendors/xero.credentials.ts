import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { MaterialiserEntry, RenewingMaterialiseContext } from '../context.js';
import { readMetadataString } from '../helpers.js';
import { hasAppOf, refreshedAccessToken } from '../refreshedAccessToken.js';

/**
 * Xero OAuth2 credentials (authType=XERO_OAUTH2). Two-field envelope:
 * tenantId is non-secret (UUID, lives on instance.metadata from the /connections
 * endpoint post-token-exchange); accessToken is the short-lived (~30 min) OAuth2
 * bearer token svc refreshes JIT at resolve time.
 *
 * `refreshToken` STAYS IN SVC (Vault) — it is never forwarded to the runner or to
 * on-prem agents. It is a 60-day rolling credential that svc alone consumes (and
 * rotates) in `materialiseXeroOAuth2`; the runner reads only `accessToken`, so
 * forwarding it only widened the blast radius of a runner memory disclosure
 * (SVC-SEC-190 / RUN-SEC-043). Same withhold bar as AdRoll / Microsoft / Zoho.
 * Mirrors XeroOAuth2CredentialsDTO in shared-dto.
 */
export interface ResolvedXeroOAuth2Credentials {
  readonly tenantId: string;
  readonly accessToken: string;
}

/** The ids come from the sign-in and are not secret, so they are in the metadata. svc renews the token, see refreshedAccessToken. */
async function materialiseXeroOAuth2(ctx: RenewingMaterialiseContext): Promise<ResolvedXeroOAuth2Credentials> {
  const tenantId = readMetadataString(ctx.instance.metadata, 'tenantId');
  if (!tenantId) {
    throw new BadRequestException(`Xero OAuth2 ConnectorInstance ${ctx.connectorInstanceId} is missing tenantId on metadata`);
  }
  return { tenantId, accessToken: await refreshedAccessToken('xero', ctx) };
}

export const xeroEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.XERO_OAUTH2,
    renewsStoredToken: true,
    // https://github.com/XeroAPI/xero-node (README of the SDK; Xero's own page could not be read)
    refreshTokenDays: 60,
    hasApp: hasAppOf('xero'),
    materialise: async (ctx) => ({ authType: ConnectorAuthTypeENUM.XERO_OAUTH2, creds: await materialiseXeroOAuth2(ctx) }),
  },
];
