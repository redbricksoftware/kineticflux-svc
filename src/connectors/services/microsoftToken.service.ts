import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { fetchNoRedirect } from '../../shared/network/fetchNoRedirect.js';
import { pathSegment } from '../../shared/http/pathSegment.js';
import { mintErrorForStatus, TransientMintError } from '../internal/mintErrorClassifier.js';

const TOKEN_ENDPOINT_BASE = 'https://login.microsoftonline.com';

/**
 * Result of a Microsoft `refresh_token` grant.
 *
 * - `accessToken` — the freshly-minted bearer token handed to the runner.
 * - `refreshToken` — Azure AD rotates the refresh token on (most) refreshes;
 *   this is the NEW one when the response carried `refresh_token`, otherwise
 *   the one passed in (Azure's reuse grace window keeps the old one valid).
 * - `expiresInSec` — `expires_in` from the response (defaults to 3600 when the
 *   IdP omits it). Callers compute `accessTokenExpiresAt` from this.
 */
export interface MicrosoftRefreshResult {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresInSec: number;
}

interface MicrosoftTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

/**
 * Microsoft 365 / Dynamics 365 / Power BI token-refresh service.
 *
 * Performs the OAuth2 `refresh_token` grant against the per-tenant Azure AD
 * v2 token endpoint. This runs INSIDE svc so the long-lived `clientSecret` and
 * `refreshToken` never leave svc — the runner receives only the short-lived
 * `accessToken` (matches the SugarCRM/PayPal/etc. "svc mints, runner holds a
 * short-lived token" invariant). Previously the runner refreshed on a 401 with
 * the forwarded secret; that secret no longer crosses the boundary.
 *
 * `scope` is vendor-specific and supplied by the caller:
 *   - m365        → `https://graph.microsoft.com/.default`
 *   - dynamics365 → `<dataverseUrl>/.default`
 *   - power-bi    → `https://analysis.windows.net/powerbi/api/.default`
 *
 * SECURITY: clientSecret / refreshToken / accessToken are never logged. The
 * token endpoint host is fixed (`login.microsoftonline.com`), so there is no
 * SSRF surface here — only the per-tenant path segment varies.
 */
@Injectable()
export class MicrosoftTokenService {
  private readonly logger = new Logger(MicrosoftTokenService.name);

  async refresh(opts: { tenantId: string; clientId: string; clientSecret: string; refreshToken: string; scope: string }): Promise<MicrosoftRefreshResult> {
    const { tenantId, clientId, clientSecret, refreshToken, scope } = opts;

    const params = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      scope,
    });

    const url = `${TOKEN_ENDPOINT_BASE}/${pathSegment('Microsoft tenant id', tenantId)}/oauth2/v2.0/token`;

    this.logger.debug(`Refreshing Microsoft token for tenantId=${tenantId} scope=${scope}`);

    let resp: Response;
    try {
      resp = await fetchNoRedirect(url, {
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
      throw new TransientMintError(`Unable to reach the Microsoft token endpoint: ${msg}`);
    }

    let body: unknown;
    try {
      body = await resp.json();
    } catch {
      body = null;
    }

    if (!resp.ok) {
      // Azure error body: { error: 'invalid_grant', error_description: '...' }.
      // SVC-QUAL-006: log error_description server-side only — never
      // interpolate attacker/vendor-influenceable provider text into
      // user-facing errors (XC-secrets-F2, mirrors coupaToken.service.ts).
      // Previously this was surfaced to the caller "so a user sees
      // 'reconnect required' rather than a bare status" — the generic
      // per-status message below already conveys that without the risk.
      const rawDesc = body != null && typeof body === 'object' && 'error_description' in (body as Record<string, unknown>) ? String((body as Record<string, unknown>).error_description) : `HTTP ${resp.status}`;
      // Redact the submitted secrets in case a misconfigured/hostile IdP echoes
      // them back in error_description (secrev SEV-L).
      let errorDesc = rawDesc;
      if (clientSecret) errorDesc = errorDesc.split(clientSecret).join('[redacted]');
      if (refreshToken) errorDesc = errorDesc.split(refreshToken).join('[redacted]');
      this.logger.warn(`MicrosoftTokenService: token endpoint returned HTTP ${resp.status}: ${errorDesc}`);
      if (resp.status === 400 || resp.status === 401) {
        throw mintErrorForStatus(resp.status, `Microsoft token refresh failed — the connection must be re-authorized.`, body);
      }
      throw mintErrorForStatus(resp.status, `Microsoft token endpoint returned an error (${resp.status}) — verify the connection and try again.`, body);
    }

    const tokenBody = body as MicrosoftTokenResponse;
    if (typeof tokenBody?.access_token !== 'string' || !tokenBody.access_token) {
      throw new BadRequestException('Microsoft token response did not include an access_token');
    }

    return {
      accessToken: tokenBody.access_token,
      // Azure rotates the refresh token; fall back to the input when the
      // response omits it (the old token stays valid in Azure's grace window).
      refreshToken: typeof tokenBody.refresh_token === 'string' && tokenBody.refresh_token ? tokenBody.refresh_token : refreshToken,
      expiresInSec: typeof tokenBody.expires_in === 'number' && tokenBody.expires_in > 0 ? tokenBody.expires_in : 3600,
    };
  }
}
