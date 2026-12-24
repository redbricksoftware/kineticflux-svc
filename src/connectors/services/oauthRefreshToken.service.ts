import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { fetchNoRedirect } from '../../shared/network/fetchNoRedirect.js';
import { mintErrorForStatus, TransientMintError } from '../internal/mintErrorClassifier.js';

/** Vendors whose refresh grant is the plain RFC 6749 one at a fixed URL. */
export type OauthRefreshVendor = 'airtable' | 'linear' | 'docusign' | 'docusign-demo' | 'ringcentral' | 'ringcentral-sandbox' | 'adroll' | 'outreach' | 'pinterest' | 'linkedin';

interface RefreshEndpoint {
  readonly label: string;
  readonly url: string;
  /** Where the vendor wants the client secret. */
  readonly clientAuth: 'basic' | 'body';
  /** Used when the answer has no `expires_in`. */
  readonly defaultExpirySec: number;
  /** The vendor may leave out the refresh token when the one that was sent goes on working. */
  readonly mayKeepRefreshToken?: true;
}

// https://developers.ringcentral.com/guide/authentication/refresh-tokens: 1 hour; "a new refresh token is usually generated".
const RINGCENTRAL = { label: 'RingCentral', clientAuth: 'basic', defaultExpirySec: 60 * 60, mayKeepRefreshToken: true } as const;

const REFRESH_ENDPOINTS: Readonly<Record<OauthRefreshVendor, RefreshEndpoint>> = {
  // https://airtable.com/developers/web/api/oauth-reference: Basic is required for a client with a secret; 60 minutes.
  airtable: { label: 'Airtable', url: 'https://airtable.com/oauth2/v1/token', clientAuth: 'basic', defaultExpirySec: 60 * 60 },
  // https://linear.app/developers/oauth-2-0-authentication: 24 hours.
  linear: { label: 'Linear', url: 'https://api.linear.app/oauth/token', clientAuth: 'body', defaultExpirySec: 24 * 60 * 60 },
  // https://developers.docusign.com/platform/auth/confidential-authcode-get-token/: 8 hours. Developer accounts have a host of their own.
  docusign: { label: 'DocuSign', url: 'https://account.docusign.com/oauth/token', clientAuth: 'basic', defaultExpirySec: 8 * 60 * 60 },
  'docusign-demo': { label: 'DocuSign', url: 'https://account-d.docusign.com/oauth/token', clientAuth: 'basic', defaultExpirySec: 8 * 60 * 60 },
  ringcentral: { ...RINGCENTRAL, url: 'https://platform.ringcentral.com/restapi/oauth/token' },
  'ringcentral-sandbox': { ...RINGCENTRAL, url: 'https://platform.devtest.ringcentral.com/restapi/oauth/token' },
  // https://apidocs.nextroll.com/guides/oauth.html: 24 hours; the refresh token ends when it is used.
  adroll: { label: 'AdRoll', url: 'https://services.adroll.com/auth/token', clientAuth: 'body', defaultExpirySec: 24 * 60 * 60 },
  // https://developers.outreach.io/api/oauth: 2 hours. A new one at most every 60 seconds for a user, otherwise 429.
  outreach: { label: 'Outreach', url: 'https://api.outreach.io/oauth/token', clientAuth: 'body', defaultExpirySec: 2 * 60 * 60 },
  // https://developers.pinterest.com/docs/getting-started/set-up-authentication-and-authorization/: 30 days. Older apps can have a refresh token that stays the same.
  pinterest: { label: 'Pinterest', url: 'https://api.pinterest.com/v5/oauth/token', clientAuth: 'basic', defaultExpirySec: 30 * 24 * 60 * 60, mayKeepRefreshToken: true },
  // https://learn.microsoft.com/en-us/linkedin/shared/authentication/programmatic-refresh-tokens: 60 days; the refresh token ends a year after the sign-in, however often it is used.
  linkedin: { label: 'LinkedIn', url: 'https://www.linkedin.com/oauth/v2/accessToken', clientAuth: 'body', defaultExpirySec: 60 * 24 * 60 * 60, mayKeepRefreshToken: true },
};

export interface OauthRefreshResult {
  readonly accessToken: string;
  /** Replaces the one that was sent. The vendors rotate it on every refresh, so it must be stored. */
  readonly refreshToken: string;
  readonly expiresInSec: number;
}

/** `expires_in` as seconds, or the vendor's documented lifetime when it is missing. */
export function oauthExpiresInSec(vendor: OauthRefreshVendor, expiresIn: unknown): number {
  return typeof expiresIn === 'number' && expiresIn > 0 ? expiresIn : REFRESH_ENDPOINTS[vendor].defaultExpirySec;
}

/**
 * Redeems a refresh token inside svc, so that the client secret and the refresh token
 * never reach the runner. Tokens, secrets and the vendor's error text are never logged
 * or returned; of an error only the HTTP status and the RFC 6749 error code are kept.
 */
@Injectable()
export class OauthRefreshTokenService {
  private readonly logger = new Logger(OauthRefreshTokenService.name);

  async refresh(vendor: OauthRefreshVendor, opts: { clientId: string; clientSecret: string; refreshToken: string }): Promise<OauthRefreshResult> {
    const { label, url, clientAuth, mayKeepRefreshToken } = REFRESH_ENDPOINTS[vendor];
    const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: opts.refreshToken });
    const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
    if (clientAuth === 'basic') {
      headers.Authorization = `Basic ${Buffer.from(`${opts.clientId}:${opts.clientSecret}`).toString('base64')}`;
    } else {
      body.set('client_id', opts.clientId);
      body.set('client_secret', opts.clientSecret);
    }

    let resp: Response;
    try {
      // No redirect: it would take the refresh token and the client secret to another address.
      resp = await fetchNoRedirect(url, { method: 'POST', headers, body: body.toString(), signal: AbortSignal.timeout(30_000) });
    } catch (err) {
      throw new TransientMintError(`Unable to reach the ${label} token endpoint: ${err instanceof Error ? err.name : 'network error'}`);
    }

    const answer = ((await resp.json().catch(() => null)) ?? {}) as Record<string, unknown>;
    if (!resp.ok) {
      const code = typeof answer.error === 'string' && /^[a-z_]{1,40}$/.test(answer.error) ? answer.error : 'no error code';
      this.logger.warn(`${label} token refresh returned HTTP ${resp.status} (${code})`);
      // 409 is Airtable's answer to a refresh right after another one: the stored token is new by the next try.
      if (resp.status >= 500 || resp.status === 429 || resp.status === 409) {
        throw new TransientMintError(`${label} token endpoint returned HTTP ${resp.status}`);
      }
      throw mintErrorForStatus(resp.status, `${label} refused to renew the access token — reconnect this connection.`, answer);
    }

    const refreshToken = answer.refresh_token ?? (mayKeepRefreshToken ? opts.refreshToken : undefined);
    if (typeof answer.access_token !== 'string' || !answer.access_token || typeof refreshToken !== 'string' || !refreshToken) {
      throw new BadRequestException(`${label} renewed the access token without returning both tokens — reconnect this connection.`);
    }
    return { accessToken: answer.access_token, refreshToken, expiresInSec: oauthExpiresInSec(vendor, answer.expires_in) };
  }
}
