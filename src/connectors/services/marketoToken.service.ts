import { Injectable, Logger } from '@nestjs/common';
import { fetchNoRedirect } from '../../shared/network/fetchNoRedirect.js';

export interface MarketoToken {
  readonly accessToken: string;
  /** Marketo gives out the token it has until that one ends, so this can be soon. (svc-038-09) */
  readonly expiresAt: Date;
}

/**
 * Marketo Engage JIT token minting service.
 *
 * Marketo uses server-to-server OAuth2 (client_credentials grant) with no
 * browser authorization-code flow. The user provides:
 *   - munchkinId   — per-customer identifier (determines API base URL)
 *   - clientId     — OAuth2 client ID
 *   - clientSecret — OAuth2 client secret
 *
 * Token endpoint: `POST https://{munchkin}.mktorest.com/identity/oauth/token`
 *   body (application/x-www-form-urlencoded):
 *     grant_type=client_credentials&client_id={id}&client_secret={secret}
 *
 * Tokens live for an hour, and Marketo answers with the same one until it ends. They are asked for JIT — never persisted in Vault.
 * Vault stores only `{ clientSecret }`; instance.metadata stores `{ munchkinId, clientId }`.
 *
 * Security note (sec C2): Marketo's docs show a GET with credentials in the
 * query string, but the identity endpoint also accepts POST. We use POST with
 * the credentials in the FORM BODY so the `client_secret` never appears in a
 * URL — URLs are routinely captured by reverse proxies, load balancers, and
 * access logs, whereas request bodies are not. The secret is additionally
 * redacted (every occurrence) from any surfaced error message.
 */
@Injectable()
export class MarketoTokenService {
  private readonly logger = new Logger(MarketoTokenService.name);

  /** Validated munchkinId regex: 123-ABC-456 */
  private static readonly MUNCHKIN_RE = /^[0-9]{3}-[A-Z]{3}-[0-9]{3}$/;

  /**
   * Validate that a munchkinId is well-formed before using it in a URL.
   * Prevents SSRF via arbitrary hostname injection.
   */
  static isValidMunchkinId(munchkinId: string): boolean {
    return MarketoTokenService.MUNCHKIN_RE.test(munchkinId);
  }

  /**
   * Mint a fresh Marketo access token via the client_credentials grant.
   *
   * Uses POST with credentials in the form body (NOT the query string) so the
   * `client_secret` never lands in a URL that proxies/access-logs would capture
   * (sec C2). The token endpoint URL is assembled from the munchkinId;
   * munchkinId format is validated before use to prevent hostname injection.
   *
   * @param munchkinId   Marketo Munchkin ID (123-ABC-456 format)
   * @param clientId     OAuth2 client ID
   * @param clientSecret OAuth2 client secret (sensitive — never logged)
   * @returns The access token, and until when it is good
   * @throws Error on auth failure, network error, or unexpected response shape
   */
  async mintToken(munchkinId: string, clientId: string, clientSecret: string): Promise<MarketoToken> {
    if (!MarketoTokenService.isValidMunchkinId(munchkinId)) {
      throw new Error(`Marketo munchkinId "${munchkinId}" is not valid. Expected format: 123-ABC-456 (3 digits, dash, 3 uppercase letters, dash, 3 digits).`);
    }

    const tokenUrl = `https://${munchkinId}.mktorest.com/identity/oauth/token`;
    const params = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret,
    });

    // Before the request: the token is never good for longer than this says.
    const askedAt = Date.now();
    let resp: Response;
    try {
      resp = await fetchNoRedirect(tokenUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: params.toString(),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      // Network error — log URL without the secret query params
      this.logger.warn(`MarketoTokenService: network error calling ${tokenUrl} (secret redacted)`);
      throw new Error(`Unable to reach Marketo identity endpoint: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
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
      this.logger.warn(`MarketoTokenService: HTTP ${resp.status}${error ? ` (${error})` : ''}${errorDesc ? `: ${errorDesc}` : ''}`);
      throw new Error(`Marketo token endpoint returned HTTP ${resp.status} — verify the Munchkin ID, Client ID, and Client Secret are correct.`);
    }

    if (typeof body.access_token !== 'string' || !body.access_token) {
      const errorDesc = typeof body.error_description === 'string' ? body.error_description : undefined;
      const error = typeof body.error === 'string' ? body.error : undefined;
      this.logger.warn(`MarketoTokenService: token response missing access_token${error ? ` (${error})` : ''}${errorDesc ? `: ${errorDesc}` : ''}`);
      throw new Error(`Marketo token response missing access_token`);
    }

    const seconds = typeof body.expires_in === 'number' && body.expires_in >= 0 ? body.expires_in : 3600;
    return { accessToken: body.access_token, expiresAt: new Date(askedAt + seconds * 1000) };
  }

  /**
   * Probe `GET /rest/v1/leads/describe.json` to verify that the credentials are
   * valid and the munchkinId resolves to a real Marketo instance.
   *
   * This is the canonical test endpoint — it is a low-impact metadata call
   * that modifies nothing and requires a valid access token.
   *
   * @returns `{ ok: true }` on success, `{ ok: false, reason }` on failure
   */
  async testCredentials(munchkinId: string, clientId: string, clientSecret: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    let accessToken: string;
    try {
      ({ accessToken } = await this.mintToken(munchkinId, clientId, clientSecret));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Strip EVERY occurrence of an accidentally-included secret from the
      // message (split/join, not replace which only hits the first).
      const safeMsg = clientSecret ? msg.split(clientSecret).join('[REDACTED]') : msg;
      return { ok: false, reason: safeMsg };
    }

    const probeUrl = `https://${munchkinId}.mktorest.com/rest/v1/leads/describe.json`;
    let probeResp: Response;
    try {
      probeResp = await fetchNoRedirect(probeUrl, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      return {
        ok: false,
        reason: `Unable to reach Marketo REST API at ${probeUrl}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (!probeResp.ok) {
      return {
        ok: false,
        reason: `Marketo REST API returned HTTP ${probeResp.status} — verify the Munchkin ID and that the LaunchPoint service has API access.`,
      };
    }

    let body: Record<string, unknown>;
    try {
      body = (await probeResp.json()) as Record<string, unknown>;
    } catch {
      // Non-JSON probe response — treat as failure
      return { ok: false, reason: 'Marketo REST API returned a non-JSON response' };
    }

    if (body.success === false) {
      const errors = Array.isArray(body.errors) ? body.errors : [];
      const first = errors[0] as Record<string, unknown> | undefined;
      const msg = typeof first?.message === 'string' ? first.message : 'Unknown error';
      return { ok: false, reason: `Marketo credentials probe failed: ${msg}` };
    }

    return { ok: true };
  }
}
