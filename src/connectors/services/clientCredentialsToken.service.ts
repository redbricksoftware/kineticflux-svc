import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { fetchPinned, SsrfPolicyError } from '../../shared/network/fetchPinned.js';
import { TransientMintError } from '../internal/mintErrorClassifier.js';
import { readTokenAnswer } from '../internal/tokenAnswer.js';

/** Vendors that give a token for the ID and the secret of an app: the client_credentials grant of RFC 6749. */
export type ClientCredentialsVendor = 'helpscout' | 'zuora' | 'greenhouse';

const VENDORS: Readonly<Record<ClientCredentialsVendor, { label: string; path: string; keys: string; lifetimeSeconds: number; keysInHeader?: true }>> = {
  // https://developer.helpscout.com/mailbox-api/overview/authentication/: 2 days.
  helpscout: { label: 'Help Scout', path: '/v2/oauth2/token', keys: 'the App ID and the App Secret', lifetimeSeconds: 172_800 },
  // https://developer.zuora.com/v1-api-reference/api/oauth/createtoken: about an hour.
  zuora: { label: 'Zuora', path: '/oauth/token', keys: 'the Client ID, the Client Secret and the Base URL', lifetimeSeconds: 3600 },
  // https://harvestdocs.greenhouse.io/docs/authentication.md: the keys as HTTP Basic. An hour in the example of its reference.
  greenhouse: { label: 'Greenhouse', path: '/token', keys: 'the Client ID, the Client Secret and the User ID', lifetimeSeconds: 3600, keysInHeader: true },
};
const MAX_ANSWER_BYTES = 64 * 1024;

export interface ClientCredentialsToken {
  readonly accessToken: string;
  readonly expiresAt: Date;
}

/**
 * Gets an access token for the app of a customer at one of these vendors.
 *
 * The user enters the address of the Zuora tenant. So it is resolved once and checked, and no redirect
 * is followed: it could take the secret to another host. Neither the keys nor the token are logged, nor
 * anything that the vendor answers.
 */
@Injectable()
export class ClientCredentialsTokenService {
  private readonly logger = new Logger(ClientCredentialsTokenService.name);

  /** `actAs`: the user of the vendor for whom the token is, where the vendor has that. */
  async mintToken(vendor: ClientCredentialsVendor, baseUrl: string, clientId: string, clientSecret: string, actAs?: string): Promise<ClientCredentialsToken> {
    const { label, path, keys, lifetimeSeconds, keysInHeader } = VENDORS[vendor];
    // Before the request: the token is never valid for longer than this says.
    const askedAt = Date.now();
    const form = new URLSearchParams({ grant_type: 'client_credentials', ...(keysInHeader ? {} : { client_id: clientId, client_secret: clientSecret }), ...(actAs ? { sub: actAs } : {}) });
    const auth: Record<string, string> = keysInHeader ? { Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}` } : {};
    const { status, body } = await this.ask(label, `${baseUrl.replace(/(?<!\/)\/+$/, '')}${path}`, form, auth);

    if (status === 429 || status >= 500) throw new TransientMintError(`${label} token endpoint returned HTTP ${status}. Try again shortly.`);
    if (status === 400 || status === 401) throw new Error(`${label} refused the keys. Check ${keys}.`);
    if (status !== 200) throw new Error(`${label} token endpoint returned HTTP ${status}. Check ${keys}.`);

    const { access_token: accessToken, expires_in: seconds } = (body ?? {}) as { access_token?: unknown; expires_in?: unknown };
    if (typeof accessToken !== 'string' || !accessToken) throw new Error(`${label} returned no access token. Check ${keys}.`);
    const lifetime = typeof seconds === 'number' && seconds > 0 && seconds <= lifetimeSeconds ? seconds : lifetimeSeconds;
    return { accessToken, expiresAt: new Date(askedAt + lifetime * 1000) };
  }

  private async ask(label: string, url: string, form: URLSearchParams, auth: Record<string, string>): Promise<{ status: number; body: unknown }> {
    try {
      return await fetchPinned(
        url,
        { method: 'POST', redirect: 'manual', headers: { ...auth, 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: form.toString() },
        async (resp) => ({ status: resp.status, body: resp.status === 200 ? await readTokenAnswer(resp) : null }),
        { field: 'baseUrl', maxResponseBytes: MAX_ANSWER_BYTES },
      );
    } catch (e) {
      if (e instanceof SsrfPolicyError || e instanceof BadRequestException) throw e;
      this.logger.warn(`${label} token request failed: ${e instanceof Error ? e.name : 'unknown'}`);
      throw new TransientMintError(`Unable to reach the ${label} token endpoint.`);
    }
  }
}
