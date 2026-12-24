import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { MaterialiserEntry, RenewingMaterialiseContext } from '../context.js';
import { readMetadataString } from '../helpers.js';
import { hasAppOf, refreshedAccessToken } from '../refreshedAccessToken.js';

/**
 * AdRoll (NextRoll) OAuth2 credential shape (authType=ADROLL_OAUTH2).
 *
 * advertisableEid is non-secret → lives on instance.metadata (discovered via
 * GET /api/v1/organization/get_advertisables immediately after the OAuth token
 * exchange). accessToken and refreshToken (type=password) live in Vault.
 *
 * Key quirk: every NextRoll API call also requires ?apikey={clientId}. The
 * clientId is stored in instance.metadata (non-secret) and is the platform
 * OAuth app's client_id (NOT the client_secret). The runner reads it from
 * instance.metadata and appends it to every request.
 *
 * Access tokens expire ~24 hours; refresh tokens ~1 year (rolling).
 * svc renews the access token, see refreshedAccessToken.
 *
 * SECURITY (adroll-secrev P2): the ~1-year refresh token lives in Vault but is
 * deliberately NOT included in the runner-facing envelope: that would only widen the
 * blast radius of a runner compromise.
 *
 * Resolved envelope:
 * `{ authType: 'ADROLL_OAUTH2', creds: { advertisableEid, accessToken } }`.
 */
export interface ResolvedAdrollOAuth2Credentials {
  readonly advertisableEid: string;
  readonly accessToken: string;
}

/**
 * advertisableEid comes from the sign-in and is not secret, so it is in the metadata.
 *
 * Note: clientId (also stored in metadata as the ?apikey= param) is NOT included in the
 * resolved credentials envelope because the runner reads ADROLL_CLIENT_ID from the
 * platform env var directly. The metadata copy is only a convenience for UX display.
 */
async function materialiseAdrollOAuth2(ctx: RenewingMaterialiseContext): Promise<ResolvedAdrollOAuth2Credentials> {
  const advertisableEid = readMetadataString(ctx.instance.metadata, 'advertisableEid');
  if (!advertisableEid) {
    throw new BadRequestException(`AdRoll OAuth2 ConnectorInstance ${ctx.connectorInstanceId} is missing advertisableEid on metadata`);
  }
  return { advertisableEid, accessToken: await refreshedAccessToken('adroll', ctx) };
}

export const adrollEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.ADROLL_OAUTH2,
    renewsStoredToken: true,
    // https://apidocs.nextroll.com/guides/oauth.html
    refreshTokenDays: 365,
    hasApp: hasAppOf('adroll'),
    materialise: async (ctx) => ({ authType: ConnectorAuthTypeENUM.ADROLL_OAUTH2, creds: await materialiseAdrollOAuth2(ctx) }),
  },
];
