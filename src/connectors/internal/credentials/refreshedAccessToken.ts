import type { OauthRefreshVendor } from '../../services/oauthRefreshToken.service.js';
import type { MaterialiserDeps, RenewingMaterialiseContext } from './context.js';
import { parseEpochMs, ReconnectException, throwClassifiedMintError, TOKEN_EXPIRY_SAFETY_MS } from './helpers.js';
import { isTransientMintError, SignInEndedException } from '../mintErrorClassifier.js';

const DAY_MS = 24 * 60 * 60 * 1000;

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
  /** How long an access token lives, where that is weeks: without a stored expiry it can outlive a refresh token that is refused. */
  readonly accessTokenDays?: number;
  readonly refresh?: (deps: MaterialiserDeps, client: RefreshClient) => Promise<{ accessToken: string; refreshToken: string; expiresInSec: number }>;
}

/**
 * RingCentral ends the old access token as soon as there is a new one, so renewing early would stop the runs that
 * still hold it. https://developers.ringcentral.com/guide/authentication/refresh-tokens
 */
export const RINGCENTRAL_SAFETY_MS = 5 * 60 * 1000;
const RINGCENTRAL = { label: 'RingCentral', appEnv: 'RINGCENTRAL_OAUTH', safetyMs: RINGCENTRAL_SAFETY_MS };

const VENDORS: Readonly<Record<OauthRefreshVendor | 'jira' | 'quickbooks' | 'xero' | 'zoom', VendorOfTokens>> = {
  airtable: { label: 'Airtable', appEnv: 'AIRTABLE_OAUTH' },
  linear: { label: 'Linear', appEnv: 'LINEAR_OAUTH' },
  docusign: { label: 'DocuSign', appEnv: 'DOCUSIGN_OAUTH' },
  'docusign-demo': { label: 'DocuSign', appEnv: 'DOCUSIGN_OAUTH' },
  ringcentral: RINGCENTRAL,
  'ringcentral-sandbox': RINGCENTRAL,
  outreach: { label: 'Outreach', appEnv: 'OUTREACH_OAUTH' },
  adroll: { label: 'AdRoll', appEnv: 'ADROLL' },
  pinterest: { label: 'Pinterest', appEnv: 'PINTEREST_OAUTH', accessTokenDays: 30 },
  linkedin: { label: 'LinkedIn', appEnv: 'LINKEDIN_OAUTH', accessTokenDays: 60 },
  jira: { label: 'Jira', appEnv: 'JIRA_OAUTH', refresh: (deps, client) => deps.jiraToken.refresh(client) },
  quickbooks: { label: 'QuickBooks', appEnv: 'QUICKBOOKS_OAUTH', refresh: (deps, client) => deps.quickbooksToken.refresh(client) },
  xero: { label: 'Xero', appEnv: 'XERO_OAUTH', refresh: (deps, client) => deps.xeroToken.refresh(client) },
  zoom: { label: 'Zoom', appEnv: 'ZOOM_OAUTH', refresh: (deps, client) => deps.zoomToken.refresh(client) },
};

/** For `hasApp` of a MaterialiserEntry. */
export const hasAppOf = (vendor: keyof typeof VENDORS) => (): boolean => Boolean(process.env[`${VENDORS[vendor].appEnv}_CLIENT_ID`] && process.env[`${VENDORS[vendor].appEnv}_CLIENT_SECRET`]);

/**
 * The access token of an OAuth2 connection, renewed first when it is about to expire
 * or when its expiry is unknown (connections made before the expiry was stored). The
 * new pair goes back to the vault. Only the access token may leave svc.
 */
export const refreshedAccessToken = async (vendor: keyof typeof VENDORS, ctx: RenewingMaterialiseContext): Promise<string> => (await refreshedTokenUntil(vendor, ctx)).accessToken;

/**
 * Also until when the token is good, as an ISO time. The others are renewed so early that the runner never keeps one
 * for too long; for RingCentral it has to know (runner-014-02).
 */
export async function refreshedTokenUntil(vendor: keyof typeof VENDORS, ctx: RenewingMaterialiseContext): Promise<{ accessToken: string; expiresAt?: string }> {
  const { label, appEnv, safetyMs = TOKEN_EXPIRY_SAFETY_MS, accessTokenDays, refresh } = VENDORS[vendor];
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
  // From `safetyMs` before its end the next one to ask may renew it, which can end this one.
  if (expiresAt !== undefined && now < expiresAt - safetyMs) return { accessToken, expiresAt: new Date(expiresAt - safetyMs).toISOString() };

  const clientId = process.env[`${appEnv}_CLIENT_ID`];
  const clientSecret = process.env[`${appEnv}_CLIENT_SECRET`];
  if (!clientId || !clientSecret) {
    deps.logger.warn(`${label} token refresh skipped for ConnectorInstance ${connectorInstanceId}: ${appEnv}_CLIENT_ID/${appEnv}_CLIENT_SECRET not configured — serving stored token (may be stale)`);
    return { accessToken, ...(expiresAt === undefined ? {} : { expiresAt: new Date(expiresAt).toISOString() }) };
  }

  const client = { clientId, clientSecret, refreshToken };
  // A connection made before the expiry was stored has the tokens of its sign-in still.
  const mayStillBeGood = expiresAt === undefined && accessTokenDays !== undefined && now < (ctx.secretRef.standardFields?.updatedDate?.getTime() ?? 0) + accessTokenDays * DAY_MS;
  const refreshed = await (refresh ? refresh(deps, client) : deps.oauthRefreshToken.refresh(vendor as OauthRefreshVendor, client)).catch((err: unknown) => {
    if (isTransientMintError(err)) throwClassifiedMintError(label, connectorInstanceId, err);
    if (mayStillBeGood) return null;
    throw new ReconnectException(`${label} token mint failed for ConnectorInstance ${connectorInstanceId}: ${err instanceof Error ? err.message : String(err)}`, again, err instanceof SignInEndedException ? { cause: err } : undefined);
  });
  if (!refreshed) {
    deps.logger.warn(`${label} refused to renew the sign-in of ConnectorInstance ${connectorInstanceId}; its access token may still be valid and is used`);
    return { accessToken };
  }
  const newEnd = now + refreshed.expiresInSec * 1000;
  const value = JSON.stringify({ ...parsed, accessToken: refreshed.accessToken, refreshToken: refreshed.refreshToken, accessTokenExpiresAt: newEnd });
  try {
    await deps.secretRefService.update(ctx.instance.organizationId, ctx.secretRef.secretRefId, { value }, 'system-oauth-refresh');
  } catch (err) {
    // This run still has a valid token, so it goes on. The stored refresh token is spent.
    deps.logger.error(`${label} token refresh could not be stored for ConnectorInstance ${connectorInstanceId} — the rotated refresh token was lost and this connection may need to be reconnected: ${(err as Error).message}`);
  }
  return { accessToken: refreshed.accessToken, expiresAt: new Date(refreshed.expiresInSec * 1000 > safetyMs ? newEnd - safetyMs : newEnd).toISOString() };
}
