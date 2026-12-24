import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { fetchNoRedirect } from '../../shared/network/fetchNoRedirect.js';
import { mintErrorForStatus, TransientMintError } from '../internal/mintErrorClassifier.js';

const QUICKBOOKS_TOKEN_URL = 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer';

/**
 * Result of a QuickBooks Online (Intuit) `refresh_token` grant.
 *
 * - `accessToken` — the freshly-minted bearer token handed to the runner.
 * - `refreshToken` — Intuit rotates the refresh token on each refresh (rolling
 *   ~100-day window); this is the NEW one when the response carried
 *   `refresh_token`, otherwise the one passed in.
 * - `expiresInSec` — `expires_in` from the response (defaults to 3600 when
 *   the IdP omits it). Callers compute `accessTokenExpiresAt` from this.
 */
export interface QuickbooksRefreshResult {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresInSec: number;
}

interface QuickbooksTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  x_refresh_token_expires_in?: number;
  error?: string;
  error_description?: string;
}

/**
 * QuickBooks Online (Intuit) OAuth2 token-refresh service.
 *
 * Performs the OAuth2 `refresh_token` grant against Intuit's fixed token
 * endpoint using HTTP Basic auth (base64(clientId:clientSecret)). Runs INSIDE
 * svc so the long-lived `clientSecret` and `refreshToken` never leave svc —
 * the runner receives only the short-lived `accessToken` (matches the
 * Microsoft/Jira svc-mints-only invariant).
 *
 * Intuit rotates the refresh token on each refresh (rolling ~100-day window,
 * single-use). The caller MUST persist the new refreshToken back to Vault after
 * a successful grant — failing to do so means the next refresh will fail.
 *
 * SECURITY: clientSecret / refreshToken / accessToken are never logged. The
 * token endpoint host is fixed (`oauth.platform.intuit.com`), so there is no
 * SSRF surface here.
 */
@Injectable()
export class QuickbooksTokenService {
  private readonly logger = new Logger(QuickbooksTokenService.name);

  async refresh(opts: { clientId: string; clientSecret: string; refreshToken: string }): Promise<QuickbooksRefreshResult> {
    const { clientId, clientSecret, refreshToken } = opts;

    // Intuit requires HTTP Basic auth — credentials in Authorization header,
    // NOT in the request body.
    const basicCredential = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');

    const params = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    });

    this.logger.debug(`Refreshing QuickBooks token for clientId=${clientId}`);

    let resp: Response;
    try {
      resp = await fetchNoRedirect(QUICKBOOKS_TOKEN_URL, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${basicCredential}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: params.toString(),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new TransientMintError(`Unable to reach the Intuit token endpoint: ${msg}`);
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
      // user-facing errors (XC-secrets-F2, mirrors coupaToken.service.ts).
      const rawDesc = body != null && typeof body === 'object' && 'error_description' in (body as Record<string, unknown>) ? String((body as Record<string, unknown>).error_description) : `HTTP ${resp.status}`;
      // Redact submitted secrets in case a misconfigured/hostile IdP echoes them.
      let errorDesc = rawDesc;
      if (clientSecret) errorDesc = errorDesc.split(clientSecret).join('[redacted]');
      if (refreshToken) errorDesc = errorDesc.split(refreshToken).join('[redacted]');
      this.logger.warn(`QuickbooksTokenService: token endpoint returned HTTP ${resp.status}: ${errorDesc}`);
      if (resp.status === 400 || resp.status === 401) {
        throw mintErrorForStatus(resp.status, `QuickBooks token refresh failed — the connection must be re-authorized.`, body);
      }
      throw mintErrorForStatus(resp.status, `Intuit token endpoint returned an error (${resp.status}) — verify the connection and try again.`, body);
    }

    const tokenBody = body as QuickbooksTokenResponse;
    if (typeof tokenBody?.access_token !== 'string' || !tokenBody.access_token) {
      throw new BadRequestException('Intuit token response did not include an access_token');
    }

    return {
      accessToken: tokenBody.access_token,
      // Intuit rotates the refresh token; fall back to the input when the
      // response omits it (the old token stays valid in Intuit's grace window).
      refreshToken: typeof tokenBody.refresh_token === 'string' && tokenBody.refresh_token ? tokenBody.refresh_token : refreshToken,
      expiresInSec: typeof tokenBody.expires_in === 'number' && tokenBody.expires_in > 0 ? tokenBody.expires_in : 3600,
    };
  }
}
