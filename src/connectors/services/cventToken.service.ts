import { Injectable, Logger } from '@nestjs/common';
import { fetchNoRedirect } from '../../shared/network/fetchNoRedirect.js';

/**
 * Cvent event-management platform JIT token minting service.
 *
 * Cvent uses server-to-server OAuth2 (client_credentials grant) with a FIXED
 * token endpoint for each region — there is NO browser authorization-code flow and NO
 * per-customer subdomain. The user provides:
 *   - clientId     — OAuth2 client ID (non-secret, stored on instance.metadata)
 *   - clientSecret — OAuth2 client secret (sensitive, stored in Vault)
 *   - region       — `na` or `eu`: where the account is (non-secret, `na` if absent)
 *
 * Token endpoint (HTTP Basic auth, clientId:clientSecret):
 *   POST https://api-platform.cvent.com/ea/oauth2/token
 *   Body: grant_type=client_credentials&client_id=<clientId>
 *   Without a scope the token has all scopes of the application (Cvent's OpenAPI file,
 *   github.com/cvent/rest-sdks). Asking for one that does not exist gives a token without it.
 *
 * Tokens are short-lived. They are minted JIT — never persisted in Vault.
 * Vault stores only `{ clientSecret }`; instance.metadata stores `{ clientId }`.
 *
 * Security: clientSecret is sent via HTTP Basic auth (Authorization header) and is never
 * logged. The Authorization header is built inline and not stored in a named variable.
 */
/** Fixed, so that a region cannot name another host. As `cventApiBase` in the runner. (runner-190-02) */
const TOKEN_URLS: ReadonlyMap<string, string> = new Map([
  ['na', 'https://api-platform.cvent.com/ea/oauth2/token'],
  ['eu', 'https://api-platform-eur.cvent.com/ea/oauth2/token'],
]);

@Injectable()
export class CventTokenService {
  private readonly logger = new Logger(CventTokenService.name);

  /**
   * Mint a fresh Cvent client_credentials access token.
   *
   * @param clientId     Cvent API client ID
   * @param clientSecret Cvent API client secret (never logged)
   * @param region       `na` or `eu`
   * @returns The minted access token string
   * @throws Error on auth failure, network error, or unexpected response shape
   */
  async mintToken(clientId: string, clientSecret: string, region = 'na'): Promise<string> {
    const tokenUrl = TOKEN_URLS.get(region);
    if (tokenUrl === undefined) throw new Error('The region of a Cvent connection must be "na" or "eu".');
    this.logger.debug('Minting Cvent access token');

    let resp: Response;
    try {
      resp = await fetchNoRedirect(tokenUrl, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId }).toString(),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      // Network error — log the URL without credentials
      this.logger.warn(`CventTokenService: network error calling ${tokenUrl}`);
      throw new Error(`Unable to reach Cvent token endpoint: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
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
      this.logger.warn('CventTokenService: token endpoint returned error', { status: resp.status, error, errorDesc });

      if (resp.status === 401 || (resp.status === 400 && error === 'invalid_grant')) {
        throw new Error(`Cvent credentials are invalid — verify that the Client ID and Client Secret are correct.`);
      }

      throw new Error(`Cvent token endpoint returned HTTP ${resp.status} — verify your credentials and try again.`);
    }

    if (typeof body.access_token !== 'string' || !body.access_token) {
      const errorDesc = typeof body.error_description === 'string' ? body.error_description : undefined;
      const error = typeof body.error === 'string' ? body.error : undefined;
      this.logger.warn('CventTokenService: token response missing access_token', { error, errorDesc });
      throw new Error(`Cvent token response missing access_token`);
    }

    return body.access_token;
  }

  /**
   * Test Cvent credentials by minting a token and confirming acceptance.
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
