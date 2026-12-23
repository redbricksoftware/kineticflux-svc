import { Injectable, Logger } from '@nestjs/common';
import { fetchNoRedirect } from '../../shared/network/fetchNoRedirect.js';
import { SFMC_SUBDOMAIN_PATTERN } from '@kineticflux/shared-dto';

/**
 * Salesforce Marketing Cloud (SFMC) JIT token minting service.
 *
 * SFMC uses server-to-server OAuth2 (client_credentials grant) with no
 * browser authorization-code flow. The user provides:
 *   - subdomain   — Tenant-Specific Subdomain / TSSD (e.g. mc563885gzs27c5t9-63k636ttgm)
 *   - clientId    — Installed-package client ID
 *   - clientSecret — Installed-package client secret
 *
 * Auth endpoint: POST https://{subdomain}.auth.marketingcloudapis.com/v2/token
 * Body: { grant_type: 'client_credentials', client_id, client_secret }
 *
 * The token response includes BOTH:
 *   - access_token      — Bearer token for REST API calls
 *   - rest_instance_url — Per-tenant REST API base URL (MUST be used for all
 *                         REST calls — it is NOT derived from the subdomain)
 *
 * Tokens are short-lived (~20 min–1 hour). They are minted JIT — never
 * persisted in Vault. Vault stores only `{ clientSecret }`; instance.metadata
 * stores `{ subdomain, clientId }`. `restInstanceUrl` is also NOT stored —
 * it is re-fetched on each credential resolve.
 *
 * Security note: client_secret is sent in the JSON POST body (not query params,
 * unlike Marketo). The request body is never logged. The secret is redacted
 * in error messages.
 */
@Injectable()
export class SfmcTokenService {
  private readonly logger = new Logger(SfmcTokenService.name);

  /**
   * Validate that a subdomain is well-formed before using it in a URL.
   * Prevents SSRF via arbitrary hostname injection.
   */
  static isValidSubdomain(subdomain: string): boolean {
    return SFMC_SUBDOMAIN_PATTERN.test(subdomain);
  }

  /**
   * Mint a fresh SFMC access token via the client_credentials grant.
   * Also returns the `rest_instance_url` which MUST be used for subsequent
   * REST API calls.
   *
   * @param subdomain    SFMC TSSD (see SFMC_SUBDOMAIN_PATTERN)
   * @param clientId     Installed-package client ID
   * @param clientSecret Installed-package client secret (sensitive — never logged)
   * @returns `{ accessToken, restInstanceUrl }` — both needed for API calls
   * @throws Error on auth failure, network error, or unexpected response shape
   */
  async mintToken(subdomain: string, clientId: string, clientSecret: string): Promise<{ accessToken: string; restInstanceUrl: string }> {
    if (!SfmcTokenService.isValidSubdomain(subdomain)) {
      throw new Error(`SFMC subdomain "${subdomain}" is not valid. Must start with "mc" followed by letters, digits or interior hyphens only (e.g. mc563885gzs27c5t9-63k636ttgm).`);
    }

    const tokenUrl = `https://${subdomain}.auth.marketingcloudapis.com/v2/token`;

    let resp: Response;
    try {
      resp = await fetchNoRedirect(tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'client_credentials',
          client_id: clientId,
          client_secret: clientSecret,
        }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      // Network error — log the URL without credentials
      this.logger.warn(`SfmcTokenService: network error calling ${tokenUrl}`);
      throw new Error(`Unable to reach SFMC auth endpoint: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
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
      const message = typeof body.message === 'string' ? body.message : undefined;
      this.logger.warn(`SfmcTokenService: HTTP ${resp.status}${error ? ` (${error})` : ''}${errorDesc ? `: ${errorDesc}` : ''}${message ? `: ${message}` : ''}`);
      throw new Error(`SFMC token endpoint returned HTTP ${resp.status} — verify the Subdomain, Client ID, and Client Secret are correct.`);
    }

    if (typeof body.access_token !== 'string' || !body.access_token) {
      const errorDesc = typeof body.error_description === 'string' ? body.error_description : undefined;
      const error = typeof body.error === 'string' ? body.error : undefined;
      this.logger.warn(`SfmcTokenService: token response missing access_token${error ? ` (${error})` : ''}${errorDesc ? `: ${errorDesc}` : ''}`);
      throw new Error(`SFMC token response missing access_token`);
    }

    if (typeof body.rest_instance_url !== 'string' || !body.rest_instance_url) {
      throw new Error('SFMC token response missing rest_instance_url — cannot determine tenant REST API base URL');
    }

    return {
      accessToken: body.access_token,
      restInstanceUrl: body.rest_instance_url.replace(/\/$/, ''),
    };
  }

  /**
   * Test SFMC credentials by minting a token and confirming the auth endpoint
   * accepts the credentials.
   *
   * A successful token mint proves both the subdomain resolves AND the
   * client_id/client_secret pair is valid. No additional API probe is needed
   * since `rest_instance_url` in the response also confirms the tenant is active.
   *
   * @returns `{ ok: true }` on success, `{ ok: false, reason }` on failure
   */
  async testCredentials(subdomain: string, clientId: string, clientSecret: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    try {
      await this.mintToken(subdomain, clientId, clientSecret);
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Redact EVERY occurrence of an accidentally-included secret (split/join,
      // not replace which only hits the first).
      const safeMsg = clientSecret ? msg.split(clientSecret).join('[REDACTED]') : msg;

      if (safeMsg.toLowerCase().includes('401') || safeMsg.toLowerCase().includes('403') || safeMsg.toLowerCase().includes('unauthorized') || safeMsg.toLowerCase().includes('invalid_client')) {
        return {
          ok: false,
          reason: 'Authentication failed — verify the Subdomain, Client ID, and Client Secret are correct. ' + 'Ensure the installed package has API Integration enabled in SFMC Setup.',
        };
      }

      return { ok: false, reason: safeMsg };
    }
  }
}
