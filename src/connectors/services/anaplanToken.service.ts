import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { fetchNoRedirect } from '../../shared/network/fetchNoRedirect.js';

/**
 * Anaplan Basic-auth JIT token minting service.
 *
 * Anaplan authenticates via an HTTP Basic request to obtain a short-lived
 * AnaplanAuthToken. The user provides:
 *   - username — Anaplan account email (non-secret, stored in instance.metadata)
 *   - password — Anaplan account password (sensitive, stored in Vault)
 *
 * Token endpoint:
 *   POST https://auth.anaplan.com/token/authenticate
 *   Authorization: Basic base64(username:password)
 *   (empty body — Anaplan auth ignores any body)
 *
 * On success, the response body contains:
 *   { tokenInfo: { tokenValue: "...", expiresAt: <ms epoch>, ... } }
 *
 * Tokens are minted JIT on every resolve — NEVER persisted in Vault.
 * Vault stores only `{ password }`. Instance metadata stores `{ username }`.
 *
 * Security: password is consumed inline to build the Authorization header —
 * it is never stored in a named variable that could be serialised or logged.
 * The logger ONLY logs the username (non-secret) and the fixed endpoint URL.
 */
@Injectable()
export class AnaplanTokenService {
  private readonly logger = new Logger(AnaplanTokenService.name);

  private static readonly AUTH_URL = 'https://auth.anaplan.com/token/authenticate';

  /**
   * Mint an Anaplan AnaplanAuthToken.
   *
   * @param username  Anaplan account email (non-secret — safe to log)
   * @param password  Anaplan account password (sensitive — NEVER logged)
   * @returns The minted tokenValue string (AnaplanAuthToken)
   * @throws BadRequestException on auth failure, network error, or unexpected response shape
   */
  async mintToken(username: string, password: string): Promise<string> {
    this.logger.debug(`Minting Anaplan token for username=${username}`);

    let resp: Response;
    try {
      // password is consumed inline — it is never assigned to a named variable
      // that could be captured in a stack trace or log statement.
      resp = await fetchNoRedirect(AnaplanTokenService.AUTH_URL, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      // Network error — log the URL without credentials
      this.logger.warn(`AnaplanTokenService: network error calling ${AnaplanTokenService.AUTH_URL}`);
      throw new BadRequestException(`Unable to reach Anaplan authentication endpoint: ${err instanceof Error ? err.message : String(err)}`);
    }

    let body: Record<string, unknown> = {};
    try {
      body = (await resp.json()) as Record<string, unknown>;
    } catch {
      // Non-JSON response — leave body empty
    }

    if (!resp.ok) {
      // Extract a user-facing error message from the response body.
      // Anaplan returns { status: { code, message } } on error — never include
      // the password in error messages.
      const statusBlock = body.status != null && typeof body.status === 'object' ? (body.status as Record<string, unknown>) : {};
      const statusMsg = typeof statusBlock.message === 'string' ? statusBlock.message : undefined;

      if (resp.status === 401) {
        throw new BadRequestException(`Anaplan credentials are invalid — verify the username and password are correct.` + (statusMsg ? ` Anaplan error: ${statusMsg}` : ''));
      }

      throw new BadRequestException(`Anaplan authentication endpoint returned HTTP ${resp.status}` + (statusMsg ? `: ${statusMsg}` : ''));
    }

    // Extract tokenValue from { tokenInfo: { tokenValue, expiresAt, ... } }
    const tokenInfo = body.tokenInfo != null && typeof body.tokenInfo === 'object' ? (body.tokenInfo as Record<string, unknown>) : {};
    const tokenValue = tokenInfo.tokenValue;

    if (typeof tokenValue !== 'string' || !tokenValue) {
      throw new BadRequestException('Anaplan authentication response did not include a tokenValue — ' + 'verify the account has API access enabled.');
    }

    return tokenValue;
  }
}
