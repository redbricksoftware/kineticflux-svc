import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { fetchPinned, SsrfPolicyError } from '../../shared/network/fetchPinned.js';
import { TransientMintError } from '../internal/mintErrorClassifier.js';
import { readTokenAnswer } from '../internal/tokenAnswer.js';

/** How long a token is valid, for an answer that does not say it: 10 minutes. */
const LIFETIME_SECONDS = 600;
const MAX_ANSWER_BYTES = 64 * 1024;

export interface ShopwareToken {
  readonly accessToken: string;
  readonly expiresAt: Date;
}

/**
 * Gets an access token for an integration of the Admin API of Shopware (client_credentials):
 * `POST {baseUrl}/api/oauth/token`, with the keys in a JSON body.
 * https://github.com/shopware/admin-api-reference/blob/main/docs/concepts/authentication-authorisation.md
 *
 * The user enters the address of the store. So it is resolved once and checked, and no redirect is
 * followed: it could take the secret to another host. Neither the keys nor the token are logged, nor
 * anything that the store answers.
 */
@Injectable()
export class ShopwareTokenService {
  private readonly logger = new Logger(ShopwareTokenService.name);

  async mintToken(baseUrl: string, accessKey: string, secretKey: string): Promise<ShopwareToken> {
    // As in the runner, which calls {baseUrl}/api with the token.
    const url = `${baseUrl.replace(/(?<!\/)\/+$/, '')}/api/oauth/token`;
    // Before the request: the token is never valid for longer than this says.
    const askedAt = Date.now();
    const { status, body } = await this.ask(url, { grant_type: 'client_credentials', client_id: accessKey, client_secret: secretKey });

    if (status === 429 || status >= 500) throw new TransientMintError(`Shopware token endpoint returned HTTP ${status}. Try again shortly.`);
    if (status >= 300 && status < 400) throw new Error('The store redirects to another address. Enter the Store URL that it redirects to.');
    if (status === 400 || status === 401) throw new Error('Shopware refused the keys. Check the Access Key ID and the Secret Access Key of the integration.');
    if (status !== 200) throw new Error(`Shopware token endpoint returned HTTP ${status}. Check the Store URL.`);

    const { access_token: accessToken, expires_in: seconds } = (body ?? {}) as { access_token?: unknown; expires_in?: unknown };
    if (typeof accessToken !== 'string' || !accessToken) throw new Error('Shopware returned no access token. Check the Store URL.');
    const lifetime = typeof seconds === 'number' && seconds > 0 && seconds <= 86_400 ? seconds : LIFETIME_SECONDS;
    return { accessToken, expiresAt: new Date(askedAt + lifetime * 1000) };
  }

  private async ask(url: string, body: Record<string, string>): Promise<{ status: number; body: unknown }> {
    try {
      return await fetchPinned(
        url,
        { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) },
        async (resp) => ({ status: resp.status, body: resp.status === 200 ? await readTokenAnswer(resp) : null }),
        { field: 'baseUrl', maxResponseBytes: MAX_ANSWER_BYTES },
      );
    } catch (e) {
      if (e instanceof SsrfPolicyError || e instanceof BadRequestException) throw e;
      this.logger.warn(`Shopware token request failed: ${e instanceof Error ? e.name : 'unknown'}`);
      throw new TransientMintError('Unable to reach the Shopware store. Check the Store URL and whether the store is online.');
    }
  }
}
