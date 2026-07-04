import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance, SecretRef } from '@kineticflux/shared-dto';
import type { MaterialiserDeps, MaterialiserEntry } from '../context.js';
import { parseEpochMs } from '../helpers.js';

/**
 * Reuse a previously-refreshed Microsoft access token only when it has at
 * least this much validity left. Chosen comfortably larger than the runner's
 * connector-resolver cache TTL (15 min) so a token reused at resolve-time
 * cannot expire mid-run, while still avoiding a token round-trip + Vault write
 * on every resolve (the Q1 "expiry-aware" decision).
 */
const MICROSOFT_TOKEN_EXPIRY_SAFETY_MS = 10 * 60 * 1000;

/**
 * Microsoft 365 OAuth2 credentials (authType=MICROSOFT_OAUTH2).
 * tenantId and clientId are non-sensitive — live on instance.metadata.
 * `accessToken` is the short-lived bearer token svc refreshes JIT at resolve.
 * clientSecret and refreshToken STAY IN SVC (Vault) — they are never forwarded
 * to the runner. svc performs the `refresh_token` grant in
 * `materialiseMicrosoftOAuth2` (see `MicrosoftTokenService`); the runner used
 * to refresh on a 401 with the forwarded secret, but that secret no longer
 * crosses the boundary (matches the SugarCRM/PayPal svc-mints-only invariant).
 * grantedScopes is optional metadata (space-separated string).
 * dataverseUrl is optional metadata used only by the dynamics365 vendor
 * (per-org Web API base URL + OAuth scope source). m365 and power-bi
 * vendors leave it unset.
 */
export interface ResolvedMicrosoftOAuth2Credentials {
  readonly tenantId: string;
  readonly clientId: string;
  readonly accessToken: string;
  readonly grantedScopes?: string;
  readonly dataverseUrl?: string;
}

async function materialiseMicrosoftOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>, secretRef: SecretRef, vendor: string | undefined, deps: MaterialiserDeps): Promise<ResolvedMicrosoftOAuth2Credentials> {
  // tenantId and clientId are type='text' → instance.metadata.
  // clientSecret, accessToken, refreshToken are type='password' → Vault payload (parsed).
  // grantedScopes is optional type='text' → instance.metadata.
  // Merge defensively; Vault wins on any overlap so a regression that
  // double-stores a secret can't leak the metadata copy.
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

  if (typeof merged.tenantId !== 'string' || !merged.tenantId) {
    throw new BadRequestException(`M365 ConnectorInstance ${connectorInstanceId} is missing tenantId on metadata`);
  }
  if (typeof merged.clientId !== 'string' || !merged.clientId) {
    throw new BadRequestException(`M365 ConnectorInstance ${connectorInstanceId} is missing clientId on metadata`);
  }
  if (typeof merged.clientSecret !== 'string' || !merged.clientSecret) {
    throw new BadRequestException(`M365 vault secret for ConnectorInstance ${connectorInstanceId} is missing clientSecret`);
  }
  if (typeof merged.refreshToken !== 'string' || !merged.refreshToken) {
    throw new BadRequestException(`M365 vault secret for ConnectorInstance ${connectorInstanceId} is missing refreshToken`);
  }

  const tenantId = merged.tenantId;
  const clientId = merged.clientId;
  const clientSecret = merged.clientSecret;
  const refreshToken = merged.refreshToken;
  const grantedScopes = typeof merged.grantedScopes === 'string' && merged.grantedScopes ? merged.grantedScopes : undefined;
  // dataverseUrl flows through for the dynamics365 vendor only (instance
  // metadata field). m365 and power-bi instances leave it unset.
  const dataverseUrl = typeof merged.dataverseUrl === 'string' && merged.dataverseUrl ? merged.dataverseUrl : undefined;

  // Vendor-aware refresh scope — matches the per-vendor runner scopes:
  //   m365 → Graph, dynamics365 → Dataverse, power-bi → Power BI.
  const scope = microsoftRefreshScope(connectorInstanceId, vendor, dataverseUrl);

  // Q1 (expiry-aware): if a previously-refreshed accessToken is stored AND is
  // still comfortably valid, hand it back unchanged — no token round-trip, no
  // Vault write. `accessTokenExpiresAt` is populated by this method's own
  // persistence path below; a freshly-connected instance has none, so the
  // first resolve always refreshes (the original OAuth-callback accessToken
  // is short-lived and usually already expired).
  const storedAccessToken = typeof merged.accessToken === 'string' && merged.accessToken ? merged.accessToken : undefined;
  const storedExpiresAt = parseEpochMs(merged.accessTokenExpiresAt);
  const now = Date.now();
  if (storedAccessToken && storedExpiresAt !== undefined && now < storedExpiresAt - MICROSOFT_TOKEN_EXPIRY_SAFETY_MS) {
    return buildMicrosoftEnvelope(tenantId, clientId, storedAccessToken, grantedScopes, dataverseUrl);
  }

  // Refresh in svc — clientSecret + refreshToken never leave svc. (The runner
  // previously refreshed on a 401 with the forwarded secret; that secret no
  // longer crosses the boundary.)
  const refreshed = await deps.microsoftToken.refresh({ tenantId, clientId, clientSecret, refreshToken, scope });
  const accessTokenExpiresAt = now + refreshed.expiresInSec * 1000;

  // Q2 (persist rotated token): write the refreshed accessToken, the
  // (possibly Azure-rotated) refreshToken, and the computed expiry back to
  // Vault so subsequent resolves reuse the token instead of re-refreshing,
  // and so the rolling refresh-token chain is never broken. Best-effort: a
  // write failure must NOT fail the run — the in-memory token is valid and
  // the next resolve simply refreshes again.
  //
  // Concurrency: two simultaneous runs for one instance may both refresh and
  // write (last-write-wins). Azure AD's refresh-token reuse grace window
  // keeps the losing run's refresh token valid, so a race cannot strand the
  // instance; the expiry-aware gate above makes this rare in steady state.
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
    deps.logger.warn(`Microsoft token refresh persisted-write failed for ConnectorInstance ${connectorInstanceId} (continuing with in-memory token): ${(err as Error).message}`);
  }

  return buildMicrosoftEnvelope(tenantId, clientId, refreshed.accessToken, grantedScopes, dataverseUrl);
}

/** Vendor-specific Azure AD refresh scope. */
function microsoftRefreshScope(connectorInstanceId: string, vendor: string | undefined, dataverseUrl: string | undefined): string {
  if (vendor === 'dynamics365') {
    if (!dataverseUrl) {
      throw new BadRequestException(`dynamics365 ConnectorInstance ${connectorInstanceId} is missing dataverseUrl metadata`);
    }
    // dataverseUrl is customer-supplied and forms the OAuth scope resource;
    // require a well-formed HTTPS URL so a malformed value can't produce a
    // garbage scope (secrev SEV-M). The runner separately SSRF-guards it as
    // the API base URL via assertPublicUrl.
    let parsedDataverse: URL;
    try {
      parsedDataverse = new URL(dataverseUrl);
    } catch {
      throw new BadRequestException(`dynamics365 ConnectorInstance ${connectorInstanceId} has a malformed dataverseUrl`);
    }
    if (parsedDataverse.protocol !== 'https:') {
      throw new BadRequestException(`dynamics365 ConnectorInstance ${connectorInstanceId} dataverseUrl must be an https URL`);
    }
    // Mirror the runner's normaliseDataverseUrl: strip trailing slash +
    // trailing /api/data/vX so we derive the resource scope from one input.
    const base = dataverseUrl
      .trim()
      .replace(/\/+$/, '')
      .replace(/\/api\/data\/v[0-9.]+$/, '');
    return `${base}/.default`;
  }
  if (vendor === 'power-bi') {
    return 'https://analysis.windows.net/powerbi/api/.default';
  }
  return 'https://graph.microsoft.com/.default';
}

/** Build the secret-free resolved envelope handed to the runner. */
function buildMicrosoftEnvelope(tenantId: string, clientId: string, accessToken: string, grantedScopes: string | undefined, dataverseUrl: string | undefined): ResolvedMicrosoftOAuth2Credentials {
  let env: ResolvedMicrosoftOAuth2Credentials = { tenantId, clientId, accessToken };
  if (grantedScopes) env = { ...env, grantedScopes };
  if (dataverseUrl) env = { ...env, dataverseUrl };
  return env;
}

export const microsoftEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.MICROSOFT_OAUTH2,
    materialise: async (ctx) => ({ authType: ConnectorAuthTypeENUM.MICROSOFT_OAUTH2, creds: await materialiseMicrosoftOAuth2(ctx.connectorInstanceId, ctx.instance, ctx.parsed, ctx.secretRef, ctx.vendor, ctx.deps) }),
  },
];
