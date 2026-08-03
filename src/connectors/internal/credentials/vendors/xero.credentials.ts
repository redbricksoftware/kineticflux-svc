import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance, SecretRef } from '@kineticflux/shared-dto';
import type { MaterialiserDeps, MaterialiserEntry } from '../context.js';

/**
 * Xero OAuth2 credentials (authType=XERO_OAUTH2). Two-field envelope:
 * tenantId is non-secret (UUID, lives on instance.metadata from the /connections
 * endpoint post-token-exchange); accessToken is the short-lived (~30 min) OAuth2
 * bearer token svc refreshes JIT at resolve time.
 *
 * `refreshToken` STAYS IN SVC (Vault) — it is never forwarded to the runner or to
 * on-prem agents. It is a 60-day rolling credential that svc alone consumes (and
 * rotates) in `materialiseXeroOAuth2`; the runner reads only `accessToken`, so
 * forwarding it only widened the blast radius of a runner memory disclosure
 * (SVC-SEC-190 / RUN-SEC-043). Same withhold bar as AdRoll / Microsoft / Zoho.
 * Mirrors XeroOAuth2CredentialsDTO in shared-dto.
 */
export interface ResolvedXeroOAuth2Credentials {
  readonly tenantId: string;
  readonly accessToken: string;
}

/**
 * Xero OAuth2 (XERO_OAUTH2) materialiser.
 *
 * Refreshes the access token svc-side using the deployment-wide Xero OAuth
 * client credentials (env: XERO_OAUTH_CLIENT_ID / XERO_OAUTH_CLIENT_SECRET).
 * Xero rotates the refresh token on each refresh (60-day rolling, single-use)
 * — the new refreshToken is written back to Vault so the rolling chain is
 * never broken. Same best-effort write + concurrency semantics as
 * materialiseMicrosoftOAuth2.
 */
async function materialiseXeroOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>, secretRef: SecretRef, deps: MaterialiserDeps): Promise<ResolvedXeroOAuth2Credentials> {
  // tenantId is non-secret → lives on instance.metadata (written by the OAuth callback
  // after calling GET /connections). accessToken and refreshToken (type=password)
  // live in Vault. Merge defensively; Vault wins on any collision.
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
  if (typeof merged.tenantId !== 'string' || !merged.tenantId) {
    throw new BadRequestException(`Xero OAuth2 ConnectorInstance ${connectorInstanceId} is missing tenantId on metadata`);
  }
  if (typeof merged.accessToken !== 'string' || !merged.accessToken) {
    throw new BadRequestException(`Xero OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing accessToken`);
  }
  // Validate the refresh token is present (confirms a complete OAuth handshake was
  // persisted, and it is the input to the refresh below) but do NOT forward it to
  // the runner — see the withhold note on ResolvedXeroOAuth2Credentials.
  if (typeof merged.refreshToken !== 'string' || !merged.refreshToken) {
    throw new BadRequestException(`Xero OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing refreshToken`);
  }

  const clientId = process.env['XERO_OAUTH_CLIENT_ID'];
  const clientSecret = process.env['XERO_OAUTH_CLIENT_SECRET'];

  if (!clientId || !clientSecret) {
    deps.logger.warn(`Xero token refresh skipped for ConnectorInstance ${connectorInstanceId}: XERO_OAUTH_CLIENT_ID/XERO_OAUTH_CLIENT_SECRET not configured — serving stored token (may be stale)`);
    return { tenantId: merged.tenantId, accessToken: merged.accessToken };
  }

  const refreshed = await deps.xeroToken.refresh({ clientId, clientSecret, refreshToken: merged.refreshToken });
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
    deps.logger.warn(`Xero token refresh persisted-write failed for ConnectorInstance ${connectorInstanceId} (continuing with in-memory token): ${(err as Error).message}`);
  }

  // The rotated refreshToken is persisted to Vault above; only the short-lived
  // accessToken crosses the runner boundary.
  return { tenantId: merged.tenantId, accessToken: refreshed.accessToken };
}

export const xeroEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.XERO_OAUTH2,
    materialise: async (ctx) => ({ authType: ConnectorAuthTypeENUM.XERO_OAUTH2, creds: await materialiseXeroOAuth2(ctx.connectorInstanceId, ctx.instance, ctx.parsed, ctx.secretRef, ctx.deps) }),
  },
];
