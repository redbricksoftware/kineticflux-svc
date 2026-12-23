import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { fetchNoRedirect } from '../../shared/network/fetchNoRedirect.js';

/**
 * Domo data-platform JIT token minting service.
 *
 * Domo uses server-to-server OAuth2 (client_credentials grant) with a FIXED
 * token endpoint — there is NO browser authorization-code flow and NO per-customer
 * subdomain. The user provides:
 *   - clientId     — OAuth2 client ID (non-secret, stored on instance.metadata)
 *   - clientSecret — OAuth2 client secret (sensitive, stored in Vault)
 *
 * Token endpoint (HTTP Basic auth, clientId:clientSecret):
 *   POST https://api.domo.com/oauth/token?grant_type=client_credentials&scope=data%20user
 *
 * Tokens are short-lived. They are minted JIT — never persisted in Vault.
 * Vault stores only `{ clientSecret }`; instance.metadata stores `{ clientId }`.
 *
 * Security: clientSecret is sent via HTTP Basic auth (Authorization header) and is never
 * logged. The Authorization header is built inline and not stored in a named variable.
 */
@Injectable()
export class DomoTokenService {
  private readonly logger = new Logger(DomoTokenService.name);

  private static readonly TOKEN_URL = 'https://api.domo.com/oauth/token?grant_type=client_credentials&scope=data%20user';

  /**
   * Mint a fresh Domo client_credentials access token.
   *
   * @param clientId     Domo API client ID
   * @param clientSecret Domo API client secret (never logged)
   * @returns The minted access token string
   * @throws BadRequestException on auth failure, network error, or unexpected response shape
   */
  async mintToken(clientId: string, clientSecret: string): Promise<string> {
    this.logger.debug('Minting Domo access token');

    let resp: Response;
    try {
      resp = await fetchNoRedirect(DomoTokenService.TOKEN_URL, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      // Network error — log the URL without credentials
      this.logger.warn(`DomoTokenService: network error calling ${DomoTokenService.TOKEN_URL}`);
      throw new BadRequestException(`Unable to reach Domo token endpoint: ${err instanceof Error ? err.message : String(err)}`);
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
      this.logger.warn('DomoTokenService: token endpoint returned error', { status: resp.status, error, errorDesc });

      if (resp.status === 401 || (resp.status === 400 && error === 'invalid_grant')) {
        throw new BadRequestException(`Domo credentials are invalid — verify that the Client ID and Client Secret are correct.`);
      }

      throw new BadRequestException(`Domo token endpoint returned HTTP ${resp.status} — verify your credentials and try again.`);
    }

    if (typeof body.access_token !== 'string' || !body.access_token) {
      const errorDesc = typeof body.error_description === 'string' ? body.error_description : undefined;
      const error = typeof body.error === 'string' ? body.error : undefined;
      this.logger.warn('DomoTokenService: token response missing access_token', { error, errorDesc });
      throw new BadRequestException(`Domo token response missing access_token`);
    }

    return body.access_token;
  }

  /**
   * Test Domo credentials by minting a token and confirming acceptance.
   *
   * A successful token mint proves both clientId + clientSecret are valid.
   * Token is discarded after the test.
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

      if (
        safeMsg.toLowerCase().includes('401') ||
        safeMsg.toLowerCase().includes('unauthorized') ||
        safeMsg.toLowerCase().includes('invalid_client') ||
        safeMsg.toLowerCase().includes('invalid_grant') ||
        safeMsg.toLowerCase().includes('credentials are invalid')
      ) {
        return {
          ok: false,
          reason: 'Authentication failed — verify the Client ID and Client Secret are correct.',
        };
      }

      return { ok: false, reason: safeMsg };
    }
  }
}
