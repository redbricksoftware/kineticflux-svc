import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { assertPublicUrlAsync } from '@kineticflux/shared-dto/network';

interface ClientCredentialsResponse {
  access_token?: string;
  error?: string;
  error_description?: string;
}

/**
 * generic_http (BYO) OAuth2 client-credentials token service.
 *
 * Mints an access token against the user-supplied `tokenUrl` so the
 * long-lived `clientSecret` never leaves svc — the runner receives only the
 * short-lived bearer token. Previously the runner's HTTP Request component
 * minted the token itself (with the forwarded `clientSecret` + `tokenUrl`);
 * that secret no longer crosses the svc→runner boundary.
 *
 * SECURITY:
 *  - `tokenUrl` is user-controlled, so it is SSRF-guarded with the
 *    DNS-resolving `assertPublicUrlAsync` (blocks loopback / RFC-1918 /
 *    link-local / metadata targets in every env) BEFORE the request fires —
 *    the same guard the runner applied (`assertPublicUrl`) and svc's
 *    save-time `enforceSchemaRegisteredUrlSsrfGuard`.
 *  - `clientSecret` and the minted token are never logged. The credentials are
 *    only placed in the form body, never in a named variable that could be
 *    captured by a logger.
 */
@Injectable()
export class GenericHttpTokenService {
  private readonly logger = new Logger(GenericHttpTokenService.name);

  async mintClientCredentials(opts: { clientId: string; clientSecret: string; tokenUrl: string; scopes?: string }): Promise<string> {
    const { clientId, clientSecret, tokenUrl, scopes } = opts;

    // SSRF guard the user-supplied token endpoint before any network egress.
    await assertPublicUrlAsync(tokenUrl, 'tokenUrl');

    const bodyParams = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret,
    });
    if (scopes) bodyParams.set('scope', scopes);

    this.logger.debug(`Minting generic_http client_credentials token (clientId=${clientId})`);

    let resp: Response;
    try {
      resp = await fetch(tokenUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: bodyParams.toString(),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new BadRequestException(`Unable to reach the OAuth2 token endpoint: ${msg}`);
    }

    let body: unknown;
    try {
      body = await resp.json();
    } catch {
      body = null;
    }

    if (!resp.ok) {
      const rawDesc = body != null && typeof body === 'object' && 'error_description' in (body as Record<string, unknown>) ? String((body as Record<string, unknown>).error_description) : `HTTP ${resp.status}`;
      // Redact the submitted clientSecret in case a misconfigured/hostile IdP
      // echoes it back in error_description (secrev SEV-L). The message is
      // returned to the runner-facing resolve call.
      const errorDesc = clientSecret ? rawDesc.split(clientSecret).join('[redacted]') : rawDesc;
      if (resp.status === 401 || resp.status === 400) {
        throw new BadRequestException(`OAuth2 client_credentials grant was rejected — verify the client ID, client secret, and scopes. Error: ${errorDesc}`);
      }
      throw new BadRequestException(`OAuth2 token endpoint returned an error (${resp.status}): ${errorDesc}`);
    }

    const tokenBody = body as ClientCredentialsResponse;
    if (typeof tokenBody?.access_token !== 'string' || !tokenBody.access_token) {
      throw new BadRequestException('OAuth2 token response did not include an access_token');
    }

    return tokenBody.access_token;
  }
}
