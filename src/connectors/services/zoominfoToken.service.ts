import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { createSign } from 'node:crypto';

/**
 * ZoomInfo PKI / JWT JIT token minting service.
 *
 * ZoomInfo uses RS256-signed JWTs for machine-to-machine API access. There is
 * NO browser-based authorization-code flow and NO per-customer subdomain.
 * The user provides:
 *   - username   — ZoomInfo account username (non-secret, stored in instance.metadata)
 *   - clientId   — ZoomInfo API client ID (non-secret, stored in instance.metadata)
 *   - privateKey — RSA private key in PEM format (sensitive, stored in Vault)
 *
 * Auth flow:
 *   1. Build a short-lived JWT signed RS256 with the user's PEM private key.
 *      Claims: { aud: "enterprise_api", iss: "kineticflux", username, client_id, iat, exp }
 *   2. POST {} to https://api.zoominfo.com/authenticate with
 *      Authorization: Bearer {clientJWT}
 *   3. The response { jwt } is the actual ZoomInfo access token (~60 min lifetime).
 *
 * Fixed authentication endpoint: https://api.zoominfo.com/authenticate
 * Fixed API base: https://api.zoominfo.com
 * NO per-customer subdomain — NO SSRF guard needed.
 *
 * Tokens are minted JIT on every resolve — NEVER persisted in Vault.
 * Vault stores only `{ privateKey }`. Instance metadata stores `{ username, clientId }`.
 *
 * Security: privateKey is consumed directly by node:crypto.createSign — it is never
 * stored in a named variable that could be serialised, and is never included in any
 * log message or thrown error message.
 */
@Injectable()
export class ZoominfoTokenService {
  private readonly logger = new Logger(ZoominfoTokenService.name);

  private static readonly AUTH_URL = 'https://api.zoominfo.com/authenticate';

  /**
   * Build the RS256-signed client JWT for ZoomInfo PKI authentication.
   *
   * SECURITY: privateKey flows directly into node:crypto.createSign — never
   * assigned to a log-visible variable.
   */
  private buildClientJwt(
    username: string,
    clientId: string,
    privateKey: string,
  ): string {
    const now = Math.floor(Date.now() / 1000);
    const iat = now - 60; // 60 s clock-skew tolerance
    const exp = now + (5 * 60) - 60; // ~4 min validity

    const header = { typ: 'JWT', alg: 'RS256' };
    const payload = {
      aud: 'enterprise_api',
      iss: 'kineticflux',
      username,
      client_id: clientId,
      iat,
      exp,
    };

    const b64url = (obj: object): string =>
      Buffer.from(JSON.stringify(obj)).toString('base64url');

    const signingInput = `${b64url(header)}.${b64url(payload)}`;

    // Key material flows directly into createSign — never stored in a var.
    const signer = createSign('RSA-SHA256');
    signer.update(signingInput);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-argument
    const signature = signer.sign(privateKey, 'base64url');

    return `${signingInput}.${signature}`;
  }

  /**
   * Mint a fresh ZoomInfo access token via PKI / JWT authentication.
   *
   * @param username   ZoomInfo account username
   * @param clientId   ZoomInfo API client ID
   * @param privateKey PEM-encoded RSA private key (never logged)
   * @returns The minted access token string (~60 min lifetime)
   * @throws BadRequestException on auth failure, signing failure, or network error
   */
  async mintToken(
    username: string,
    clientId: string,
    privateKey: string,
  ): Promise<string> {
    this.logger.log('Minting ZoomInfo PKI access token');

    let clientJwt: string;
    try {
      clientJwt = this.buildClientJwt(username, clientId, privateKey);
    } catch (err) {
      // Signing failure — most likely a malformed PEM key. Never include key material.
      throw new BadRequestException(
        `ZoomInfo: failed to sign the authentication JWT — verify the RSA private key is a valid unencrypted PEM. ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    let resp: Response;
    try {
      resp = await fetch(ZoominfoTokenService.AUTH_URL, {
        method: 'POST',
        headers: {
          // clientJwt is the signed RS256 JWT — NOT the private key.
          Authorization: `Bearer ${clientJwt}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: '{}',
      });
    } catch (err) {
      // Network error — log the URL without credentials
      this.logger.warn(
        `ZoominfoTokenService: network error calling ${ZoominfoTokenService.AUTH_URL}`,
      );
      throw new BadRequestException(
        `Unable to reach ZoomInfo authentication endpoint: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    let body: Record<string, unknown> = {};
    try {
      body = (await resp.json()) as Record<string, unknown>;
    } catch {
      // Non-JSON response — leave body empty
    }

    if (!resp.ok) {
      const message = typeof body.message === 'string' ? body.message : undefined;

      if (resp.status === 401 || resp.status === 403) {
        throw new BadRequestException(
          `ZoomInfo PKI credentials are invalid — verify that the username, client ID, and RSA private key are correct and that the public key is registered in the ZoomInfo Developers portal.` +
            (message ? ` (${message})` : ''),
        );
      }

      throw new BadRequestException(
        `ZoomInfo authentication endpoint returned HTTP ${resp.status}` +
          (message ? `: ${message}` : ''),
      );
    }

    if (typeof body.jwt !== 'string' || !body.jwt) {
      const message = typeof body.message === 'string' ? body.message : undefined;
      throw new BadRequestException(
        `ZoomInfo authentication response missing jwt field${message ? `: ${message}` : ''}`,
      );
    }

    return body.jwt;
  }
}
