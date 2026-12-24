import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { fetchNoRedirect } from '../../shared/network/fetchNoRedirect.js';
import { mintErrorForStatus, TransientMintError } from '../internal/mintErrorClassifier.js';

const XERO_TOKEN_URL = 'https://identity.xero.com/connect/token';

/**
 * Result of a Xero `refresh_token` grant.
 *
 * - `accessToken` — the freshly-minted bearer token handed to the runner.
 * - `refreshToken` — Xero rotates the refresh token on each refresh (60-day
 *   rolling, single-use); this is the NEW one from the response, otherwise
 *   the one passed in.
 * - `expiresInSec` — `expires_in` from the response (defaults to 1800 when
 *   the IdP omits it; Xero access tokens are 30-minute lived).
 */
export interface XeroRefreshResult {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresInSec: number;
}

interface XeroTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  token_type?: string;
  error?: string;
  error_description?: string;
}

/**
 * Xero OAuth2 token-refresh service.
 *
 * Performs the OAuth2 `refresh_token` grant against Xero's fixed token
 * endpoint using HTTP Basic auth (base64(clientId:clientSecret)). Runs INSIDE
 * svc so the long-lived `clientSecret` and `refreshToken` never leave svc —
 * the runner receives only the short-lived `accessToken` (matches the
 * Microsoft/Jira/QuickBooks/Zoom svc-mints-only invariant).
 *
 * Xero rotates the refresh token on each refresh (60-day rolling, single-use).
 * The caller MUST persist the new refreshToken back to Vault after a successful
 * grant — failing to do so means the next refresh will fail.
 *
 * SECURITY: clientSecret / refreshToken / accessToken are never logged. The
 * token endpoint host is fixed (`identity.xero.com`), so there is no SSRF
 * surface here.
 */
@Injectable()
export class XeroTokenService {
  private readonly logger = new Logger(XeroTokenService.name);

  async refresh(opts: { clientId: string; clientSecret: string; refreshToken: string }): Promise<XeroRefreshResult> {
    const { clientId, clientSecret, refreshToken } = opts;

    // Xero requires HTTP Basic auth — credentials in Authorization header,
    // NOT in the request body (same as Intuit and Zoom).
    const basicCredential = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');

    const params = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    });

    this.logger.debug(`Refreshing Xero token for clientId=${clientId}`);

    let resp: Response;
    try {
      resp = await fetchNoRedirect(XERO_TOKEN_URL, {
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
      throw new TransientMintError(`Unable to reach the Xero token endpoint: ${msg}`);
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
      this.logger.warn(`XeroTokenService: token endpoint returned HTTP ${resp.status}: ${errorDesc}`);
      if (resp.status === 400 || resp.status === 401) {
        throw mintErrorForStatus(resp.status, `Xero token refresh failed — the connection must be re-authorized.`, body);
      }
      throw mintErrorForStatus(resp.status, `Xero token endpoint returned an error (${resp.status}) — verify the connection and try again.`, body);
    }

    const tokenBody = body as XeroTokenResponse;
    if (typeof tokenBody?.access_token !== 'string' || !tokenBody.access_token) {
      throw new BadRequestException('Xero token response did not include an access_token');
    }

    return {
      accessToken: tokenBody.access_token,
      // Xero rotates the refresh token; fall back to the input when the
      // response omits it (the old token stays valid in Xero's grace window).
      refreshToken: typeof tokenBody.refresh_token === 'string' && tokenBody.refresh_token ? tokenBody.refresh_token : refreshToken,
      // Xero access tokens are 30-minute lived (1800s); default to that if omitted.
      expiresInSec: typeof tokenBody.expires_in === 'number' && tokenBody.expires_in > 0 ? tokenBody.expires_in : 1800,
    };
  }
}
