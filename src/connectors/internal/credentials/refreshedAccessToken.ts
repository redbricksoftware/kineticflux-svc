import type { OauthRefreshVendor } from '../../services/oauthRefreshToken.service.js';
import type { MaterialiseContext } from './context.js';
import { parseEpochMs, ReconnectException, throwClassifiedMintError } from './helpers.js';
import { isTransientMintError } from '../mintErrorClassifier.js';

/** Longer than the runner keeps a resolved credential (15 minutes), so a token cannot expire while a run holds it. */
const EXPIRY_SAFETY_MS = 20 * 60 * 1000;

const VENDORS: Readonly<Record<OauthRefreshVendor, { label: string; envPrefix: string }>> = {
  airtable: { label: 'Airtable', envPrefix: 'AIRTABLE' },
  linear: { label: 'Linear', envPrefix: 'LINEAR' },
  docusign: { label: 'DocuSign', envPrefix: 'DOCUSIGN' },
  'docusign-demo': { label: 'DocuSign', envPrefix: 'DOCUSIGN' },
};

/**
 * The access token of an OAuth2 connection, renewed first when it is about to expire
 * or when its expiry is unknown (connections made before the expiry was stored). The
 * new pair goes back to the vault. Only the access token may leave svc.
 */
export async function refreshedAccessToken(vendor: OauthRefreshVendor, ctx: MaterialiseContext): Promise<string> {
  const { label, envPrefix } = VENDORS[vendor];
  const { connectorInstanceId, parsed, deps } = ctx;
  const { accessToken, refreshToken } = parsed;
  // Nobody can type these tokens in: they come from the vendor's sign-in page.
  const again = `Its sign-in at ${label} is no longer valid. Reconnect it through the sign-in page of ${label}.`;
  if (typeof accessToken !== 'string' || !accessToken) {
    throw new ReconnectException(`${label} OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing accessToken`, again);
  }
  if (typeof refreshToken !== 'string' || !refreshToken) {
    throw new ReconnectException(`${label} OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing refreshToken`, again);
  }

  const now = Date.now();
  const expiresAt = parseEpochMs(parsed.accessTokenExpiresAt);
  if (expiresAt !== undefined && now < expiresAt - EXPIRY_SAFETY_MS) return accessToken;

  const clientId = process.env[`${envPrefix}_OAUTH_CLIENT_ID`];
  const clientSecret = process.env[`${envPrefix}_OAUTH_CLIENT_SECRET`];
  if (!clientId || !clientSecret) {
    deps.logger.warn(`${label} token refresh skipped for ConnectorInstance ${connectorInstanceId}: ${envPrefix}_OAUTH_CLIENT_ID/${envPrefix}_OAUTH_CLIENT_SECRET not configured — serving stored token (may be stale)`);
    return accessToken;
  }

  const refreshed = await deps.oauthRefreshToken.refresh(vendor, { clientId, clientSecret, refreshToken }).catch((err: unknown) => {
    if (isTransientMintError(err)) throwClassifiedMintError(label, connectorInstanceId, err);
    throw new ReconnectException(`${label} token mint failed for ConnectorInstance ${connectorInstanceId}: ${err instanceof Error ? err.message : String(err)}`, again);
  });
  const value = JSON.stringify({ ...parsed, accessToken: refreshed.accessToken, refreshToken: refreshed.refreshToken, accessTokenExpiresAt: now + refreshed.expiresInSec * 1000 });
  try {
    await deps.secretRefService.update(ctx.instance.organizationId, ctx.secretRef.secretRefId, { value }, 'system-oauth-refresh');
  } catch (err) {
    // This run still has a valid token, so it goes on. The stored refresh token is spent.
    deps.logger.error(`${label} token refresh could not be stored for ConnectorInstance ${connectorInstanceId} — the rotated refresh token was lost and this connection may need to be reconnected: ${(err as Error).message}`);
  }
  return refreshed.accessToken;
}
