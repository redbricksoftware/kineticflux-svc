import { Injectable, Logger } from '@nestjs/common';
import { fetchNoRedirect } from '../../shared/network/fetchNoRedirect.js';
import { TransientMintError } from '../internal/mintErrorClassifier.js';

/**
 * Coupa spend-management platform JIT token minting service.
 *
 * Coupa uses server-to-server OAuth2 (client_credentials grant) with a
 * per-tenant instance subdomain that drives BOTH the token endpoint and the
 * API base URL. The user provides:
 *   - instanceName  — tenant subdomain (e.g. `acme` for acme.coupahost.com)
 *                     Non-secret, stored on instance.metadata
 *   - clientId      — OAuth2 client ID (non-secret, stored on instance.metadata)
 *   - clientSecret  — OAuth2 client secret (sensitive, stored in Vault)
 *   - scopes        — what the token may do, for other endpoints and for writing. The four
 *                     below if empty (non-secret, optional) (runner-056-07)
 *
 * Token endpoint (HTTP Basic auth, clientId:clientSecret):
 *   POST https://{instanceName}.coupahost.com/oauth2/token
 *   Body: grant_type=client_credentials&scope=core.purchase_order.read core.supplier.read core.invoice.read core.user.read
 *
 * SSRF guard: instanceName MUST match /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/i
 * before being embedded in any URL. This check runs in mintToken before any
 * fetch is attempted.
 *
 * Tokens are short-lived. They are minted JIT — never persisted in Vault.
 * Vault stores only `{ clientSecret }`; instance.metadata stores `{ instanceName, clientId }`.
 *
 * Security: clientSecret is sent via HTTP Basic auth (Authorization header) and is never
 * logged. The Authorization header is built inline and not stored in a named variable.
 */

/** Regex that validates a Coupa instance subdomain (SSRF guard). */
const COUPA_INSTANCE_RE = /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/i;

const COUPA_DEFAULT_SCOPES = 'core.purchase_order.read core.supplier.read core.invoice.read core.user.read';

@Injectable()
export class CoupaTokenService {
  private readonly logger = new Logger(CoupaTokenService.name);

  private tokenUrl(instanceName: string): string {
    return `https://${instanceName}.coupahost.com/oauth2/token`;
  }

  /**
   * Mint a fresh Coupa client_credentials access token.
   *
   * Validates instanceName against COUPA_INSTANCE_RE before building any URL
   * (SSRF guard — defense-in-depth alongside the runner's own guard).
   *
   * @param instanceName  Coupa instance subdomain (e.g. `acme`)
   * @param clientId      Coupa API client ID
   * @param clientSecret  Coupa API client secret (never logged)
   * @param scopes        Scopes separated by blanks, commas or lines; the default ones if empty
   * @returns The minted access token string
   * @throws Error on SSRF-guard failure, auth failure, network error, or unexpected response shape
   */
  async mintToken(instanceName: string, clientId: string, clientSecret: string, scopes = ''): Promise<string> {
    if (!COUPA_INSTANCE_RE.test(instanceName)) {
      throw new Error(`Invalid Coupa instance name "${instanceName.slice(0, 32)}" — must contain only letters, numbers, and hyphens (and cannot start or end with a hyphen).`);
    }

    const url = this.tokenUrl(instanceName);
    const scope =
      scopes
        .split(/[\s,]+/)
        .filter(Boolean)
        .join(' ') || COUPA_DEFAULT_SCOPES;
    this.logger.debug(`Minting Coupa token for instance=${instanceName}`);

    let resp: Response;
    try {
      resp = await fetchNoRedirect(url, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: `grant_type=client_credentials&scope=${encodeURIComponent(scope)}`,
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      this.logger.warn(`CoupaTokenService: network error calling ${url}`);
      throw new Error(`Unable to reach Coupa token endpoint: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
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
      this.logger.warn('CoupaTokenService: token endpoint returned error', { status: resp.status, error, errorDesc, instanceName });

      if (resp.status === 401 || resp.status === 403) {
        throw new Error(`Coupa credentials are invalid — verify the Instance Name, Client ID, and Client Secret are correct.`);
      }

      if (resp.status >= 500) {
        // SVC-QUAL-004: typed transient signal — this message doesn't match
        // isTransientMintError's regex sentinels, so a plain Error here was
        // misclassified as a permanent (400) failure instead of a retryable
        // (503) upstream outage.
        throw new TransientMintError(`Cannot reach Coupa at instance "${instanceName}" — verify the instance subdomain and try again.`);
      }

      throw new Error(`Coupa token endpoint returned HTTP ${resp.status} — verify your credentials and try again.`);
    }

    if (typeof body.access_token !== 'string' || !body.access_token) {
      const errorDesc = typeof body.error_description === 'string' ? body.error_description : undefined;
      const error = typeof body.error === 'string' ? body.error : undefined;
      this.logger.warn('CoupaTokenService: token response missing access_token', { error, errorDesc });
      throw new Error(`Coupa token response missing access_token`);
    }

    return body.access_token;
  }
}
