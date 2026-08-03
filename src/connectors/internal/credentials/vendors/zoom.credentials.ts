import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance, SecretRef } from '@kineticflux/shared-dto';
import type { MaterialiserDeps, MaterialiserEntry } from '../context.js';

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

/**
 * Zoom OAuth2 (ZOOM_OAUTH2) materialiser.
 *
 * Refreshes the access token svc-side using the deployment-wide Zoom OAuth
 * client credentials (env: ZOOM_OAUTH_CLIENT_ID / ZOOM_OAUTH_CLIENT_SECRET).
 * Zoom rotates the refresh token on each refresh (90-day rolling, single-use)
 * — the new refreshToken is written back to Vault. Same best-effort write +
 * concurrency semantics as materialiseMicrosoftOAuth2.
 */
async function materialiseZoomOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>, secretRef: SecretRef, deps: MaterialiserDeps): Promise<ResolvedZoomOAuth2Credentials> {
  // userId and accountId are non-secret → live on instance.metadata (written by the OAuth
  // callback after calling GET /v2/users/me). accessToken and refreshToken (type=password)
  // live in Vault. Merge defensively; Vault wins on any collision so a regression that
  // double-stores a token can never leak the metadata copy.
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
  if (typeof merged.userId !== 'string' || !merged.userId) {
    throw new BadRequestException(`Zoom OAuth2 ConnectorInstance ${connectorInstanceId} is missing userId on metadata`);
  }
  if (typeof merged.accountId !== 'string' || !merged.accountId) {
    throw new BadRequestException(`Zoom OAuth2 ConnectorInstance ${connectorInstanceId} is missing accountId on metadata`);
  }
  if (typeof merged.accessToken !== 'string' || !merged.accessToken) {
    throw new BadRequestException(`Zoom OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing accessToken`);
  }
  // Validate the refresh token is present (confirms a complete OAuth handshake was
  // persisted, and it is the input to the refresh below) but do NOT forward it to
  // the runner — see the withhold note on ResolvedZoomOAuth2Credentials.
  if (typeof merged.refreshToken !== 'string' || !merged.refreshToken) {
    throw new BadRequestException(`Zoom OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing refreshToken`);
  }

  const clientId = process.env['ZOOM_OAUTH_CLIENT_ID'];
  const clientSecret = process.env['ZOOM_OAUTH_CLIENT_SECRET'];

  if (!clientId || !clientSecret) {
    deps.logger.warn(`Zoom token refresh skipped for ConnectorInstance ${connectorInstanceId}: ZOOM_OAUTH_CLIENT_ID/ZOOM_OAUTH_CLIENT_SECRET not configured — serving stored token (may be stale)`);
    return {
      userId: merged.userId,
      accountId: merged.accountId,
      accessToken: merged.accessToken,
    };
  }

  const refreshed = await deps.zoomToken.refresh({ clientId, clientSecret, refreshToken: merged.refreshToken });
  const accessTokenExpiresAt = Date.now() + refreshed.expiresInSec * 1000;

  const updatedSecret: Record<string, unknown> = {
    ...parsed,
    accessToken: refreshed.accessToken,
    refreshToken: refreshed.refreshToken,
    accessTokenExpiresAt,
  };
  try {
    // Phase-aware write-back (W0.12).
    await deps.secretRefService.update(instance.organizationId, secretRef.secretRefId, { value: JSON.stringify(updatedSecret) }, 'system-oauth-refresh');
  } catch (err) {
    deps.logger.warn(`Zoom token refresh persisted-write failed for ConnectorInstance ${connectorInstanceId} (continuing with in-memory token): ${(err as Error).message}`);
  }

  // The rotated refreshToken is persisted to Vault above; only the short-lived
  // accessToken crosses the runner boundary.
  return {
    userId: merged.userId,
    accountId: merged.accountId,
    accessToken: refreshed.accessToken,
  };
}

export const zoomEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.ZOOM_OAUTH2,
    materialise: async (ctx) => ({ authType: ConnectorAuthTypeENUM.ZOOM_OAUTH2, creds: await materialiseZoomOAuth2(ctx.connectorInstanceId, ctx.instance, ctx.parsed, ctx.secretRef, ctx.deps) }),
  },
];
