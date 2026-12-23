import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { MaterialiserEntry, RenewingMaterialiseContext } from '../context.js';
import { readMetadataString } from '../helpers.js';
import { hasAppOf, refreshedAccessToken } from '../refreshedAccessToken.js';

/**
 * QuickBooks Online OAuth2 credentials (authType=QUICKBOOKS_OAUTH2). Two-field envelope:
 * realmId is non-secret (Intuit company ID, 6–20 digits, lives on instance.metadata
 * from the OAuth callback query param); accessToken is the short-lived (~1 hour)
 * OAuth2 bearer token svc refreshes JIT at resolve time.
 *
 * `refreshToken` STAYS IN SVC (Vault) — it is never forwarded to the runner or to
 * on-prem agents. It is a ~100-day rolling credential that svc alone consumes (and
 * rotates) in `materialiseQuickbooksOAuth2`; the runner reads only `accessToken`, so
 * forwarding it only widened the blast radius of a runner memory disclosure
 * (SVC-SEC-190 / RUN-SEC-043). Same withhold bar as AdRoll / Microsoft / Zoho.
 * Mirrors QuickbooksOAuth2CredentialsDTO in shared-dto.
 */
export interface ResolvedQuickbooksOAuth2Credentials {
  readonly realmId: string;
  readonly accessToken: string;
}

/** The ids come from the sign-in and are not secret, so they are in the metadata. svc renews the token, see refreshedAccessToken. */
async function materialiseQuickbooksOAuth2(ctx: RenewingMaterialiseContext): Promise<ResolvedQuickbooksOAuth2Credentials> {
  const realmId = readMetadataString(ctx.instance.metadata, 'realmId');
  if (!realmId) {
    throw new BadRequestException(`QuickBooks Online OAuth2 ConnectorInstance ${ctx.connectorInstanceId} is missing realmId on metadata`);
  }
  return { realmId, accessToken: await refreshedAccessToken('quickbooks', ctx) };
}

export const quickbooksEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.QUICKBOOKS_OAUTH2,
    renewsStoredToken: true,
    // https://developer.intuit.com/app/developer/qbo/docs/develop/authentication-and-authorization/faq. After five years it ends for good.
    // Known from a search only: the page itself could not be read.
    refreshTokenDays: 100,
    hasApp: hasAppOf('quickbooks'),
    materialise: async (ctx) => ({ authType: ConnectorAuthTypeENUM.QUICKBOOKS_OAUTH2, creds: await materialiseQuickbooksOAuth2(ctx) }),
  },
];
