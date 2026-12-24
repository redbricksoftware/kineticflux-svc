import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance, SecretRef } from '@kineticflux/shared-dto';
import type { MaterialiserEntry, RenewingMaterialiseContext } from '../context.js';
import { parseEpochMs, TOKEN_EXPIRY_SAFETY_MS } from '../helpers.js';

/**
 * Credential shape for a Google ConnectorInstance (authType=GOOGLE_OAUTH2).
 *
 * Single vendor covers Gmail + Drive + future Sheets/Calendar/GCS — the
 * runner picks the right client SDK based on the component, not on a
 * per-product cred type. `grantedScopes` is authoritative for the
 * `requiredScopes ⊆ grantedScopes` runtime check.
 *
 * Two shapes flow through this interface depending on how the instance was
 * created:
 *  - **platform-OAuth** (the "Connect with Google" flow): carries `refreshToken`
 *    only. The runner refreshes it with the deployment-wide
 *    GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET env vars (a platform-wide secret,
 *    never per-tenant) — see `toGoogleSdkCredentials`.
 *  - **BYO** (the JSON-paste path, user's own Google Cloud project): svc
 *    refreshes the token server-side with the user's `clientSecret` (which
 *    stays in Vault and NEVER reaches the runner) and carries only the
 *    short-lived `accessToken` + `clientId`. The runner uses the token
 *    directly; on 401/expiry the run re-resolves and svc mints a fresh one.
 *    `clientSecret` is intentionally ABSENT from this envelope (it was the
 *    4th of the auth-code/BYO secret-to-runner leaks — fixed 2026-06-02).
 */
export interface ResolvedGoogleOAuth2Credentials {
  // Platform-OAuth instances carry this; BYO instances omit it (the runner uses
  // the svc-minted accessToken instead).
  readonly refreshToken?: string;
  // BYO Google Cloud project: clientId is non-secret and forwarded so the
  // envelope is self-describing; clientSecret is NEVER forwarded.
  readonly clientId?: string;
  // BYO: the short-lived token svc minted from the user's refresh token.
  readonly accessToken?: string;
  // Stored in Vault for svc's own expiry-aware reuse; not forwarded to the
  // runner (the runner uses the token until the server rejects it, then the
  // run re-resolves). Persisted as epoch-ms number; `parseEpochMs` also
  // tolerates a string for forward/back-compat.
  readonly accessTokenExpiresAt?: number | string;
  readonly grantedScopes: ReadonlyArray<string>;
}

/**
 * Google Cloud service account credentials (authType=GOOGLE_SERVICE_ACCOUNT).
 * Two-field envelope: projectId is non-secret (lives on instance.metadata);
 * serviceAccountJson is the full key JSON downloaded from GCP Console
 * (contains private_key — lives in Vault via SecretRef).
 * Resolved envelope matches `GcsCreds` in the runner's connector _shared.ts.
 */
export interface ResolvedGoogleServiceAccountCredentials {
  readonly projectId: string;
  readonly serviceAccountJson: string;
  /**
   * GCP region for region-scoped APIs (e.g., Vertex AI's `aiplatform.googleapis.com`).
   * Optional because GCS / BigQuery / Pub/Sub do not require it; vertex-ai
   * components validate presence at use-time and throw if missing.
   */
  readonly location?: string;
}

function materialiseGoogleServiceAccount(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedGoogleServiceAccountCredentials {
  // projectId + location are type=text in the credential schema → instance.metadata.
  // serviceAccountJson is type=file in the credential schema → Vault payload (parsed).
  // Merge defensively; Vault wins on collision so a regression that double-stores
  // the JSON can't leak the metadata copy.
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
  if (typeof merged.projectId !== 'string' || !merged.projectId) {
    throw new BadRequestException(`GCS ConnectorInstance ${connectorInstanceId} is missing projectId on metadata`);
  }
  if (typeof merged.serviceAccountJson !== 'string' || !merged.serviceAccountJson) {
    throw new BadRequestException(`GCS vault secret for ConnectorInstance ${connectorInstanceId} is missing serviceAccountJson`);
  }
  const result: ResolvedGoogleServiceAccountCredentials = {
    projectId: merged.projectId,
    serviceAccountJson: merged.serviceAccountJson,
  };
  return typeof merged.location === 'string' && merged.location ? { ...result, location: merged.location } : result;
}

async function materialiseGoogleOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>, secretRef: SecretRef, deps: RenewingMaterialiseContext['deps']): Promise<ResolvedGoogleOAuth2Credentials> {
  // Schema-driven `splitCredsByClassification` places `refreshToken` and
  // (BYO) `clientSecret` in vault and routes `clientId` (type='text') to
  // metadata. `grantedScopes` + `googleAccountEmail` aren't declared in
  // the runner schema — splitViaSchema funnels those non-schema extras to
  // metadata too. Merge so every field is read from a single view; vault
  // wins on overlap as a defensive measure against any future regression
  // that double-stores a secret in metadata. Mirrors `materialiseSftp`.
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

  const refreshToken = merged.refreshToken;
  if (typeof refreshToken !== 'string' || !refreshToken) {
    throw new BadRequestException(`Google vault secret for ConnectorInstance ${connectorInstanceId} is missing refreshToken`);
  }
  const rawScopes = merged.grantedScopes;
  if (!Array.isArray(rawScopes)) {
    throw new BadRequestException(`Google ConnectorInstance ${connectorInstanceId} metadata is missing or invalid grantedScopes (expected array)`);
  }
  const grantedScopes: string[] = [];
  for (const s of rawScopes) {
    if (typeof s !== 'string' || !s) {
      throw new BadRequestException(`Google ConnectorInstance ${connectorInstanceId} has a non-string entry in metadata.grantedScopes`);
    }
    grantedScopes.push(s);
  }

  const clientId = typeof merged.clientId === 'string' && merged.clientId ? merged.clientId : undefined;
  const clientSecret = typeof merged.clientSecret === 'string' && merged.clientSecret ? merged.clientSecret : undefined;

  // Platform-OAuth instance: no per-instance clientSecret is stored (Vault
  // holds only the refreshToken). The runner refreshes with the deployment-
  // wide GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET env vars — a platform-wide
  // secret, never per-tenant — so we forward the refreshToken unchanged.
  // Behaviour is identical to before this fix.
  if (!clientSecret) {
    return { refreshToken, grantedScopes };
  }

  // BYO instance: refresh server-side so the user's clientSecret never leaves
  // svc, and forward only the short-lived accessToken (+ non-secret clientId).
  // The runner previously refreshed BYO tokens itself with the forwarded
  // secret; that secret no longer crosses the boundary. (4th auth-code/BYO
  // secret-to-runner leak — fixed 2026-06-02.)

  // clientId is required to refresh — Google binds the refresh token to the
  // issuing client_id and rejects a refresh whose client_id doesn't match.
  // The normal create path always stores it; a missing one means corrupt
  // state, so fail fast with a clear message rather than sending an empty
  // client_id to Google (opaque invalid_client).
  if (!clientId) {
    throw new BadRequestException(`BYO Google ConnectorInstance ${connectorInstanceId} is missing clientId (required to refresh the user's token)`);
  }

  // Expiry-aware: reuse a previously-minted accessToken while it is still
  // comfortably valid — no token round-trip, no Vault write. A freshly-
  // connected instance has none, so its first resolve always refreshes.
  const storedAccessToken = typeof merged.accessToken === 'string' && merged.accessToken ? merged.accessToken : undefined;
  const storedExpiresAt = parseEpochMs(merged.accessTokenExpiresAt);
  const now = Date.now();
  if (storedAccessToken && merged.accessTokenFor === clientId && storedExpiresAt !== undefined && now < storedExpiresAt - TOKEN_EXPIRY_SAFETY_MS) {
    return { clientId, accessToken: storedAccessToken, grantedScopes };
  }

  const refreshed = await deps.googleToken.refresh({ clientId, clientSecret, refreshToken });
  const accessTokenExpiresAt = now + refreshed.expiresInSec * 1000;

  // Persist the minted accessToken + expiry back to Vault so subsequent
  // resolves reuse it (Google does NOT rotate the refresh token on refresh,
  // so refreshToken/clientSecret are preserved untouched via `...parsed`).
  // Best-effort: a write failure must NOT fail the run — the in-memory token
  // is valid and the next resolve simply refreshes again. Concurrent runs may
  // both refresh + write (last-write-wins); Google refresh tokens are stable
  // so a race can't strand the instance.
  const updatedSecret: Record<string, unknown> = {
    ...parsed,
    accessToken: refreshed.accessToken,
    accessTokenFor: clientId,
    accessTokenExpiresAt,
  };
  try {
    // Phase-aware write-back (W0.12).
    await deps.secretRefService.update(instance.organizationId, secretRef.secretRefId, { value: JSON.stringify(updatedSecret) }, 'system-oauth-refresh');
  } catch (err) {
    deps.logger.warn(`Google BYO token refresh persisted-write failed for ConnectorInstance ${connectorInstanceId} (continuing with in-memory token): ${(err as Error).message}`);
  }

  return { clientId, accessToken: refreshed.accessToken, grantedScopes };
}

export const googleEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.GOOGLE_OAUTH2,
    // Only with the user's own OAuth app; the runner renews the tokens of the platform's.
    renewsStoredToken: ({ clientSecret }) => Boolean(clientSecret),
    // "has not been used for six months", https://developers.google.com/identity/protocols/oauth2. Those of an app in test mode end after 7 days whatever is done.
    refreshTokenDays: 180,
    // With the platform's app the runner renews and stores nothing, so nobody knows when it last did. Google's refresh token stays the same.
    useSignIn: async ({ refreshToken, clientSecret }, deps) => {
      const { GOOGLE_CLIENT_ID: clientId, GOOGLE_CLIENT_SECRET: appSecret } = process.env;
      if (clientSecret || typeof refreshToken !== 'string' || !refreshToken || !clientId || !appSecret) return false;
      await deps.googleToken.refresh({ clientId, clientSecret: appSecret, refreshToken });
      return true;
    },
    // The client ID can change without the secret (svc-1009-03).
    storedTokenFits: ({ instance, parsed }) => parsed.accessTokenFor === (parsed.clientId ?? instance.metadata?.clientId),
    materialise: async (ctx: RenewingMaterialiseContext) => ({ authType: ConnectorAuthTypeENUM.GOOGLE_OAUTH2 as const, creds: await materialiseGoogleOAuth2(ctx.connectorInstanceId, ctx.instance, ctx.parsed, ctx.secretRef, ctx.deps) }),
  },
  {
    authType: ConnectorAuthTypeENUM.GOOGLE_SERVICE_ACCOUNT,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.GOOGLE_SERVICE_ACCOUNT, creds: materialiseGoogleServiceAccount(ctx.connectorInstanceId, ctx.instance, ctx.parsed) }),
  },
];
