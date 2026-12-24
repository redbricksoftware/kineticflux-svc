import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { fetchNoRedirect } from '../../shared/network/fetchNoRedirect.js';
import { mintErrorForStatus, TransientMintError } from '../internal/mintErrorClassifier.js';

const JIRA_TOKEN_URL = 'https://auth.atlassian.com/oauth/token';

/**
 * Result of a Jira (Atlassian) `refresh_token` grant.
 *
 * - `accessToken` — the freshly-minted bearer token handed to the runner.
 * - `refreshToken` — Atlassian rotates the refresh token on each refresh;
 *   this is the NEW one when the response carried `refresh_token`, otherwise
 *   the one passed in (Atlassian's reuse grace window keeps the old one valid).
 * - `expiresInSec` — `expires_in` from the response (defaults to 3600 when
 *   the IdP omits it). Callers compute `accessTokenExpiresAt` from this.
 */
export interface JiraRefreshResult {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresInSec: number;
}

interface JiraTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

/**
 * Jira (Atlassian Cloud) OAuth2 token-refresh service.
 *
 * Performs the OAuth2 `refresh_token` grant against Atlassian's fixed token
 * endpoint. Runs INSIDE svc so the long-lived `clientSecret` and `refreshToken`
 * never leave svc — the runner receives only the short-lived `accessToken`
 * (matches the Microsoft/Google BYO svc-mints-only invariant).
 *
 * Atlassian rotates the refresh token on each refresh (rolling, single-use).
 * The caller MUST persist the new refreshToken back to Vault after a successful
 * grant — failing to do so means the next refresh will fail with the stale token.
 *
 * IMPORTANT — credential transport: Atlassian requires credentials in the
 * **request body** as `client_id` / `client_secret` parameters, NOT in an
 * HTTP Basic `Authorization` header. This is the documented Atlassian pattern
 * (see `JiraOauthService.exchangeCode` in `jiraOauth.service.ts` for the
 * initial-code-exchange precedent). Do NOT "normalize" this to HTTP Basic
 * auth like the Intuit/Zoom/Xero siblings use — Atlassian rejects Basic auth
 * on this endpoint.
 *
 * SECURITY: clientSecret / refreshToken / accessToken are never logged. The
 * token endpoint host is fixed (`auth.atlassian.com`), so there is no SSRF
 * surface here.
 */
@Injectable()
export class JiraTokenService {
  private readonly logger = new Logger(JiraTokenService.name);

  async refresh(opts: { clientId: string; clientSecret: string; refreshToken: string }): Promise<JiraRefreshResult> {
    const { clientId, clientSecret, refreshToken } = opts;

    const params = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
    });

    this.logger.debug(`Refreshing Jira token for clientId=${clientId}`);

    let resp: Response;
    try {
      resp = await fetchNoRedirect(JIRA_TOKEN_URL, {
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
      throw new TransientMintError(`Unable to reach the Atlassian token endpoint: ${msg}`);
    }

    let body: unknown;
    try {
      body = await resp.json();
    } catch {
      body = null;
    }

    if (!resp.ok) {
      // SVC-QUAL-006: log vendor error_description server-side only — never
      // interpolate attacker/vendor-influenceable provider text into
      // user-facing errors (XC-secrets-F2, the convention the client_credentials
      // mint family — e.g. coupaToken.service.ts — already follows).
      const rawDesc = body != null && typeof body === 'object' && 'error_description' in (body as Record<string, unknown>) ? String((body as Record<string, unknown>).error_description) : `HTTP ${resp.status}`;
      // Redact submitted secrets in case a misconfigured/hostile IdP echoes them.
      let errorDesc = rawDesc;
      if (clientSecret) errorDesc = errorDesc.split(clientSecret).join('[redacted]');
      if (refreshToken) errorDesc = errorDesc.split(refreshToken).join('[redacted]');
      this.logger.warn(`JiraTokenService: token endpoint returned HTTP ${resp.status}: ${errorDesc}`);
      if (resp.status === 400 || resp.status === 401) {
        throw mintErrorForStatus(resp.status, `Jira token refresh failed — the connection must be re-authorized.`, body);
      }
      throw mintErrorForStatus(resp.status, `Atlassian token endpoint returned an error (${resp.status}) — verify the connection and try again.`, body);
    }

    const tokenBody = body as JiraTokenResponse;
    if (typeof tokenBody?.access_token !== 'string' || !tokenBody.access_token) {
      throw new BadRequestException('Atlassian token response did not include an access_token');
    }

    return {
      accessToken: tokenBody.access_token,
      // Atlassian rotates the refresh token; fall back to the input when the
      // response omits it (the old token stays valid in Atlassian's grace window).
      refreshToken: typeof tokenBody.refresh_token === 'string' && tokenBody.refresh_token ? tokenBody.refresh_token : refreshToken,
      expiresInSec: typeof tokenBody.expires_in === 'number' && tokenBody.expires_in > 0 ? tokenBody.expires_in : 3600,
    };
  }
}
