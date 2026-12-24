import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { MaterialiserEntry, RenewingMaterialiseContext } from '../context.js';
import { readMetadataString } from '../helpers.js';
import { hasAppOf, refreshedAccessToken } from '../refreshedAccessToken.js';

/**
 * Zoom OAuth2 credentials (authType=ZOOM_OAUTH2). Three-field envelope:
 * userId (Zoom user UUID, ~22 chars) and accountId are non-secret (live on
 * instance.metadata from the /v2/users/me endpoint post-token-exchange);
 * accessToken is the short-lived (1 hour) OAuth2 bearer token svc refreshes
 * JIT at resolve time.
 *
 * `refreshToken` STAYS IN SVC (Vault) — it is never forwarded to the runner or to
 * on-prem agents. It is a 90-day rolling, single-use credential that svc alone
 * consumes (and rotates) in `materialiseZoomOAuth2`; the runner reads only
 * `accessToken`, so forwarding it only widened the blast radius of a runner memory
 * disclosure (SVC-SEC-190 / RUN-SEC-071). Same withhold bar as AdRoll / Microsoft /
 * Zoho. Mirrors ZoomOAuth2CredentialsDTO in shared-dto.
 */
export interface ResolvedZoomOAuth2Credentials {
  readonly userId: string;
  readonly accountId: string;
  readonly accessToken: string;
}

/** The ids come from the sign-in and are not secret, so they are in the metadata. svc renews the token, see refreshedAccessToken. */
async function materialiseZoomOAuth2(ctx: RenewingMaterialiseContext): Promise<ResolvedZoomOAuth2Credentials> {
  const userId = readMetadataString(ctx.instance.metadata, 'userId');
  if (!userId) {
    throw new BadRequestException(`Zoom OAuth2 ConnectorInstance ${ctx.connectorInstanceId} is missing userId on metadata`);
  }
  const accountId = readMetadataString(ctx.instance.metadata, 'accountId');
  if (!accountId) {
    throw new BadRequestException(`Zoom OAuth2 ConnectorInstance ${ctx.connectorInstanceId} is missing accountId on metadata`);
  }
  return { userId, accountId, accessToken: await refreshedAccessToken('zoom', ctx) };
}

export const zoomEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.ZOOM_OAUTH2,
    renewsStoredToken: true,
    // https://developers.zoom.us/docs/integrations/oauth/
    refreshTokenDays: 90,
    hasApp: hasAppOf('zoom'),
    materialise: async (ctx) => ({ authType: ConnectorAuthTypeENUM.ZOOM_OAUTH2, creds: await materialiseZoomOAuth2(ctx) }),
  },
];
