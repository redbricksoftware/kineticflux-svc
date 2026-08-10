import { BadRequestException, Injectable, Logger } from '@nestjs/common';

/** Fixed Square hosts, keyed by environment. Closed map — no user string ever reaches a hostname. */
const SQUARE_API_BASE: Readonly<Record<'production' | 'sandbox', string>> = {
  production: 'https://connect.squareup.com',
  sandbox: 'https://connect.squareupsandbox.com',
};

export type SquareEnvironment = 'production' | 'sandbox';

/** Resolve the Square API root for an environment (defaults to production). */
export function squareApiBase(environment: string | undefined): string {
  return environment === 'sandbox' ? SQUARE_API_BASE.sandbox : SQUARE_API_BASE.production;
}

/**
 * The dated Square API version svc pins on its own calls (token exchange,
 * locations discovery). Kept in step with the runner's `SQUARE_API_VERSION`.
 */
export const SQUARE_API_VERSION = '2026-07-15';

/**
 * Result of a Square token grant (authorization-code or refresh).
 *
 * - `accessToken` — 30-day bearer token handed to the runner.
 * - `refreshToken` — multi-use and non-expiring for the code flow. Square
 *   normally echoes the same value; the input is used as the fallback when the
 *   response omits it.
 * - `expiresInSec` — derived from the response's `expires_at` (an RFC 3339
 *   timestamp, NOT a duration — Square differs from every other vendor here).
 * - `merchantId` — present on the authorization-code response, which is why
 *   Square needs no separate identity-discovery call for it.
 */
export interface SquareTokenResult {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresInSec: number;
  readonly merchantId: string | undefined;
}

interface SquareTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_at?: string;
  merchant_id?: string;
  errors?: { category?: string; code?: string; detail?: string }[];
}

/** Square access tokens live 30 days; used when `expires_at` is missing or unparseable. */
const SQUARE_DEFAULT_EXPIRY_SEC = 30 * 24 * 60 * 60;

/**
 * Square OAuth2 token service — authorization-code exchange and refresh.
 *
 * Both grants run INSIDE svc so the deployment's `clientSecret` and the
 * per-instance `refreshToken` never leave svc; the runner receives only the
 * `accessToken` (the Microsoft/Zoom/Jira svc-mints-only invariant).
 *
 * Square's `/oauth2/token` endpoint takes a JSON body (not form-encoded) and
 * carries `client_id` + `client_secret` in it — the confidential-client shape.
 * PKCE is for public clients and is deliberately not used: it would downgrade
 * the refresh token to single-use with a 90-day expiry for no benefit here.
 *
 * SECURITY: clientSecret / refreshToken / accessToken are never logged. Token
 * endpoint hosts come from the closed `SQUARE_API_BASE` map, so there is no
 * SSRF surface. Vendor `detail` text is logged server-side only and never
 * interpolated into a user-facing message (XC-secrets-F2).
 */
@Injectable()
export class SquareTokenService {
  private readonly logger = new Logger(SquareTokenService.name);

  /** Exchange an authorization code for the initial token pair. */
  exchangeCode(opts: { environment: SquareEnvironment; clientId: string; clientSecret: string; code: string; redirectUri: string }): Promise<SquareTokenResult> {
    const { environment, clientId, clientSecret, code, redirectUri } = opts;
    return this.tokenGrant(
      environment,
      {
        grant_type: 'authorization_code',
        client_id: clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: redirectUri,
      },
      { clientSecret, refreshToken: undefined },
    );
  }

  /** Exchange the refresh token for a fresh access token. */
  refresh(opts: { environment: SquareEnvironment; clientId: string; clientSecret: string; refreshToken: string }): Promise<SquareTokenResult> {
    const { environment, clientId, clientSecret, refreshToken } = opts;
    return this.tokenGrant(
      environment,
      {
        grant_type: 'refresh_token',
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
      },
      { clientSecret, refreshToken },
    );
  }

  /**
   * Fetch the seller's locations. Used once, right after the code exchange, to
   * record a primary `locationId` — several Square endpoints require one and
   * the quick-pay payment-link shape cannot be built without it.
   *
   * Returns an empty list rather than throwing when the seller has no
   * locations: a brand-new account legitimately has none, and that should not
   * block the connection from being created.
   */
  async listLocations(environment: SquareEnvironment, accessToken: string): Promise<{ id: string; name: string | null }[]> {
    const url = `${squareApiBase(environment)}/v2/locations`;

    let resp: Response;
    try {
      resp = await fetch(url, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/json',
          'Square-Version': SQUARE_API_VERSION,
        },
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new BadRequestException(`Unable to reach the Square API: ${msg}`);
    }

    if (!resp.ok) {
      this.logger.warn(`SquareTokenService: GET /v2/locations returned HTTP ${resp.status}`);
      throw new BadRequestException(`Square returned an error (${resp.status}) while reading the account's locations.`);
    }

    let body: unknown;
    try {
      body = await resp.json();
    } catch {
      body = null;
    }

    const locations = body != null && typeof body === 'object' && Array.isArray((body as { locations?: unknown }).locations) ? ((body as { locations: unknown[] }).locations as Record<string, unknown>[]) : [];

    return locations.filter((l): l is Record<string, unknown> => typeof l?.id === 'string' && l.id !== '').map((l) => ({ id: l.id as string, name: typeof l.name === 'string' ? l.name : null }));
  }

  /**
   * Shared POST /oauth2/token driver for both grants. Kept private so the two
   * public methods above are the only entry points and neither can accidentally
   * omit the error handling / redaction below.
   *
   * `secrets` names the values to scrub out of any vendor text before it
   * reaches a log line, in case a misconfigured or hostile IdP echoes them.
   */
  private async tokenGrant(environment: SquareEnvironment, payload: Record<string, string>, secrets: { clientSecret: string; refreshToken: string | undefined }): Promise<SquareTokenResult> {
    const url = `${squareApiBase(environment)}/oauth2/token`;

    let resp: Response;
    try {
      resp = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'Square-Version': SQUARE_API_VERSION,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // "Unable to reach …" is the phrase `isTransientMintError` classifies as
      // transient, which is what turns a momentary IdP blip into a retryable
      // 503 rather than a permanent 400 on the resolve path.
      throw new BadRequestException(`Unable to reach the Square token endpoint: ${msg}`);
    }

    let body: unknown;
    try {
      body = await resp.json();
    } catch {
      body = null;
    }

    if (!resp.ok) {
      const errors = (body as SquareTokenResponse | null)?.errors;
      const rawDesc = Array.isArray(errors) && errors.length > 0 ? errors.map((e) => e.detail ?? e.code ?? '').join('; ') : `HTTP ${resp.status}`;
      let errorDesc = rawDesc;
      if (secrets.clientSecret) errorDesc = errorDesc.split(secrets.clientSecret).join('[redacted]');
      if (secrets.refreshToken) errorDesc = errorDesc.split(secrets.refreshToken).join('[redacted]');
      this.logger.warn(`SquareTokenService: token endpoint returned HTTP ${resp.status}: ${errorDesc}`);
      if (resp.status === 400 || resp.status === 401) {
        throw new BadRequestException('Square token grant failed — the connection must be re-authorized.');
      }
      throw new BadRequestException(`Square token endpoint returned an error (${resp.status}) — verify the connection and try again.`);
    }

    const tokenBody = body as SquareTokenResponse;
    if (typeof tokenBody?.access_token !== 'string' || !tokenBody.access_token) {
      throw new BadRequestException('Square token response did not include an access_token');
    }

    const refreshToken = typeof tokenBody.refresh_token === 'string' && tokenBody.refresh_token ? tokenBody.refresh_token : secrets.refreshToken;
    if (!refreshToken) {
      throw new BadRequestException('Square token response did not include a refresh_token');
    }

    return {
      accessToken: tokenBody.access_token,
      refreshToken,
      expiresInSec: parseSquareExpiresAt(tokenBody.expires_at),
      merchantId: typeof tokenBody.merchant_id === 'string' && tokenBody.merchant_id ? tokenBody.merchant_id : undefined,
    };
  }
}

/**
 * Square reports token expiry as `expires_at`, an RFC 3339 TIMESTAMP — not the
 * `expires_in` DURATION every other vendor sends. Converting here keeps the
 * `GustoRefreshResult`-shaped contract uniform across token services so the
 * materialisers all compute `accessTokenExpiresAt` the same way.
 *
 * Exported for unit testing.
 */
export function parseSquareExpiresAt(expiresAt: string | undefined): number {
  if (!expiresAt) return SQUARE_DEFAULT_EXPIRY_SEC;
  const parsed = Date.parse(expiresAt);
  if (!Number.isFinite(parsed)) return SQUARE_DEFAULT_EXPIRY_SEC;
  const seconds = Math.floor((parsed - Date.now()) / 1000);
  // A non-positive remaining lifetime means the clock is skewed or Square
  // returned something odd; fall back rather than persisting an already-expired
  // marker that would force a refresh on literally every resolve.
  return seconds > 0 ? seconds : SQUARE_DEFAULT_EXPIRY_SEC;
}
