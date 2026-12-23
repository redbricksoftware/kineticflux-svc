import { Injectable, Logger } from '@nestjs/common';
import { fetchNoRedirect } from '../../shared/network/fetchNoRedirect.js';
import { TransientMintError } from '../internal/mintErrorClassifier.js';

/**
 * OneLogin identity platform JIT token minting service.
 *
 * OneLogin uses server-to-server OAuth2 (client_credentials grant) with a
 * per-tenant subdomain that drives BOTH the token endpoint and the API base URL.
 * The user provides:
 *   - subdomain    — tenant subdomain (e.g. `acme` for acme.onelogin.com)
 *                    Non-secret, stored on instance.metadata
 *   - clientId     — OAuth2 client ID (non-secret, stored on instance.metadata)
 *   - clientSecret — OAuth2 client secret (sensitive, stored in Vault)
 *
 * Token endpoint (HTTP Basic auth, clientId:clientSecret, JSON body):
 *   POST https://{subdomain}.onelogin.com/auth/oauth2/v2/token
 *   Authorization: Basic base64("{clientId}:{clientSecret}")
 *   Content-Type: application/json
 *   Body: {"grant_type":"client_credentials"}
 *
 * Bearer format: `Authorization: Bearer {access_token}` on all API calls.
 * Tokens are valid for 10 hours (36,000 seconds) per the OneLogin spec.
 *
 * SSRF guard: subdomain MUST match /^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$|^[a-z0-9]{2}$/i
 * before being embedded in any URL. This check runs in mintToken before any
 * fetch is attempted.
 *
 * Tokens are short-lived relative to the service lifetime. They are minted JIT
 * — never persisted in Vault. Vault stores only `{ clientSecret }`;
 * instance.metadata stores `{ subdomain, clientId }`.
 *
 * Security: clientSecret is sent via HTTP Basic auth (Authorization header) and is
 * never logged. The Authorization header is built inline and not stored in a named
 * variable.
 */

/** Regex that validates a OneLogin tenant subdomain (SSRF guard). */
const ONELOGIN_SUBDOMAIN_RE = /^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$|^[a-z0-9]{2}$/i;

/**
 * Strip any secret material from an error before it is surfaced in a thrown
 * message: the literal clientSecret plus any `Basic`/`Bearer` header value a
 * pathological transport error might embed. (onelogin-secrev P2)
 */
function redactOneloginSecret(err: unknown, clientSecret: string): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw
    .split(clientSecret)
    .join('[REDACTED]')
    .replace(/\b(Basic|Bearer)\s+[A-Za-z0-9+/=._-]+/gi, '$1 [REDACTED]');
}

@Injectable()
export class OneloginTokenService {
  private readonly logger = new Logger(OneloginTokenService.name);

  private tokenUrl(subdomain: string): string {
    return `https://${subdomain}.onelogin.com/auth/oauth2/v2/token`;
  }

  /**
   * Mint a fresh OneLogin client_credentials access token.
   *
   * Validates subdomain against ONELOGIN_SUBDOMAIN_RE before building any URL
   * (SSRF guard — defense-in-depth alongside the runner's own guard).
   *
   * @param subdomain    OneLogin tenant subdomain (e.g. `acme`)
   * @param clientId     OneLogin API client ID
   * @param clientSecret OneLogin API client secret (never logged)
   * @returns The minted access token string
   * @throws Error on SSRF-guard failure, auth failure, network error, or unexpected response shape
   */
  async mintToken(subdomain: string, clientId: string, clientSecret: string): Promise<string> {
    if (!ONELOGIN_SUBDOMAIN_RE.test(subdomain)) {
      throw new Error(`Invalid OneLogin subdomain "${subdomain.slice(0, 32)}" — must contain only letters, numbers, and hyphens (and cannot start or end with a hyphen).`);
    }

    const url = this.tokenUrl(subdomain);
    // DEBUG, not INFO: this fires once per resolve (i.e. per flow run per OneLogin
    // component) — at INFO it is pure volume-proportional log noise (subdomain is
    // non-secret). (onelogin-secrev P2)
    this.logger.debug(`Minting OneLogin token for subdomain=${subdomain}`);

    let resp: Response;
    try {
      resp = await fetchNoRedirect(url, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ grant_type: 'client_credentials' }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      this.logger.warn(`OneloginTokenService: network error calling ${url}`);
      throw new Error(`Unable to reach OneLogin token endpoint: ${redactOneloginSecret(err, clientSecret)}`, {
        cause: err,
      });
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
      const name = typeof body.name === 'string' ? body.name : undefined;
      this.logger.warn(`OneloginTokenService: HTTP ${resp.status}${name ? ` (${name})` : ''}${error ? ` (${error})` : ''}${errorDesc ? `: ${errorDesc}` : ''}`);

      if (resp.status === 401 || resp.status === 403) {
        throw new Error(`OneLogin credentials are invalid — verify the Subdomain, Client ID, and Client Secret are correct.`);
      }

      if (resp.status >= 500) {
        // SVC-QUAL-004: typed transient signal — this message doesn't match
        // isTransientMintError's regex sentinels, so a plain Error here was
        // misclassified as a permanent (400) failure instead of a retryable
        // (503) upstream outage.
        throw new TransientMintError(`Cannot reach OneLogin at subdomain "${subdomain}" — verify the subdomain and try again.`);
      }

      throw new Error(`OneLogin token endpoint returned HTTP ${resp.status} — verify your credentials and try again.`);
    }

    if (typeof body.access_token !== 'string' || !body.access_token) {
      const errorDesc = typeof body.error_description === 'string' ? body.error_description : undefined;
      const error = typeof body.error === 'string' ? body.error : undefined;
      this.logger.warn(`OneloginTokenService: token response missing access_token${error ? ` (${error})` : ''}${errorDesc ? `: ${errorDesc}` : ''}`);
      throw new Error(`OneLogin token response missing access_token`);
    }

    return body.access_token;
  }

  /**
   * Test OneLogin credentials by minting a token and confirming acceptance.
   *
   * A successful token mint proves subdomain, clientId, and clientSecret are
   * all valid. Token is discarded after the test.
   *
   * NOTE: not currently wired to a production route — the authoritative
   * credential test is the runner testAdapter (`oneloginTestCredentials`), which
   * also probes `GET /api/2/users`. This method is kept as the integration point
   * for a future svc-side dedicated test endpoint; if it is ever wired up, add an
   * API probe so a valid client pair against a resolvable-but-non-OneLogin
   * subdomain is rejected. (onelogin-secrev P2)
   *
   * @returns `{ ok: true }` on success, `{ ok: false, reason }` on failure
   */
  async testCredentials(subdomain: string, clientId: string, clientSecret: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    try {
      await this.mintToken(subdomain, clientId, clientSecret);
      return { ok: true };
    } catch (err) {
      // Redact the secret AND any Basic/Bearer header value from the message.
      const safeMsg = redactOneloginSecret(err, clientSecret);

      if (safeMsg.toLowerCase().includes('invalid onelogin subdomain')) {
        return {
          ok: false,
          reason: 'Subdomain must contain only letters, numbers, and hyphens (and cannot start or end with a hyphen). ' + 'Example: for acme.onelogin.com, enter "acme".',
        };
      }

      if (safeMsg.toLowerCase().includes('401') || safeMsg.toLowerCase().includes('403') || safeMsg.toLowerCase().includes('unauthorized') || safeMsg.toLowerCase().includes('invalid_client') || safeMsg.toLowerCase().includes('credentials are invalid')) {
        return {
          ok: false,
          reason: 'Authentication failed — verify the Subdomain, Client ID, and Client Secret are correct.',
        };
      }

      if (safeMsg.toLowerCase().includes('unable to reach') || safeMsg.toLowerCase().includes('cannot reach') || safeMsg.toLowerCase().includes('econnrefused') || safeMsg.toLowerCase().includes('enotfound')) {
        return {
          ok: false,
          reason: 'Cannot reach OneLogin at the configured subdomain — verify the subdomain.',
        };
      }

      return { ok: false, reason: safeMsg };
    }
  }
}
