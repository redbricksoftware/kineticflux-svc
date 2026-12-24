import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { DnsUnavailableError, fetchPinned, SsrfPolicyError } from '../../shared/network/fetchPinned.js';
import { mintErrorForStatus, TransientMintError } from '../internal/mintErrorClassifier.js';
import { MAX_TOKEN_ANSWER_BYTES, readTokenText } from '../internal/tokenAnswer.js';

/** For a server that names no end of its tokens in earnest; it also keeps the date within what a Date can hold. */
const MAX_LIFETIME_SECONDS = 365 * 24 * 3600;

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
 *    the same guard the runner applied (`assertPublicUrl`) and the svc SSRF
 *    guard that runs at egress (resolveCredentialsEnvelope →
 *    CredentialSsrfGuardService; CONNSAVE-SSRF).
 *  - `clientSecret` and the minted token are never logged. The credentials are
 *    only placed in the form body, never in a named variable that could be
 *    captured by a logger.
 */
@Injectable()
export class GenericHttpTokenService {
  private readonly logger = new Logger(GenericHttpTokenService.name);

  async mintClientCredentials(opts: { clientId: string; clientSecret: string; tokenUrl: string; scopes?: string }): Promise<{ accessToken: string; expiresAt?: Date }> {
    const { clientId, clientSecret, tokenUrl, scopes } = opts;

    const bodyParams = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret,
    });
    if (scopes) bodyParams.set('scope', scopes);

    this.logger.debug(`Minting generic_http client_credentials token (clientId=${clientId})`);

    // XC-injection-sandbox-F2: route through fetchPinned — single DNS resolution +
    // IP pinning closes the TOCTOU window between validation and connect.
    // redirect:'manual' ensures a 3xx never forwards the client_secret to an
    // attacker-controlled redirect target. OAuth2 token endpoints never legitimately
    // redirect; fail closed on any 3xx.
    let answer: unknown;
    let status: number;
    // Before the request: the token is never valid for longer than this says.
    const askedAt = Date.now();
    try {
      [answer, status] = await fetchPinned(
        tokenUrl,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
          },
          body: bodyParams.toString(),
          redirect: 'manual',
          // SVC-PERF-007: a slow/hostile tokenUrl would otherwise stall
          // credential resolution (and the run awaiting it). Kept explicit even
          // though fetchPinned now carries its own default deadline (RES-SVC-9):
          // this states the OAuth2-endpoint budget at the call site, matching the
          // pro-service webhook.service.ts / airtableOauth.service.ts convention,
          // and composes with fetchPinned's default rather than relying on it.
          signal: AbortSignal.timeout(30_000),
        },
        async (resp) => {
          if (resp.status >= 300 && resp.status < 400) {
            // Reject 3xx — token endpoints do not redirect; a redirect here is
            // suspicious and must not follow, as it could carry client_secret to
            // an unexpected host.
            throw new BadRequestException(`The token URL answers with a redirect (${resp.status.toString()}), which a token endpoint does not do. Check the token URL.`);
          }
          // Outside of the try: an answer that breaks off is no wrong answer.
          const text = await readTokenText(resp);
          let parsed: unknown;
          try {
            parsed = JSON.parse(text);
          } catch {
            parsed = undefined;
          }
          return [parsed, resp.status] as [unknown, number];
        },
        { field: 'tokenUrl', maxResponseBytes: MAX_TOKEN_ANSWER_BYTES },
      );
    } catch (err) {
      if (err instanceof DnsUnavailableError) throw new TransientMintError('Unable to reach the OAuth2 token endpoint: its name could not be looked up just now.');
      if (err instanceof SsrfPolicyError) {
        throw new BadRequestException(`OAuth2 token endpoint URL is not allowed: ${err.message}`);
      }
      if (err instanceof BadRequestException) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      throw new TransientMintError(`Unable to reach the OAuth2 token endpoint: ${msg}`);
    }

    const body = (answer ?? {}) as Record<string, unknown>;
    if (status >= 400) {
      // XC-secrets-F2: log vendor error_description server-side; never forward to user.
      const errorDesc = typeof body.error_description === 'string' ? body.error_description : undefined;
      const errorCode = typeof body.error === 'string' ? body.error : undefined;
      this.logger.warn(`GenericHttpTokenService: HTTP ${status.toString()}${errorCode ? ` (${errorCode})` : ''}${errorDesc ? `: ${errorDesc}` : ''}`);

      if (status === 401 || status === 400) {
        throw new BadRequestException(`OAuth2 client_credentials grant was rejected — verify the client ID, client secret, and scopes.`);
      }
      if (status === 404) throw new BadRequestException('Nothing was found at the token URL (404). Check the token URL.');
      throw mintErrorForStatus(status, `OAuth2 token endpoint returned an error (${status.toString()}) — check your token URL and credentials.`);
    }

    if (answer === undefined) throw new BadRequestException('The token URL did not answer with JSON, as a token endpoint does. Check the token URL.');
    if (typeof body.access_token !== 'string' || !body.access_token) {
      throw new BadRequestException('OAuth2 token response did not include an access_token');
    }

    // Some servers send the number as text. Without one the runner keeps the token as long as other credentials.
    const seconds = Number(body.expires_in);
    return { accessToken: body.access_token, ...(seconds > 0 ? { expiresAt: new Date(askedAt + Math.min(seconds, MAX_LIFETIME_SECONDS) * 1000) } : {}) };
  }
}
