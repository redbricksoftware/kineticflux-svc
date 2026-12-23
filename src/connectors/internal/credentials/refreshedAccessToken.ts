import { BadRequestException } from '@nestjs/common';
import type { OauthRefreshVendor } from '../../services/oauthRefreshToken.service.js';
import type { MaterialiserDeps, RenewingMaterialiseContext } from './context.js';
import { parseEpochMs, throwClassifiedMintError, TOKEN_EXPIRY_SAFETY_MS } from './helpers.js';

interface RefreshClient {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

interface VendorOfTokens {
  readonly label: string;
  /** Prefix of the variables with the OAuth app of this deployment: `<prefix>_CLIENT_ID` and `<prefix>_CLIENT_SECRET`. */
  readonly appEnv: string;
  readonly safetyMs?: number;
  readonly refresh?: (deps: MaterialiserDeps, client: RefreshClient) => Promise<{ accessToken: string; refreshToken: string; expiresInSec: number }>;
}

/**
 * RingCentral ends the old access token as soon as there is a new one, so renewing early would stop the runs that
 * still hold it. https://developers.ringcentral.com/guide/authentication/refresh-tokens
 */
const RINGCENTRAL = { label: 'RingCentral', appEnv: 'RINGCENTRAL_OAUTH', safetyMs: 5 * 60 * 1000 };

const VENDORS: Readonly<Record<OauthRefreshVendor | 'jira' | 'quickbooks' | 'xero' | 'zoom', VendorOfTokens>> = {
  airtable: { label: 'Airtable', appEnv: 'AIRTABLE_OAUTH' },
  linear: { label: 'Linear', appEnv: 'LINEAR_OAUTH' },
  ringcentral: RINGCENTRAL,
  'ringcentral-sandbox': RINGCENTRAL,
  adroll: { label: 'AdRoll', appEnv: 'ADROLL' },
  jira: { label: 'Jira', appEnv: 'JIRA_OAUTH', refresh: (deps, client) => deps.jiraToken.refresh(client) },
  quickbooks: { label: 'QuickBooks', appEnv: 'QUICKBOOKS_OAUTH', refresh: (deps, client) => deps.quickbooksToken.refresh(client) },
  xero: { label: 'Xero', appEnv: 'XERO_OAUTH', refresh: (deps, client) => deps.xeroToken.refresh(client) },
  zoom: { label: 'Zoom', appEnv: 'ZOOM_OAUTH', refresh: (deps, client) => deps.zoomToken.refresh(client) },
};

/**
 * The access token of an OAuth2 connection, renewed first when it is about to expire
 * or when its expiry is unknown (connections made before the expiry was stored). The
 * new pair goes back to the vault. Only the access token may leave svc.
 */
export async function refreshedAccessToken(vendor: keyof typeof VENDORS, ctx: RenewingMaterialiseContext): Promise<string> {
  const { label, appEnv, safetyMs = TOKEN_EXPIRY_SAFETY_MS, refresh } = VENDORS[vendor];
  const { connectorInstanceId, parsed, deps } = ctx;
  const { accessToken, refreshToken } = parsed;
  if (typeof accessToken !== 'string' || !accessToken) {
    throw new BadRequestException(`${label} OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing accessToken`);
  }
  if (typeof refreshToken !== 'string' || !refreshToken) {
    throw new BadRequestException(`${label} OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing refreshToken`);
  }

  const now = Date.now();
  const expiresAt = parseEpochMs(parsed.accessTokenExpiresAt);
  if (expiresAt !== undefined && now < expiresAt - safetyMs) return accessToken;

  const clientId = process.env[`${appEnv}_CLIENT_ID`];
  const clientSecret = process.env[`${appEnv}_CLIENT_SECRET`];
  if (!clientId || !clientSecret) {
    deps.logger.warn(`${label} token refresh skipped for ConnectorInstance ${connectorInstanceId}: ${appEnv}_CLIENT_ID/${appEnv}_CLIENT_SECRET not configured — serving stored token (may be stale)`);
    return accessToken;
  }

  const client = { clientId, clientSecret, refreshToken };
  const refreshed = await (refresh ? refresh(deps, client) : deps.oauthRefreshToken.refresh(vendor as OauthRefreshVendor, client)).catch((err: unknown) => throwClassifiedMintError(label, connectorInstanceId, err));
  const value = JSON.stringify({ ...parsed, accessToken: refreshed.accessToken, refreshToken: refreshed.refreshToken, accessTokenExpiresAt: now + refreshed.expiresInSec * 1000 });
  try {
    await deps.secretRefService.update(ctx.instance.organizationId, ctx.secretRef.secretRefId, { value }, 'system-oauth-refresh');
  } catch (err) {
    // This run still has a valid token, so it goes on. The stored refresh token is spent.
    deps.logger.error(`${label} token refresh could not be stored for ConnectorInstance ${connectorInstanceId} — the rotated refresh token was lost and this connection may need to be reconnected: ${(err as Error).message}`);
  }
  return refreshed.accessToken;
}
