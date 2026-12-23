import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { fetchPinned, SsrfPolicyError } from '../../shared/network/fetchPinned.js';
import { mintErrorForStatus, TransientMintError } from '../internal/mintErrorClassifier.js';
import { MAX_TOKEN_ANSWER_BYTES, readTokenAnswer } from '../internal/tokenAnswer.js';

/**
 * SugarCRM JIT token minting service.
 *
 * SugarCRM uses the OAuth2 password grant (server-to-server, no browser flow).
 * The user provides:
 *   - instanceUrl  — base URL of the SugarCRM instance (non-secret, stored on instance.metadata)
 *   - username     — Sugar username (non-secret, stored on instance.metadata)
 *   - clientId     — OAuth2 client ID, default 'sugar' (non-secret, stored on instance.metadata)
 *   - platform     — platform of the login, default 'base' (non-secret, stored on instance.metadata)
 *   - password     — Sugar password (sensitive, stored in Vault)
 *   - clientSecret — OAuth2 client secret (sensitive, stored in Vault when non-empty)
 *
 * Token endpoint:
 *   POST {instanceUrl}/rest/v11/oauth2/token
 *   Content-Type: application/json
 *   Body: { grant_type: 'password', client_id, client_secret, username, password, platform }
 *
 * Tokens are minted JIT on every flow run — never persisted in Vault.
 * Vault stores: `{ password, clientSecret? }`.
 * Instance metadata stores: `{ instanceUrl, username, clientId }`.
 *
 * Security:
 *  - `instanceUrl` is fully user-supplied, so the assembled token endpoint is
 *    SSRF-guarded with the DNS-resolving `assertPublicUrlAsync` (blocks
 *    loopback / RFC-1918 / link-local / metadata targets in every env) BEFORE
 *    any network egress (sec C2).
 *  - password and clientSecret are sent in the JSON body and are never logged;
 *    error messages redact every occurrence of a submitted secret.
 */
@Injectable()
export class SugarcrmTokenService {
  private readonly logger = new Logger(SugarcrmTokenService.name);

  /**
   * Mint a fresh SugarCRM OAuth2 password-grant access token.
   *
   * @param instanceUrl  Base URL of the SugarCRM instance (e.g. https://acme.sugarondemand.com)
   * @param username     SugarCRM username
   * @param password     SugarCRM password (never logged)
   * @param clientId     OAuth2 client ID (default 'sugar')
   * @param clientSecret OAuth2 client secret (default '' for built-in sugar client)
   * @param platform     A name other than 'base' has to be registered in Sugar
   * @returns The minted access token string
   * @throws BadRequestException on auth failure, network error, or unexpected response shape
   */
  async mintToken(instanceUrl: string, username: string, password: string, clientId: string, clientSecret: string, platform = 'base'): Promise<string> {
    const tokenUrl = `${instanceUrl.replace(/\/$/, '')}/rest/v11/oauth2/token`;

    // Per-mint diagnostic — debug level, no URL/credentials in the message
    // (PATTERN-NOLOG-SECRET). instanceUrl can carry a userinfo segment.
    this.logger.debug(`Minting SugarCRM access token (clientId=${clientId})`);

    let status: number;
    let body: Record<string, unknown>;
    try {
      // The user chose the host: fetchPinned refuses private addresses and connects to
      // the one that it checked, so that the name cannot change in between (svc-041-03).
      ({ status, body } = await fetchPinned(
        tokenUrl,
        {
          method: 'POST',
          // SECURITY (svc-14-F2): a redirect could lead to an internal target. The 3xx
          // comes back as it is and is a failure below.
          redirect: 'manual',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ grant_type: 'password', client_id: clientId, client_secret: clientSecret, username, password, platform }),
          signal: AbortSignal.timeout(30_000),
        },
        async (resp) => ({ status: resp.status, body: await readTokenAnswer(resp) }),
        { field: 'instanceUrl', maxResponseBytes: MAX_TOKEN_ANSWER_BYTES },
      ));
    } catch (err) {
      if (err instanceof BadRequestException) throw err;
      if (err instanceof SsrfPolicyError) throw new BadRequestException(`SugarCRM instance URL is not allowed: ${err.message}`);
      // Network error — log the URL without credentials
      this.logger.warn(`SugarcrmTokenService: network error calling ${tokenUrl}`);
      throw new TransientMintError(`Unable to reach SugarCRM token endpoint at ${tokenUrl}: ${err instanceof Error ? err.message : String(err)}`);
    }

    if (status < 200 || status >= 300) {
      // Log vendor error_description server-side only (XC-secrets-F2: never
      // interpolate attacker-influenceable provider text into user-facing errors).
      const errorDesc = typeof body.error_description === 'string' ? body.error_description : undefined;
      const error = typeof body.error === 'string' ? body.error : undefined;
      const errorMsg = typeof body.error_message === 'string' ? body.error_message : undefined;
      this.logger.warn(`SugarcrmTokenService: HTTP ${status}${error ? ` (${error})` : ''}${errorDesc ? `: ${errorDesc}` : ''}${errorMsg ? `: ${errorMsg}` : ''}`);

      // Sugar documents only that the answer to a platform that is not registered says so.
      if (status < 500 && [error, errorDesc, errorMsg].some((text) => text && /platform/i.test(text))) {
        throw new BadRequestException(`SugarCRM does not accept the Platform "${platform}" of this connection. Register it in Sugar under Administration > Configure API Platforms, or clear the Platform field.`);
      }

      if (status === 401 || (status === 400 && (error === 'invalid_grant' || error === 'invalid_client' || error === 'need_login'))) {
        throw new BadRequestException(`SugarCRM credentials are invalid — verify the instance URL, username, and password.`);
      }

      throw mintErrorForStatus(status, `SugarCRM token endpoint returned HTTP ${status} — verify your credentials and try again.`);
    }

    if (typeof body.access_token !== 'string' || !body.access_token) {
      const errorDesc = typeof body.error_description === 'string' ? body.error_description : undefined;
      const error = typeof body.error === 'string' ? body.error : undefined;
      this.logger.warn(`SugarcrmTokenService: token response missing access_token${error ? ` (${error})` : ''}${errorDesc ? `: ${errorDesc}` : ''}`);
      throw new BadRequestException(`SugarCRM token response missing access_token`);
    }

    return body.access_token;
  }

  /**
   * Test SugarCRM credentials by minting a token and confirming acceptance.
   *
   * A successful token mint proves the instanceUrl, username, and password are valid.
   * Token is discarded after the test.
   *
   * @returns `{ ok: true }` on success, `{ ok: false, reason }` on failure
   */
  async testCredentials(instanceUrl: string, username: string, password: string, clientId: string, clientSecret: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    try {
      await this.mintToken(instanceUrl, username, password, clientId, clientSecret);
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Redact EVERY occurrence of any accidentally-included secret from the
      // message (split/join, not replace which only hits the first). Skip empty
      // secrets so we don't splice [REDACTED] into every gap.
      let safeMsg = password ? msg.split(password).join('[REDACTED]') : msg;
      if (clientSecret) safeMsg = safeMsg.split(clientSecret).join('[REDACTED]');

      if (safeMsg.toLowerCase().includes('invalid') || safeMsg.toLowerCase().includes('401') || safeMsg.toLowerCase().includes('unauthorized') || safeMsg.toLowerCase().includes('credentials are invalid')) {
        return {
          ok: false,
          reason: 'Authentication failed — verify the Instance URL, username, and password are correct.',
        };
      }

      return { ok: false, reason: safeMsg };
    }
  }
}
