import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance, SecretRef } from '@kineticflux/shared-dto';
import type { MaterialiserDeps, MaterialiserEntry } from '../context.js';

/**
 * QuickBooks Online OAuth2 credentials (authType=QUICKBOOKS_OAUTH2). Three-field envelope:
 * realmId is non-secret (Intuit company ID, 6–20 digits, lives on instance.metadata
 * from the OAuth callback query param); accessToken and refreshToken are the OAuth2
 * handshake tokens (live in Vault via SecretRef). Access tokens expire in ~1 hour;
 * refresh tokens are ~100-day rolling (each use issues a new refresh token).
 * Mirrors QuickbooksOAuth2CredentialsDTO in shared-dto.
 */
export interface ResolvedQuickbooksOAuth2Credentials {
  readonly realmId: string;
  readonly accessToken: string;
  readonly refreshToken: string;
}

/**
 * QuickBooks Online OAuth2 (QUICKBOOKS_OAUTH2) materialiser.
 *
 * Refreshes the access token svc-side using the deployment-wide QuickBooks
 * OAuth client credentials (env: QUICKBOOKS_OAUTH_CLIENT_ID /
 * QUICKBOOKS_OAUTH_CLIENT_SECRET). Intuit rotates the refresh token on each
 * refresh (~100-day rolling, single-use) — the new refreshToken is written
 * back to Vault. Same best-effort write + concurrency semantics as
 * materialiseMicrosoftOAuth2.
 */
async function materialiseQuickbooksOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>, secretRef: SecretRef, deps: MaterialiserDeps): Promise<ResolvedQuickbooksOAuth2Credentials> {
  // realmId is non-secret → lives on instance.metadata (written by the OAuth callback
  // from the Intuit query param). accessToken and refreshToken (type=password) live
  // in Vault. Merge defensively; Vault wins on any collision so a regression that
  // double-stores a token can never leak the metadata copy.
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
  if (typeof merged.realmId !== 'string' || !merged.realmId) {
    throw new BadRequestException(`QuickBooks Online OAuth2 ConnectorInstance ${connectorInstanceId} is missing realmId on metadata`);
  }
  if (typeof merged.accessToken !== 'string' || !merged.accessToken) {
    throw new BadRequestException(`QuickBooks Online OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing accessToken`);
  }
  if (typeof merged.refreshToken !== 'string' || !merged.refreshToken) {
    throw new BadRequestException(`QuickBooks Online OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing refreshToken`);
  }

  const clientId = process.env['QUICKBOOKS_OAUTH_CLIENT_ID'];
  const clientSecret = process.env['QUICKBOOKS_OAUTH_CLIENT_SECRET'];

  if (!clientId || !clientSecret) {
    deps.logger.warn(`QuickBooks token refresh skipped for ConnectorInstance ${connectorInstanceId}: QUICKBOOKS_OAUTH_CLIENT_ID/QUICKBOOKS_OAUTH_CLIENT_SECRET not configured — serving stored token (may be stale)`);
    return { realmId: merged.realmId, accessToken: merged.accessToken, refreshToken: merged.refreshToken };
  }

  const refreshed = await deps.quickbooksToken.refresh({ clientId, clientSecret, refreshToken: merged.refreshToken });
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
    deps.logger.warn(`QuickBooks token refresh persisted-write failed for ConnectorInstance ${connectorInstanceId} (continuing with in-memory token): ${(err as Error).message}`);
  }

  return { realmId: merged.realmId, accessToken: refreshed.accessToken, refreshToken: refreshed.refreshToken };
}

export const quickbooksEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.QUICKBOOKS_OAUTH2,
    materialise: async (ctx) => ({ authType: ConnectorAuthTypeENUM.QUICKBOOKS_OAUTH2, creds: await materialiseQuickbooksOAuth2(ctx.connectorInstanceId, ctx.instance, ctx.parsed, ctx.secretRef, ctx.deps) }),
  },
];
