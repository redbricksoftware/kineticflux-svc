import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { assertPublicUrlAsync } from '@kineticflux/shared-dto/network';

/**
 * SugarCRM JIT token minting service.
 *
 * SugarCRM uses the OAuth2 password grant (server-to-server, no browser flow).
 * The user provides:
 *   - instanceUrl  — base URL of the SugarCRM instance (non-secret, stored on instance.metadata)
 *   - username     — Sugar username (non-secret, stored on instance.metadata)
 *   - clientId     — OAuth2 client ID, default 'sugar' (non-secret, stored on instance.metadata)
 *   - password     — Sugar password (sensitive, stored in Vault)
 *   - clientSecret — OAuth2 client secret (sensitive, stored in Vault when non-empty)
 *
 * Token endpoint:
 *   POST {instanceUrl}/rest/v11/oauth2/token
 *   Content-Type: application/json
 *   Body: { grant_type: 'password', client_id, client_secret, username, password, platform: 'base' }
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
   * @returns The minted access token string
   * @throws BadRequestException on auth failure, network error, or unexpected response shape
   */
  async mintToken(instanceUrl: string, username: string, password: string, clientId: string, clientSecret: string): Promise<string> {
    const tokenUrl = `${instanceUrl.replace(/\/$/, '')}/rest/v11/oauth2/token`;

    // SSRF guard the user-supplied instance endpoint before any network egress.
    await assertPublicUrlAsync(tokenUrl, 'instanceUrl');

    // Per-mint diagnostic — debug level, no URL/credentials in the message
    // (PATTERN-NOLOG-SECRET). instanceUrl can carry a userinfo segment.
    this.logger.debug(`Minting SugarCRM access token (clientId=${clientId})`);

    let resp: Response;
    try {
      resp = await fetch(tokenUrl, {
        method: 'POST',
        redirect: 'manual', // SECURITY (svc-14-F2): never follow redirects.
        // An operator-supplied instanceUrl pointing at an attacker-controlled host
        // can 30x-redirect to an internal target (metadata service, admin API).
        // With redirect:'follow' (the default) fetch would silently follow that
        // redirect — bypassing the assertPublicUrlAsync guard that ran on the
        // original URL.  redirect:'manual' means any 3xx is returned as-is and
        // treated as an auth failure below (resp.ok is false), so no redirect
        // destination is ever contacted.
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          grant_type: 'password',
          client_id: clientId,
          client_secret: clientSecret,
          username,
          password,
          platform: 'base',
        }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      // Network error — log the URL without credentials
      this.logger.warn(`SugarcrmTokenService: network error calling ${tokenUrl}`);
      throw new BadRequestException(`Unable to reach SugarCRM token endpoint at ${tokenUrl}: ${err instanceof Error ? err.message : String(err)}`);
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
      const errorMsg = typeof body.error_message === 'string' ? body.error_message : undefined;
      this.logger.warn(`SugarcrmTokenService: HTTP ${resp.status}${error ? ` (${error})` : ''}${errorDesc ? `: ${errorDesc}` : ''}${errorMsg ? `: ${errorMsg}` : ''}`);

      if (resp.status === 401 || (resp.status === 400 && (error === 'invalid_grant' || error === 'invalid_client' || error === 'need_login'))) {
        throw new BadRequestException(`SugarCRM credentials are invalid — verify the instance URL, username, and password.`);
      }

      throw new BadRequestException(`SugarCRM token endpoint returned HTTP ${resp.status} — verify your credentials and try again.`);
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
