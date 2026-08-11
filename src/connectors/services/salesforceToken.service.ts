import { Injectable, Logger } from '@nestjs/common';
import { fetchPinned, SsrfPolicyError } from '../../shared/network/fetchPinned.js';
import { TransientMintError } from '../internal/mintErrorClassifier.js';

/**
 * Salesforce JIT token-minting service (OAuth2 client_credentials grant).
 *
 * Connector depth campaign — class-1 async-mint. Salesforce's connected-app
 * client_credentials flow exchanges `consumerKey` + `consumerSecret` for a
 * short-lived session token at the tenant's OWN My Domain host:
 *
 *   POST {myDomainUrl}/services/oauth2/token
 *   Content-Type: application/x-www-form-urlencoded
 *   Body: grant_type=client_credentials&client_id=…&client_secret=…
 *   Response: { access_token, instance_url, token_type, issued_at, … }
 *
 * `instance_url` is the per-tenant REST API base and is NOT reliably equal to
 * `myDomainUrl` (an org can be served from a different instance host), so it
 * is returned alongside the token and forwarded to the runner rather than
 * derived. Same shape as SFMC's `rest_instance_url`.
 *
 * Neither value is persisted: they are minted on every credential resolve.
 * `consumerSecret` is read here and nowhere runner-ward.
 *
 * TOKEN LIFETIME vs THE RUNNER'S ENVELOPE CACHE: the runner caches a resolved
 * envelope for 15 minutes (`DEFAULT_CACHE_TTL_MS`,
 * runner/src/worker/connectorInstanceResolver.ts). A Salesforce
 * client_credentials token lives as long as the connected app's session-timeout
 * policy — default 2 hours, and 15 minutes at the configurable MINIMUM — so the
 * default comfortably outlives the cache window. An org pinned to the 15-minute
 * minimum can race it; the failure is a clean 401 from Salesforce on the next
 * passthrough call, and the fix is either raising that org's session timeout or
 * lowering the worker's `cacheTtlMs`. Do NOT paper over it with an svc-side
 * token cache — that would keep a stale token alive PAST the runner's own
 * expiry sweep.
 *
 * SECURITY:
 *  - `myDomainUrl` is tenant-supplied and lands in the request HOST, so it is
 *    checked against the same `*.salesforce.com` HTTPS allowlist the runner's
 *    `validateMyDomainUrl` uses (runner/src/connectors/salesforce/_shared.ts)
 *    BEFORE any egress, and then dialled through `fetchPinned` (single DNS
 *    resolution + IP pinning, closing the validate→connect TOCTOU window).
 *  - `redirect: 'manual'` — the form body carries `client_secret`, and a 3xx
 *    would otherwise replay it at a redirect target. Token endpoints never
 *    legitimately redirect; fail closed on any 3xx.
 *  - `consumerSecret` and the minted token are never logged and never
 *    interpolated into a thrown message.
 */
@Injectable()
export class SalesforceTokenService {
  private readonly logger = new Logger(SalesforceTokenService.name);

  /**
   * Hostnames that are `salesforce.com` or a subdomain of it, matched on LABEL
   * boundaries so `evilsalesforce.com` cannot pass. Applied to a PARSED
   * `URL.hostname` (already lowercased, IDN already punycoded, userinfo already
   * split off) rather than to the raw string — see `checkMyDomainUrl`.
   */
  private static readonly ALLOWED_MY_DOMAIN_HOST_PATTERN = /^([a-z0-9-]+\.)*salesforce\.com$/;

  private static readonly MINT_TIMEOUT_MS = 30_000;

  /**
   * Returns a rejection reason, or undefined when `rawUrl` is a bare HTTPS
   * Salesforce ORIGIN safe to use as a token-endpoint base.
   *
   * "Bare origin" is the load-bearing part, and the reason this validates a
   * PARSED URL rather than regex-matching the raw string. The earlier
   * string-level pattern admitted a trailing `(\/.*)?`, so
   * `https://acme.my.salesforce.com/?x=` passed and then concatenating
   * `/services/oauth2/token` produced
   * `https://acme.my.salesforce.com/?x=/services/oauth2/token` — a POST
   * carrying `client_secret` aimed at `/` with the intended path smuggled into
   * the query string. The host stayed in-allowlist so nothing leaked
   * cross-origin, but the request was silently mis-targeted and failed
   * opaquely. Rejecting any path/query/fragment/userinfo/port up front makes
   * that unrepresentable, and `mintToken` then builds from `URL.origin` rather
   * than by string surgery.
   *
   * Same rejection shape as the runner's CLASS-4 `assertDataPlaneHostFloor`
   * (basePassthrough.ts). Deliberately re-implemented locally rather than
   * imported: svc must not take a source dependency on the runner package.
   */
  private static checkMyDomainUrl(rawUrl: string): string | undefined {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return 'is not a valid URL';
    }
    if (url.protocol !== 'https:') return 'must use https://';
    if (url.username !== '' || url.password !== '') return 'must not contain userinfo (user:pass@)';
    if (!SalesforceTokenService.ALLOWED_MY_DOMAIN_HOST_PATTERN.test(url.hostname)) {
      return 'must be on a salesforce.com host (e.g. https://acme.my.salesforce.com)';
    }
    if (url.port !== '') return 'must not specify a port';
    // `new URL` normalises a bare origin to pathname '/', so '' and '/' are the
    // only non-path values reachable here.
    if (url.pathname !== '/' && url.pathname !== '') return 'must be a bare origin with no path';
    if (url.search !== '') return 'must not contain a query string';
    if (url.hash !== '') return 'must not contain a fragment';
    return undefined;
  }

  /** True when `myDomainUrl` is a bare HTTPS origin on a Salesforce host. */
  static isValidMyDomainUrl(myDomainUrl: string): boolean {
    return SalesforceTokenService.checkMyDomainUrl(myDomainUrl) === undefined;
  }

  /**
   * Mint a fresh Salesforce client_credentials access token.
   *
   * @param myDomainUrl    Tenant My Domain origin (https://…salesforce.com)
   * @param consumerKey    Connected-app consumer key (client_id)
   * @param consumerSecret Connected-app consumer secret (never logged)
   * @returns `{ accessToken, instanceUrl }` — instanceUrl is the REST API base
   * @throws TransientMintError on network/5xx (retryable), Error otherwise
   */
  async mintToken(myDomainUrl: string, consumerKey: string, consumerSecret: string): Promise<{ accessToken: string; instanceUrl: string }> {
    const reason = SalesforceTokenService.checkMyDomainUrl(myDomainUrl);
    if (reason !== undefined) {
      throw new Error(`Salesforce myDomainUrl ${reason}.`);
    }

    // Built from the PARSED origin, not by string concatenation: `checkMyDomainUrl`
    // has already rejected everything that could survive into the join.
    const tokenUrl = `${new URL(myDomainUrl).origin}/services/oauth2/token`;

    const bodyParams = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: consumerKey,
      client_secret: consumerSecret,
    });

    this.logger.debug('Minting Salesforce client_credentials access token');

    let body: Record<string, unknown>;
    let status: number;
    try {
      [body, status] = await fetchPinned(
        tokenUrl,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
          },
          body: bodyParams.toString(),
          redirect: 'manual',
          signal: AbortSignal.timeout(SalesforceTokenService.MINT_TIMEOUT_MS),
        },
        async (resp) => {
          if (resp.status >= 300 && resp.status < 400) {
            throw new Error('Salesforce token endpoint returned a redirect — token endpoints must not redirect.');
          }
          let parsed: unknown;
          try {
            parsed = await resp.json();
          } catch {
            parsed = null;
          }
          return [parsed != null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}, resp.status] as [Record<string, unknown>, number];
        },
        { field: 'myDomainUrl' },
      );
    } catch (err) {
      if (err instanceof SsrfPolicyError) {
        // Policy rejection, not an outage — permanent until the operator fixes
        // the stored URL, so it must NOT be classified transient. Safe to keep
        // as `cause`: an SsrfPolicyError is svc-authored and carries only the
        // field name and the resolved address, never credential material.
        throw new Error(`Salesforce myDomainUrl is not allowed: ${err.message}`, { cause: err });
      }
      // Network error (incl. AbortSignal.timeout firing) — log the host without
      // credentials. TransientMintError rather than relying on the message
      // regex (SVC-QUAL-004).
      this.logger.warn(`SalesforceTokenService: network error calling ${tokenUrl}`);
      throw new TransientMintError(`Unable to reach Salesforce token endpoint: ${err instanceof Error ? err.message : String(err)}`);
    }

    if (status >= 400) {
      // XC-secrets-F2: vendor error prose is logged server-side only, never
      // interpolated into the user-facing message.
      const error = typeof body.error === 'string' ? body.error : undefined;
      const errorDesc = typeof body.error_description === 'string' ? body.error_description : undefined;
      this.logger.warn(`SalesforceTokenService: HTTP ${status.toString()}${error ? ` (${error})` : ''}${errorDesc ? `: ${errorDesc}` : ''}`);

      if (status >= 500) {
        throw new TransientMintError(`Salesforce token endpoint returned HTTP ${status.toString()} — upstream error, retry.`);
      }
      throw new Error(`Salesforce token endpoint returned HTTP ${status.toString()} — verify the Consumer Key and Consumer Secret, and that the connected app has the Client Credentials flow enabled with a run-as user.`);
    }

    if (typeof body.access_token !== 'string' || !body.access_token) {
      const error = typeof body.error === 'string' ? body.error : undefined;
      this.logger.warn(`SalesforceTokenService: token response missing access_token${error ? ` (${error})` : ''}`);
      throw new Error('Salesforce token response missing access_token');
    }

    // instance_url is the REST base and is NOT derivable from myDomainUrl —
    // refuse to guess.
    if (typeof body.instance_url !== 'string' || !body.instance_url) {
      throw new Error('Salesforce token response missing instance_url — cannot determine the tenant REST API base URL');
    }
    const instanceReason = SalesforceTokenService.checkMyDomainUrl(body.instance_url);
    if (instanceReason !== undefined) {
      // The value is vendor-supplied, but it becomes the runner's base URL, so
      // it gets the same bare-origin allowlist as the operator-supplied one
      // rather than being trusted because it arrived over TLS. Salesforce
      // returns a bare origin here in practice; anything else is drift worth
      // failing on rather than normalising away.
      throw new Error(`Salesforce token response returned an instance_url that ${instanceReason}`);
    }

    return {
      accessToken: body.access_token,
      // Normalised through the parser for the same reason tokenUrl is: the
      // runner joins a user-supplied path onto this, so it must be an origin
      // with no trailing slash and nothing else to smuggle through.
      instanceUrl: new URL(body.instance_url).origin,
    };
  }
}
