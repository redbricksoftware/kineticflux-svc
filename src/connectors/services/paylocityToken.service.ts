import { Injectable, Logger } from '@nestjs/common';
import { fetchNoRedirect } from '../../shared/network/fetchNoRedirect.js';

/**
 * Paylocity Web Link API JIT token minting service.
 *
 * Paylocity uses server-to-server OAuth2 (client_credentials grant) with a FIXED
 * token endpoint — there is NO browser authorization-code flow and NO per-customer
 * subdomain.  The user provides:
 *   - companyId    — Paylocity company identifier (non-secret, path param on every API call)
 *   - clientId     — OAuth2 client ID
 *   - clientSecret — OAuth2 client secret
 *
 * Token endpoint (HTTP Basic auth, clientId:clientSecret):
 *   POST https://api.paylocity.com/IdentityServer/connect/token
 *   Body: grant_type=client_credentials&scope=WebLinkAPI
 *
 * Tokens are short-lived. They are minted JIT — never persisted in Vault.
 * Vault stores only `{ clientSecret }`; instance.metadata stores `{ companyId, clientId }`.
 *
 * Security: client_secret is sent via HTTP Basic auth (Authorization header) and is never
 * logged.  The Authorization header is built inline and not stored in a named variable.
 */
@Injectable()
export class PaylocityTokenService {
  private readonly logger = new Logger(PaylocityTokenService.name);

  private static readonly TOKEN_URL = 'https://api.paylocity.com/IdentityServer/connect/token';

  /**
   * Mint a fresh Paylocity client_credentials access token.
   *
   * @param clientId     Paylocity Web Link API client ID
   * @param clientSecret Paylocity Web Link API client secret (never logged)
   * @returns The minted access token string
   * @throws Error on auth failure, network error, or unexpected response shape
   */
  async mintToken(clientId: string, clientSecret: string): Promise<string> {
    this.logger.debug('Minting Paylocity access token');

    let resp: Response;
    try {
      resp = await fetchNoRedirect(PaylocityTokenService.TOKEN_URL, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: 'grant_type=client_credentials&scope=WebLinkAPI',
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      // Network error — log the URL without credentials
      this.logger.warn(`PaylocityTokenService: network error calling ${PaylocityTokenService.TOKEN_URL}`);
      throw new Error(`Unable to reach Paylocity token endpoint: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }

    let body: Record<string, unknown> = {};
    try {
      body = (await resp.json()) as Record<string, unknown>;
    } catch {
      // Non-JSON response — leave body empty
    }

    if (!resp.ok) {
      // Log vendor error_description server-side only (XC-secrets-F2: never
      // interpolate attacker-influenceable provider text into user-facing errors).
      const errorDesc = typeof body.error_description === 'string' ? body.error_description : undefined;
      const error = typeof body.error === 'string' ? body.error : undefined;
      this.logger.warn(`PaylocityTokenService: HTTP ${resp.status}${error ? ` (${error})` : ''}${errorDesc ? `: ${errorDesc}` : ''}`);

      if (resp.status === 401) {
        throw new Error(`Paylocity credentials are invalid — verify that the Client ID and Client Secret are correct and that the WebLinkAPI scope is enabled.`);
      }

      throw new Error(`Paylocity token endpoint returned HTTP ${resp.status} — verify your credentials and try again.`);
    }

    if (typeof body.access_token !== 'string' || !body.access_token) {
      const errorDesc = typeof body.error_description === 'string' ? body.error_description : undefined;
      const error = typeof body.error === 'string' ? body.error : undefined;
      this.logger.warn(`PaylocityTokenService: token response missing access_token${error ? ` (${error})` : ''}${errorDesc ? `: ${errorDesc}` : ''}`);
      throw new Error(`Paylocity token response missing access_token`);
    }

    return body.access_token;
  }

  /**
   * Test Paylocity credentials by minting a token and confirming acceptance.
   *
   * A successful token mint proves both clientId + clientSecret are valid for the
   * WebLinkAPI scope. Token is discarded after the test.
   *
   * @returns `{ ok: true }` on success, `{ ok: false, reason }` on failure
   */
  async testCredentials(clientId: string, clientSecret: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    try {
      await this.mintToken(clientId, clientSecret);
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Redact EVERY occurrence of an accidentally-included secret (split/join,
      // not replace which only hits the first).
      const safeMsg = clientSecret ? msg.split(clientSecret).join('[REDACTED]') : msg;

      if (safeMsg.toLowerCase().includes('401') || safeMsg.toLowerCase().includes('unauthorized') || safeMsg.toLowerCase().includes('invalid_client') || safeMsg.toLowerCase().includes('credentials are invalid')) {
        return {
          ok: false,
          reason: 'Authentication failed — verify the Client ID and Client Secret are correct and that the WebLinkAPI scope is enabled for your Paylocity application.',
        };
      }

      return { ok: false, reason: safeMsg };
    }
  }
}
