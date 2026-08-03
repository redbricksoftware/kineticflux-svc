import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from '../context.js';

/**
 * Pinterest OAuth2 credentials (authType=PINTEREST_OAUTH2). Two-field envelope:
 * username is non-secret (discovered via GET /v5/user_account post-token-exchange,
 * stored on instance.metadata). accessToken lives in Vault via SecretRef.
 *
 * QUIRK: Pinterest does NOT expose a stable numeric user id. `username` is the
 * only identifier and CAN CHANGE if the user renames their account. Treat it as
 * a display hint; do NOT use as a stable foreign key.
 *
 * Access tokens: ~30 days. Refresh tokens: ~1 year (rolling) with continuous_refresh=true.
 * v1 deferred-refresh: stale tokens force re-connect via modal.
 *
 * `refreshToken` STAYS IN SVC (Vault) — it is never forwarded to the runner or to
 * on-prem agents. Under v1 deferred-refresh NOTHING consumes it (neither svc nor the
 * runner), so forwarding a ~1-year credential was pure exposure (SVC-SEC-190 /
 * RUN-SEC-071). It remains Vault-side for the v2 refresh path. Same withhold bar as
 * AdRoll (the matched deferred-refresh control).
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
 * For authz-code: tokens pass through directly — NOT minted JIT.
 *
 * QUIRK: Pinterest does NOT expose a stable numeric user id. username CAN CHANGE
 * if the user renames their Pinterest account. Treat it as a display hint only.
 */
function materialisePinterestOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedPinterestOAuth2Credentials {
  // Merge defensively; Vault wins on any collision so a regression that
  // double-stores a token can never leak the metadata copy.
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

  if (typeof merged.username !== 'string' || !merged.username) {
    throw new BadRequestException(`Pinterest OAuth2 ConnectorInstance ${connectorInstanceId} is missing username on metadata`);
  }
  if (typeof merged.accessToken !== 'string' || !merged.accessToken) {
    throw new BadRequestException(`Pinterest OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing accessToken`);
  }
  // Validate the refresh token is present (confirms a complete OAuth handshake was
  // persisted) but do NOT forward it to the runner — see the withhold note on
  // ResolvedPinterestOAuth2Credentials. It stays Vault-side for v2 refresh.
  if (typeof merged.refreshToken !== 'string' || !merged.refreshToken) {
    throw new BadRequestException(`Pinterest OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing refreshToken`);
  }

  return {
    username: merged.username,
    accessToken: merged.accessToken,
  };
}

export const pinterestEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.PINTEREST_OAUTH2,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.PINTEREST_OAUTH2, creds: materialisePinterestOAuth2(ctx.connectorInstanceId, ctx.instance, ctx.parsed) }),
  },
];
