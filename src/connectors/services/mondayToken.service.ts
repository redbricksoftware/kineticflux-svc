import { BadRequestException, Injectable, Logger } from '@nestjs/common';

/**
 * monday's auth host. A FIXED constant, not interpolated from any input —
 * monday has no per-tenant auth subdomain (contrast Zendesk), so there is no
 * SSRF surface on this path.
 */
export const MONDAY_AUTH_BASE = 'https://auth.monday.com';

/** Authorization endpoint the browser is redirected to. */
export const MONDAY_AUTHORIZE_URL = `${MONDAY_AUTH_BASE}/oauth2/authorize`;

/** Token endpoint for the authorization-code grant. */
export const MONDAY_TOKEN_URL = `${MONDAY_AUTH_BASE}/oauth2/token`;

/**
 * Result of a monday `authorization_code` grant.
 *
 * Deliberately has NO `refreshToken` and NO `expiresInSec` field: monday's
 * OAuth docs state "Tokens do not expire and are valid until the user
 * uninstalls your app. Our OAuth flow does not support refresh tokens."
 * (https://developer.monday.com/apps/docs/oauth). Adding either field later
 * would be a vendor-behaviour change, not a refactor — see the class doc.
 */
export interface MondayTokenResult {
  readonly accessToken: string;
  /** Space-separated scopes monday actually granted, when it reports them. */
  readonly scope: string | null;
}

interface MondayTokenResponse {
  access_token?: string;
  token_type?: string;
  scope?: string;
  error?: string;
  error_description?: string;
  error_message?: string;
}

/**
 * monday.com OAuth2 token service — authorization-code exchange only.
 *
 * NO REFRESH METHOD, BY VENDOR DESIGN. Every other OAuth token service in this
 * directory pairs `exchangeCode` with `refresh` because its vendor issues
 * expiring access tokens. monday does not: the OAuth flow returns a permanent
 * access token and no refresh token at all. Consequences:
 *
 *   - `materialiseMondayOAuth2` has no refresh branch and performs no Vault
 *     write-back on the resolve path (contrast gusto/square), so none of the
 *     concurrent-rotation hazards in those materialisers apply here.
 *   - `MondayTokenService` is NOT a member of `MaterialiserDeps` — nothing on
 *     the resolve path needs it. It is used only by the OAuth callback.
 *   - If monday ever starts expiring tokens, this is the file that grows a
 *     `refresh()` and the materialiser grows a gate; the shape of that change
 *     is gusto's.
 *
 * The exchange runs INSIDE svc so the deployment's `clientSecret` never leaves
 * svc; the runner receives only the `accessToken` (the same svc-mints-only
 * invariant Microsoft/Zoom/Jira/Gusto hold).
 *
 * SECURITY: `clientSecret` and `accessToken` are never logged. The token host
 * is the fixed {@link MONDAY_AUTH_BASE} constant, so there is no SSRF surface.
 * Vendor `error_description` text is logged server-side only and never
 * interpolated into a user-facing message (XC-secrets-F2), and is scrubbed of
 * the client secret first in case a misconfigured IdP echoes it back.
 */
@Injectable()
export class MondayTokenService {
  private readonly logger = new Logger(MondayTokenService.name);

  /**
   * Exchange an authorization code for monday's permanent access token.
   * monday takes client credentials in the POST body (not HTTP Basic).
   */
  async exchangeCode(opts: { clientId: string; clientSecret: string; code: string; redirectUri: string }): Promise<MondayTokenResult> {
    const { clientId, clientSecret, code, redirectUri } = opts;
    const params = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: clientId,
      client_secret: clientSecret,
    });

    let resp: Response;
    try {
      resp = await fetch(MONDAY_TOKEN_URL, {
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
      // transient, turning a momentary IdP blip into a retryable 503 rather
      // than a permanent 400.
      throw new BadRequestException(`Unable to reach the monday.com token endpoint: ${msg}`);
    }

    let body: unknown;
    try {
      body = await resp.json();
    } catch {
      body = null;
    }

    if (!resp.ok) {
      this.logger.warn(`MondayTokenService: token endpoint returned HTTP ${resp.status}: ${this.describeError(body, clientSecret, resp.status)}`);
      if (resp.status === 400 || resp.status === 401) {
        throw new BadRequestException('monday.com token grant failed — the connection must be re-authorized.');
      }
      throw new BadRequestException(`monday.com token endpoint returned an error (${resp.status}) — verify the connection and try again.`);
    }

    const tokenBody = body as MondayTokenResponse | null;
    if (typeof tokenBody?.access_token !== 'string' || !tokenBody.access_token) {
      // monday answers some failures with HTTP 200 + an `error` field rather
      // than a 4xx, so a missing access_token is a real failure mode here, not
      // just defensive coding.
      this.logger.warn(`MondayTokenService: token response carried no access_token: ${this.describeError(body, clientSecret, resp.status)}`);
      throw new BadRequestException('monday.com token response did not include an access_token — the connection must be re-authorized.');
    }

    return {
      accessToken: tokenBody.access_token,
      scope: typeof tokenBody.scope === 'string' && tokenBody.scope.length > 0 ? tokenBody.scope : null,
    };
  }

  /**
   * Build the server-side-only log description for a failed grant, with the
   * client secret scrubbed out in case the vendor echoed it. Never reaches a
   * user-facing message.
   */
  private describeError(body: unknown, clientSecret: string, status: number): string {
    const rec = body != null && typeof body === 'object' ? (body as Record<string, unknown>) : undefined;
    const raw = rec?.['error_description'] ?? rec?.['error_message'] ?? rec?.['error'];
    const desc = typeof raw === 'string' && raw.length > 0 ? raw : `HTTP ${status}`;
    return clientSecret ? desc.split(clientSecret).join('[redacted]') : desc;
  }
}
