import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { fetchNoRedirect } from '../../shared/network/fetchNoRedirect.js';
import { mintErrorForStatus, TransientMintError } from '../internal/mintErrorClassifier.js';

const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';

/**
 * Result of a Google `refresh_token` grant.
 *
 * - `accessToken` — the freshly-minted bearer token handed to the runner.
 * - `expiresInSec` — `expires_in` from the response (defaults to 3600 when the
 *   IdP omits it). Callers compute `accessTokenExpiresAt` from this.
 *
 * Google does NOT rotate the refresh token on a refresh response (it only
 * returns a `refresh_token` on the initial authorization-code exchange), so —
 * unlike Microsoft — there is no rotated token to surface here.
 */
export interface GoogleRefreshResult {
  readonly accessToken: string;
  readonly expiresInSec: number;
}

interface GoogleTokenResponse {
  access_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

/**
 * Google (BYO) OAuth2 token-refresh service.
 *
 * Performs the OAuth2 `refresh_token` grant against Google's fixed token
 * endpoint for **bring-your-own** Google Cloud project ConnectorInstances (the
 * JSON-paste path, where the user supplied their own clientId + clientSecret +
 * refreshToken). This runs INSIDE svc so the per-tenant `clientSecret` never
 * leaves svc — the runner receives only the short-lived `accessToken`. (The
 * runner previously refreshed BYO tokens itself with the forwarded secret; that
 * secret no longer crosses the boundary.)
 *
 * NOT used for platform-OAuth Google instances: those carry no per-instance
 * secret (Vault stores only the refreshToken), and the runner refreshes them
 * with the deployment-wide GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET env vars — a
 * platform-wide secret that is acceptable to hold runner-side.
 *
 * SECURITY: clientSecret / refreshToken / accessToken are never logged. The
 * token endpoint host is fixed (`oauth2.googleapis.com`), so there is no SSRF
 * surface here.
 */
@Injectable()
export class GoogleTokenService {
  private readonly logger = new Logger(GoogleTokenService.name);

  async refresh(opts: { clientId: string; clientSecret: string; refreshToken: string }): Promise<GoogleRefreshResult> {
    const { clientId, clientSecret, refreshToken } = opts;

    const params = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
    });

    this.logger.debug(`Refreshing BYO Google token for clientId=${clientId}`);

    let resp: Response;
    try {
      resp = await fetchNoRedirect(GOOGLE_TOKEN_URL, {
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
      throw new TransientMintError(`Unable to reach the Google token endpoint: ${msg}`);
    }

    let body: unknown;
    try {
      body = await resp.json();
    } catch {
      body = null;
    }

    if (!resp.ok) {
      // Google error body: { error: 'invalid_grant', error_description: '...' }.
      // SVC-QUAL-006: log error_description server-side only — never
      // interpolate attacker/vendor-influenceable provider text into
      // user-facing errors (XC-secrets-F2, mirrors coupaToken.service.ts).
      const rawDesc = body != null && typeof body === 'object' && 'error_description' in (body as Record<string, unknown>) ? String((body as Record<string, unknown>).error_description) : `HTTP ${resp.status}`;
      // Redact the submitted secrets in case a misconfigured/hostile IdP echoes
      // them back in error_description (secrev SEV-L).
      let errorDesc = rawDesc;
      if (clientSecret) errorDesc = errorDesc.split(clientSecret).join('[redacted]');
      if (refreshToken) errorDesc = errorDesc.split(refreshToken).join('[redacted]');
      this.logger.warn(`GoogleTokenService: token endpoint returned HTTP ${resp.status}: ${errorDesc}`);
      if (resp.status === 400 || resp.status === 401) {
        throw mintErrorForStatus(resp.status, `Google token refresh failed — the connection must be re-authorized.`, body);
      }
      throw mintErrorForStatus(resp.status, `Google token endpoint returned an error (${resp.status}) — verify the connection and try again.`, body);
    }

    const tokenBody = body as GoogleTokenResponse;
    if (typeof tokenBody?.access_token !== 'string' || !tokenBody.access_token) {
      throw new BadRequestException('Google token response did not include an access_token');
    }

    return {
      accessToken: tokenBody.access_token,
      expiresInSec: typeof tokenBody.expires_in === 'number' && tokenBody.expires_in > 0 ? tokenBody.expires_in : 3600,
    };
  }
}
