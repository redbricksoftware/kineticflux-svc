import { BadRequestException, Injectable, Logger } from '@nestjs/common';

/** Fixed Gusto hosts, keyed by environment. Closed map — no user string ever reaches a hostname. */
const GUSTO_API_BASE: Readonly<Record<'production' | 'demo', string>> = {
  production: 'https://api.gusto.com',
  demo: 'https://api.gusto-demo.com',
};

export type GustoEnvironment = 'production' | 'demo';

/** Resolve the Gusto API root for an environment (defaults to production). */
export function gustoApiBase(environment: string | undefined): string {
  return environment === 'demo' ? GUSTO_API_BASE.demo : GUSTO_API_BASE.production;
}

/**
 * Result of a Gusto `refresh_token` grant.
 *
 * - `accessToken` — the freshly-minted bearer token handed to the runner.
 * - `refreshToken` — Gusto's refresh token is SINGLE-USE: redeeming one
 *   invalidates it and the response carries its replacement. The caller MUST
 *   persist this value; the input token is dead the moment this call succeeds.
 * - `expiresInSec` — `expires_in` from the response (Gusto's access tokens live
 *   2 hours; 7200 is the fallback when the response omits the field).
 */
export interface GustoRefreshResult {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresInSec: number;
}

interface GustoTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

/**
 * Gusto OAuth2 token service — authorization-code exchange and refresh.
 *
 * Both grants run INSIDE svc so the deployment's `clientSecret` and the
 * per-instance `refreshToken` never leave svc; the runner receives only the
 * short-lived `accessToken` (the Microsoft/Zoom/Jira svc-mints-only invariant).
 *
 * CRITICAL — Gusto rotates the refresh token on EVERY refresh and invalidates
 * the old one immediately, with no reuse grace window (unlike Azure AD). Two
 * consequences the callers must respect:
 *   1. The new `refreshToken` MUST be persisted after a successful grant. Drop
 *      it and the connection is permanently stranded — the next refresh fails
 *      and the user has to reconnect through the OAuth modal.
 *   2. Refreshing is not free of concurrency risk. `materialiseGustoOAuth2`
 *      only refreshes when the stored token is near expiry, which makes a
 *      simultaneous double-refresh rare, but where Azure's grace window would
 *      absorb one Gusto will not. That is why the persist failure is logged at
 *      ERROR there rather than WARN.
 *
 * SECURITY: clientSecret / refreshToken / accessToken are never logged. Token
 * endpoint hosts come from the closed `GUSTO_API_BASE` map, so there is no SSRF
 * surface. Vendor `error_description` text is logged server-side only and never
 * interpolated into a user-facing message (XC-secrets-F2).
 */
@Injectable()
export class GustoTokenService {
  private readonly logger = new Logger(GustoTokenService.name);

  /**
   * Exchange an authorization code for the initial token pair.
   * Gusto takes client credentials in the POST body (not HTTP Basic).
   */
  exchangeCode(opts: { environment: GustoEnvironment; clientId: string; clientSecret: string; code: string; redirectUri: string }): Promise<GustoRefreshResult> {
    const { environment, clientId, clientSecret, code, redirectUri } = opts;
    return this.tokenGrant(
      environment,
      new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        client_secret: clientSecret,
      }),
      { clientSecret, refreshToken: undefined },
    );
  }

  /**
   * Redeem the single-use refresh token for a new pair.
   * `redirect_uri` is required by Gusto on the refresh grant too.
   */
  refresh(opts: { environment: GustoEnvironment; clientId: string; clientSecret: string; refreshToken: string; redirectUri: string }): Promise<GustoRefreshResult> {
    const { environment, clientId, clientSecret, refreshToken, redirectUri } = opts;
    return this.tokenGrant(
      environment,
      new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        redirect_uri: redirectUri,
        client_id: clientId,
        client_secret: clientSecret,
      }),
      { clientSecret, refreshToken },
    );
  }

  /**
   * Shared POST /oauth/token driver for both grants. Kept private so the two
   * public methods above are the only entry points and neither can accidentally
   * omit the error handling / redaction below.
   *
   * `secrets` names the values to scrub out of any vendor text before it
   * reaches a log line, in case a misconfigured or hostile IdP echoes them.
   */
  private async tokenGrant(environment: GustoEnvironment, params: URLSearchParams, secrets: { clientSecret: string; refreshToken: string | undefined }): Promise<GustoRefreshResult> {
    const url = `${gustoApiBase(environment)}/oauth/token`;

    let resp: Response;
    try {
      resp = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: params.toString(),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // "Unable to reach …" is the phrase `isTransientMintError` classifies as
      // transient, which is what turns a momentary IdP blip into a retryable
      // 503 rather than a permanent 400 on the resolve path.
      throw new BadRequestException(`Unable to reach the Gusto token endpoint: ${msg}`);
    }

    let body: unknown;
    try {
      body = await resp.json();
    } catch {
      body = null;
    }

    if (!resp.ok) {
      const rawDesc = body != null && typeof body === 'object' && 'error_description' in (body as Record<string, unknown>) ? String((body as Record<string, unknown>).error_description) : `HTTP ${resp.status}`;
      let errorDesc = rawDesc;
      if (secrets.clientSecret) errorDesc = errorDesc.split(secrets.clientSecret).join('[redacted]');
      if (secrets.refreshToken) errorDesc = errorDesc.split(secrets.refreshToken).join('[redacted]');
      this.logger.warn(`GustoTokenService: token endpoint returned HTTP ${resp.status}: ${errorDesc}`);
      if (resp.status === 400 || resp.status === 401) {
        throw new BadRequestException('Gusto token grant failed — the connection must be re-authorized.');
      }
      throw new BadRequestException(`Gusto token endpoint returned an error (${resp.status}) — verify the connection and try again.`);
    }

    const tokenBody = body as GustoTokenResponse;
    if (typeof tokenBody?.access_token !== 'string' || !tokenBody.access_token) {
      throw new BadRequestException('Gusto token response did not include an access_token');
    }
    // Unlike Azure/Zoom there is NO safe fallback to the input token here: Gusto
    // has already invalidated it, so a response without a replacement means the
    // connection is dead and must be re-authorized. Failing loudly is the only
    // honest outcome — silently returning the consumed token would defer the
    // failure to the next run with a far more confusing message.
    if (typeof tokenBody.refresh_token !== 'string' || !tokenBody.refresh_token) {
      throw new BadRequestException('Gusto token response did not include a refresh_token — the connection must be re-authorized.');
    }

    return {
      accessToken: tokenBody.access_token,
      refreshToken: tokenBody.refresh_token,
      expiresInSec: typeof tokenBody.expires_in === 'number' && tokenBody.expires_in > 0 ? tokenBody.expires_in : 7200,
    };
  }
}
