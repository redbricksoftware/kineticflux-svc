import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { MaterialiserEntry, RenewingMaterialiseContext } from '../context.js';
import { hasAppOf, refreshedAccessToken } from '../refreshedAccessToken.js';

/**
 * Pinterest OAuth2 credentials (authType=PINTEREST_OAUTH2). Two-field envelope:
 * username is non-secret (discovered via GET /v5/user_account post-token-exchange,
 * stored on instance.metadata). accessToken lives in Vault via SecretRef.
 *
 * QUIRK: Pinterest does NOT expose a stable numeric user id. `username` is the
 * only identifier and CAN CHANGE if the user renames their account. Treat it as
 * a display hint; do NOT use as a stable foreign key.
 *
 * `refreshToken` STAYS IN SVC (Vault): it is never forwarded to the runner or to
 * on-prem agents (SVC-SEC-190). svc renews the access token with it, see refreshedAccessToken.
 */
export interface ResolvedPinterestOAuth2Credentials {
  readonly username: string;
  readonly accessToken: string;
}

/**
 * Pinterest OAuth2 (authorization-code) materialiser.
 *
 * username is non-secret and lives on instance.metadata (written by the OAuth
 * callback from GET /v5/user_account post-token-exchange).
 * accessToken and refreshToken (both type=password) live in Vault.
 *
 * QUIRK: Pinterest does NOT expose a stable numeric user id. username CAN CHANGE
 * if the user renames their Pinterest account. Treat it as a display hint only.
 */
async function materialisePinterestOAuth2(ctx: RenewingMaterialiseContext): Promise<ResolvedPinterestOAuth2Credentials> {
  const { connectorInstanceId, instance, parsed } = ctx;
  // Merge defensively; Vault wins on any collision so a regression that
  // double-stores a token can never leak the metadata copy.
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

  if (typeof merged.username !== 'string' || !merged.username) {
    throw new BadRequestException(`Pinterest OAuth2 ConnectorInstance ${connectorInstanceId} is missing username on metadata`);
  }
  return { username: merged.username, accessToken: await refreshedAccessToken('pinterest', ctx) };
}

export const pinterestEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.PINTEREST_OAUTH2,
    renewsStoredToken: true,
    // https://developers.pinterest.com/docs/getting-started/set-up-authentication-and-authorization/
    refreshTokenDays: 60,
    hasApp: hasAppOf('pinterest'),
    materialise: async (ctx) => ({ authType: ConnectorAuthTypeENUM.PINTEREST_OAUTH2, creds: await materialisePinterestOAuth2(ctx) }),
  },
];
