import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance, SecretRef } from '@kineticflux/shared-dto';
import type { MaterialiserEntry, RenewingMaterialiseContext } from '../context.js';
import { parseEpochMs } from '../helpers.js';

/**
 * Square's tokens live 30 days, so a 24-hour margin is generous: past any single
 * long-running flow, while the refresh still happens roughly once a month.
 */
const SQUARE_TOKEN_EXPIRY_SAFETY_MS = 24 * 60 * 60 * 1000;

/**
 * Square OAuth2 credentials (authType=SQUARE_OAUTH2).
 *
 * merchantId, environment and locationId are non-secret → they live on
 * instance.metadata (written by the OAuth callback from the token response and
 * `GET /v2/locations`). accessToken and refreshToken (type=password) live in Vault.
 *
 * `refreshToken` STAYS IN SVC — never forwarded to the runner or to on-prem
 * agents. It is non-expiring for the code flow, which makes it the single most
 * valuable credential in the pair: it can mint access tokens indefinitely until
 * the seller revokes the authorization. Same withhold bar as AdRoll /
 * Microsoft / Zoom / Zoho.
 *
 * Resolved envelope:
 * `{ authType: 'SQUARE_OAUTH2', creds: { merchantId, environment, accessToken, locationId? } }`.
 */
export interface ResolvedSquareOAuth2Credentials {
  readonly merchantId: string;
  readonly environment: 'production' | 'sandbox';
  readonly accessToken: string;
  readonly locationId?: string;
}

/**
 * Square OAuth2 (SQUARE_OAUTH2) materialiser.
 *
 * Refreshes the 30-day access token svc-side using the deployment-wide Square
 * application credentials (env: SQUARE_CLIENT_ID / SQUARE_CLIENT_SECRET) when
 * the stored token is within a day of expiry. Square's code-flow refresh token
 * is multi-use and non-expiring, so unlike Gusto a concurrent double-refresh is
 * harmless here — last write wins and both tokens stay valid.
 */
async function materialiseSquareOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>, secretRef: SecretRef, deps: RenewingMaterialiseContext['deps']): Promise<ResolvedSquareOAuth2Credentials> {
  // merchantId + environment + locationId are non-secret → instance.metadata.
  // accessToken and refreshToken (type=password) live in Vault. Merge defensively;
  // Vault wins on any collision so a regression that double-stores a token can
  // never leak the metadata copy.
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

  if (typeof merged.merchantId !== 'string' || !merged.merchantId) {
    throw new BadRequestException(`Square OAuth2 ConnectorInstance ${connectorInstanceId} is missing merchantId on metadata`);
  }
  if (typeof merged.accessToken !== 'string' || !merged.accessToken) {
    throw new BadRequestException(`Square OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing accessToken`);
  }
  // Validate the refresh token is present (it is the input to the refresh below)
  // but do NOT forward it to the runner — see the withhold note above.
  if (typeof merged.refreshToken !== 'string' || !merged.refreshToken) {
    throw new BadRequestException(`Square OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing refreshToken`);
  }

  const merchantId = merged.merchantId;
  // An instance created before the environment field existed, or one whose
  // metadata was hand-edited, reads as production — the same safe default the
  // OAuth service and the runner's base-URL map apply.
  const environment: 'production' | 'sandbox' = merged.environment === 'sandbox' ? 'sandbox' : 'production';
  // locationId is genuinely optional: a seller can have no locations yet, and
  // the components that need one take it as an input.
  const locationId = typeof merged.locationId === 'string' && merged.locationId ? merged.locationId : undefined;

  const build = (accessToken: string): ResolvedSquareOAuth2Credentials => (locationId ? { merchantId, environment, accessToken, locationId } : { merchantId, environment, accessToken });

  const clientId = process.env['SQUARE_CLIENT_ID'];
  const clientSecret = process.env['SQUARE_CLIENT_SECRET'];

  if (!clientId || !clientSecret) {
    deps.logger.warn(`Square token refresh skipped for ConnectorInstance ${connectorInstanceId}: SQUARE_CLIENT_ID/SQUARE_CLIENT_SECRET not configured — serving stored token (may be stale)`);
    return build(merged.accessToken);
  }

  // Expiry-aware reuse: hand back the stored token when it is still comfortably
  // valid. `accessTokenExpiresAt` is written by the OAuth callback and by this
  // method's own persistence path below, so it is present from the first resolve.
  const storedExpiresAt = parseEpochMs(merged.accessTokenExpiresAt);
  const now = Date.now();
  if (storedExpiresAt !== undefined && now < storedExpiresAt - SQUARE_TOKEN_EXPIRY_SAFETY_MS) {
    return build(merged.accessToken);
  }

  const refreshed = await deps.squareToken.refresh({
    environment,
    clientId,
    clientSecret,
    refreshToken: merged.refreshToken,
  });
  const accessTokenExpiresAt = now + refreshed.expiresInSec * 1000;

  const updatedSecret: Record<string, unknown> = {
    ...parsed,
    accessToken: refreshed.accessToken,
    refreshToken: refreshed.refreshToken,
    accessTokenExpiresAt,
  };
  try {
    // Phase-aware write-back (W0.12). Best-effort: a write failure must NOT fail
    // the run — the in-memory token is valid for another 30 days and the next
    // resolve simply refreshes again. Square's refresh token is multi-use and
    // non-expiring, so nothing is lost by re-deriving from it (this is the
    // material difference from the Gusto materialiser, which logs at ERROR here).
    await deps.secretRefService.update(instance.organizationId, secretRef.secretRefId, { value: JSON.stringify(updatedSecret) }, 'system-oauth-refresh');
  } catch (err) {
    deps.logger.warn(`Square token refresh persisted-write failed for ConnectorInstance ${connectorInstanceId} (continuing with in-memory token): ${(err as Error).message}`);
  }

  return build(refreshed.accessToken);
}

export const squareEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.SQUARE_OAUTH2,
    renewsStoredToken: true,
    hasApp: () => Boolean(process.env['SQUARE_CLIENT_ID'] && process.env['SQUARE_CLIENT_SECRET']),
    renewalMarginMs: SQUARE_TOKEN_EXPIRY_SAFETY_MS,
    materialise: async (ctx) => ({ authType: ConnectorAuthTypeENUM.SQUARE_OAUTH2, creds: await materialiseSquareOAuth2(ctx.connectorInstanceId, ctx.instance, ctx.parsed, ctx.secretRef, ctx.deps) }),
  },
];
