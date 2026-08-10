import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance, SecretRef } from '@kineticflux/shared-dto';
import type { MaterialiserDeps, MaterialiserEntry } from '../context.js';
import { parseEpochMs } from '../helpers.js';

/**
 * Reuse a stored Gusto access token only when it has at least this much
 * validity left. Chosen comfortably larger than the runner's connector-resolver
 * cache TTL (15 min) so a token reused at resolve time cannot expire mid-run,
 * while still avoiding a token round-trip + Vault write on every resolve.
 *
 * Gusto's access tokens live only 2 hours, so this 20-minute margin still
 * leaves roughly 100 minutes of reuse per refresh — enough that a busy flow
 * does not redeem the single-use refresh token on every run.
 */
const GUSTO_TOKEN_EXPIRY_SAFETY_MS = 20 * 60 * 1000;

/**
 * Gusto OAuth2 credentials (authType=GUSTO_OAUTH2).
 *
 * companyUuid and environment are non-secret → they live on instance.metadata
 * (written by the OAuth callback from `GET /v1/token_info` and the deployment's
 * GUSTO_ENVIRONMENT). accessToken and refreshToken (type=password) live in Vault.
 *
 * `refreshToken` STAYS IN SVC — it is never forwarded to the runner or to
 * on-prem agents. Gusto's refresh token is SINGLE-USE, so forwarding it would
 * do more than widen a disclosure blast radius: a runner that redeemed it would
 * invalidate the copy svc is relying on and strand the connection outright.
 * Same withhold bar as AdRoll / Microsoft / Zoom / Zoho.
 *
 * Resolved envelope:
 * `{ authType: 'GUSTO_OAUTH2', creds: { companyUuid, environment, accessToken } }`.
 */
export interface ResolvedGustoOAuth2Credentials {
  readonly companyUuid: string;
  readonly environment: 'production' | 'demo';
  readonly accessToken: string;
}

/**
 * Gusto OAuth2 (GUSTO_OAUTH2) materialiser.
 *
 * Refreshes the 2-hour access token svc-side using the deployment-wide Gusto
 * OAuth client credentials (env: GUSTO_CLIENT_ID / GUSTO_CLIENT_SECRET /
 * GUSTO_OAUTH_REDIRECT_URI — Gusto requires the redirect URI on the refresh
 * grant as well as the code grant).
 *
 * EXPIRY-AWARE, and for Gusto that is not just an optimisation. Its refresh
 * token is single-use with NO reuse grace window, so every avoidable refresh is
 * an avoidable opportunity for two concurrent runs to race and strand the
 * connection. The gate below means a steady-state flow refreshes roughly once
 * every 100 minutes rather than once per run.
 */
async function materialiseGustoOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>, secretRef: SecretRef, deps: MaterialiserDeps): Promise<ResolvedGustoOAuth2Credentials> {
  // companyUuid + environment are non-secret → instance.metadata. accessToken and
  // refreshToken (type=password) live in Vault. Merge defensively; Vault wins on any
  // collision so a regression that double-stores a token can never leak the metadata copy.
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

  if (typeof merged.companyUuid !== 'string' || !merged.companyUuid) {
    throw new BadRequestException(`Gusto OAuth2 ConnectorInstance ${connectorInstanceId} is missing companyUuid on metadata`);
  }
  if (typeof merged.accessToken !== 'string' || !merged.accessToken) {
    throw new BadRequestException(`Gusto OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing accessToken`);
  }
  // Validate the refresh token is present (it is the input to the refresh below)
  // but do NOT forward it to the runner — see the withhold note above.
  if (typeof merged.refreshToken !== 'string' || !merged.refreshToken) {
    throw new BadRequestException(`Gusto OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing refreshToken`);
  }

  const companyUuid = merged.companyUuid;
  // An instance created before the environment field existed, or one whose
  // metadata was hand-edited, reads as production — the same safe default the
  // OAuth service and the runner's base-URL map apply.
  const environment: 'production' | 'demo' = merged.environment === 'demo' ? 'demo' : 'production';

  const clientId = process.env['GUSTO_CLIENT_ID'];
  const clientSecret = process.env['GUSTO_CLIENT_SECRET'];
  const redirectUri = process.env['GUSTO_OAUTH_REDIRECT_URI'];

  if (!clientId || !clientSecret || !redirectUri) {
    deps.logger.warn(`Gusto token refresh skipped for ConnectorInstance ${connectorInstanceId}: GUSTO_CLIENT_ID/GUSTO_CLIENT_SECRET/GUSTO_OAUTH_REDIRECT_URI not configured — serving stored token (may be stale)`);
    return { companyUuid, environment, accessToken: merged.accessToken };
  }

  // Expiry-aware reuse: hand back the stored token when it is still comfortably
  // valid. `accessTokenExpiresAt` is written by the OAuth callback and by this
  // method's own persistence path below, so it is present from the first resolve.
  const storedExpiresAt = parseEpochMs(merged.accessTokenExpiresAt);
  const now = Date.now();
  if (storedExpiresAt !== undefined && now < storedExpiresAt - GUSTO_TOKEN_EXPIRY_SAFETY_MS) {
    return { companyUuid, environment, accessToken: merged.accessToken };
  }

  const refreshed = await deps.gustoToken.refresh({
    environment,
    clientId,
    clientSecret,
    refreshToken: merged.refreshToken,
    redirectUri,
  });
  const accessTokenExpiresAt = now + refreshed.expiresInSec * 1000;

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
    // ERROR, not WARN — deliberately louder than the Microsoft/Zoom equivalents.
    // Those vendors' IdPs keep the old refresh token alive in a grace window, so
    // a lost write costs one wasted refresh. Gusto has already invalidated the
    // old token by the time this line runs, so a lost write means the NEXT
    // refresh fails and the connection is stranded until someone reconnects.
    // The current run still succeeds on the in-memory token, which is why this
    // does not throw — but it must be visible in the logs when it happens.
    deps.logger.error(`Gusto token refresh persisted-write FAILED for ConnectorInstance ${connectorInstanceId} — the rotated single-use refresh token was lost and this connection will need to be reconnected: ${(err as Error).message}`);
  }

  // The rotated refreshToken is persisted to Vault above; only the short-lived
  // accessToken crosses the runner boundary.
  return { companyUuid, environment, accessToken: refreshed.accessToken };
}

export const gustoEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.GUSTO_OAUTH2,
    materialise: async (ctx) => ({ authType: ConnectorAuthTypeENUM.GUSTO_OAUTH2, creds: await materialiseGustoOAuth2(ctx.connectorInstanceId, ctx.instance, ctx.parsed, ctx.secretRef, ctx.deps) }),
  },
];
