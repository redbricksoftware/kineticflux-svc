import { Injectable, Logger } from '@nestjs/common';
import { fetchNoRedirect } from '../../shared/network/fetchNoRedirect.js';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';

/**
 * Yotpo (App Key + Secret Key) JIT token minting service.
 *
 * Connector depth campaign — class-1 async-mint (2026-08-02): Yotpo's REST API
 * exchanges an App Key + Secret Key pair for a short-lived OAuth bearer via
 * client_credentials, with a FIXED token endpoint — there is NO browser
 * authorization-code flow and NO per-customer subdomain. The user provides:
 *   - appKey    — Yotpo App Key (non-secret, stored on instance.metadata)
 *   - secretKey — Yotpo Secret Key (sensitive, stored in Vault)
 *
 * Token endpoint (JSON body — unlike cvent/domo, Yotpo does NOT use HTTP
 * Basic auth for this exchange; verified against the runner's existing
 * client-side exchange in `_shared.ts`'s `fetchOAuthToken`, which this
 * service supersedes for the future passthrough component):
 *   POST https://api.yotpo.com/oauth/token
 *   Body: { client_id: appKey, client_secret: secretKey, grant_type: 'client_credentials' }
 *   Response: { access_token, token_type } — no expires_in field.
 *
 * Tokens are short-lived. They are minted JIT — never persisted in Vault.
 * Vault stores only `{ secretKey }`; instance.metadata stores `{ appKey }`.
 *
 * Security: secretKey is sent only in the POST body (never a query param,
 * never logged) and is never included in any log message or thrown error.
 */
@Injectable()
export class YotpoTokenService {
  private readonly logger = new Logger(YotpoTokenService.name);

  private static readonly TOKEN_URL = 'https://api.yotpo.com/oauth/token';

  // Env-overridable, fail-closed on a malformed value (requirePosIntEnv —
  // never a bare `Number(env ?? x)`). cvent/domo/zoominfo hardcode 30_000;
  // this mirrors that default but makes it operable without a redeploy.
  private static readonly MINT_TIMEOUT_MS = requirePosIntEnv('YOTPO_TOKEN_MINT_TIMEOUT_MS', process.env.YOTPO_TOKEN_MINT_TIMEOUT_MS, 30_000);

  /**
   * Mint a fresh Yotpo client_credentials access token.
   *
   * @param appKey    Yotpo App Key
   * @param secretKey Yotpo Secret Key (never logged)
   * @returns The minted access token string
   * @throws Error on auth failure, network error, or unexpected response shape
   */
  async mintToken(appKey: string, secretKey: string): Promise<string> {
    this.logger.debug('Minting Yotpo access token');

    let resp: Response;
    try {
      resp = await fetchNoRedirect(YotpoTokenService.TOKEN_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          client_id: appKey,
          client_secret: secretKey,
          grant_type: 'client_credentials',
        }),
        signal: AbortSignal.timeout(YotpoTokenService.MINT_TIMEOUT_MS),
      });
    } catch (err) {
      // Network error (incl. AbortSignal.timeout firing) — log the URL without credentials.
      this.logger.warn(`YotpoTokenService: network error calling ${YotpoTokenService.TOKEN_URL}`);
      throw new Error(`Unable to reach Yotpo token endpoint: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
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
      this.logger.warn('YotpoTokenService: token endpoint returned error', { status: resp.status, error, errorDesc });

      if (resp.status === 401 || (resp.status === 400 && error === 'invalid_grant')) {
        throw new Error(`Yotpo credentials are invalid — verify that the App Key and Secret Key are correct.`);
      }

      throw new Error(`Yotpo token endpoint returned HTTP ${resp.status} — verify your credentials and try again.`);
    }

    if (typeof body.access_token !== 'string' || !body.access_token) {
      const errorDesc = typeof body.error_description === 'string' ? body.error_description : undefined;
      const error = typeof body.error === 'string' ? body.error : undefined;
      this.logger.warn('YotpoTokenService: token response missing access_token', { error, errorDesc });
      throw new Error(`Yotpo token response missing access_token`);
    }

    return body.access_token;
  }
}
