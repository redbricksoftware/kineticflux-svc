import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { fetchNoRedirect } from '../../shared/network/fetchNoRedirect.js';
import { mintErrorForStatus, TransientMintError } from '../internal/mintErrorClassifier.js';

/**
 * PayPal client-credentials token service.
 *
 * Mints PayPal access tokens via HTTP Basic auth (clientId:clientSecret)
 * against the PayPal OAuth2 token endpoint. Tokens are valid for ~9 hours
 * (expires_in: 32400) but are NOT cached here — every call mints a fresh token.
 * This is intentional: the runner also mints JIT on every flow run, and svc only
 * needs this for validate (save) and resolve (flow run pre-flight).
 *
 * SECURITY: clientSecret is never logged. The Authorization header is built
 * inline and the credential is only referred to as `clientSecret` in this file.
 */
@Injectable()
export class PaypalTokenService {
  private readonly logger = new Logger(PaypalTokenService.name);

  private tokenUrl(environment: 'sandbox' | 'live'): string {
    return environment === 'live' ? 'https://api-m.paypal.com/v1/oauth2/token' : 'https://api-m.sandbox.paypal.com/v1/oauth2/token';
  }

  /**
   * Mint a PayPal client_credentials access token.
   *
   * Throws `BadRequestException` with a user-readable message on 401 (invalid
   * credentials). Throws `BadRequestException` for network errors and unexpected
   * 5xx responses.
   *
   * @param environment  'sandbox' or 'live'
   * @param clientId     PayPal application client ID
   * @param clientSecret PayPal application client secret (never logged)
   */
  async mintToken(environment: 'sandbox' | 'live', clientId: string, clientSecret: string): Promise<string> {
    const url = this.tokenUrl(environment);
    // Authorization header is built inline — the credential string is not stored
    // in a named variable that could be captured in a stack trace or log.
    const authHeader = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`;

    this.logger.debug(`Minting PayPal token for environment=${environment}`);

    let resp: Response;
    try {
      resp = await fetchNoRedirect(url, {
        method: 'POST',
        headers: {
          Authorization: authHeader,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: 'grant_type=client_credentials',
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new TransientMintError(`Unable to reach PayPal token endpoint (${environment}): ${msg}`);
    }

    let body: unknown;
    try {
      body = await resp.json();
    } catch {
      body = null;
    }

    if (!resp.ok) {
      // Log vendor error_description server-side only (XC-secrets-F2: never
      // interpolate attacker-influenceable provider text into user-facing errors).
      const bodyObj = body != null && typeof body === 'object' ? (body as Record<string, unknown>) : {};
      const errorDesc = typeof bodyObj.error_description === 'string' ? bodyObj.error_description : undefined;
      const errorCode = typeof bodyObj.error === 'string' ? bodyObj.error : undefined;
      this.logger.warn(`PaypalTokenService: HTTP ${resp.status}${errorCode ? ` (${errorCode})` : ''}${errorDesc ? `: ${errorDesc}` : ''} for environment=${environment}`);

      if (resp.status === 401) {
        throw new BadRequestException(`PayPal credentials are invalid — verify that the client ID and client secret match the "${environment}" environment.`);
      }
      throw mintErrorForStatus(resp.status, `PayPal token endpoint returned an error (${resp.status}) — check your credentials and try again.`);
    }

    const tokenBody = body as Record<string, unknown>;
    if (typeof tokenBody?.access_token !== 'string' || !tokenBody.access_token) {
      throw new BadRequestException('PayPal token response did not include an access_token');
    }

    return tokenBody.access_token;
  }
}
