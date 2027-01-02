import { createHash, hkdfSync } from 'node:crypto';
import { fetchNoRedirect } from '../../shared/network/fetchNoRedirect.js';
import { BadRequestException, Inject, Injectable, Logger } from '@nestjs/common';
import { Redis } from 'ioredis';
import { aesGcmDecrypt, aesGcmEncrypt, packAesGcm, unpackAesGcm } from '../../orgVault/utils/aesGcm.util.js';
import { TOKEN_EXPIRY_SAFETY_MS } from '../internal/credentials/helpers.js';
import { mintErrorForStatus, TransientMintError } from '../internal/mintErrorClassifier.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';

/**
 * Zoho OAuth Self-Client token service.
 *
 * Mints Zoho access tokens via the Self-Client refresh-token grant:
 *   POST https://accounts.zoho.{dc}/oauth/v2/token
 *   grant_type=refresh_token&client_id=...&client_secret=...&refresh_token=...
 *
 * Tokens are valid ~1 hour (expires_in: ~3600s). The minted token is cached in
 * Redis under the instance and a hash of the credentials it was minted with, so that
 * other credentials never get it (svc-032-05), until 20 minutes before it expires: a
 * run keeps a token for up to 15 minutes (svc-041-02).
 *
 * The Zoho token endpoint URL is derived from a CLOSED dataCenter enum
 * (DATA_CENTER_HOSTS) and is NEVER interpolated
 * from user-supplied free text. No SSRF guard is needed here.
 *
 * SECURITY:
 *  - refreshToken and clientSecret are NEVER logged.
 *  - The minted accessToken is cached but NEVER returned in error messages.
 *  - Zoho error responses (error body field) are logged server-side only, not
 *    forwarded verbatim to the caller (XC-secrets-F2 parity).
 */
@Injectable()
export class ZohoTokenService {
  private readonly logger = new Logger(ZohoTokenService.name);

  /**
   * Valid Zoho data-center → accounts hostname mapping.
   * CLOSED enum — adding a new entry here and to the runner credential schema
   * is the only supported way to add a new Zoho DC.
   */
  static readonly DATA_CENTER_HOSTS: Readonly<Record<string, string>> = {
    com: 'accounts.zoho.com',
    eu: 'accounts.zoho.eu',
    in: 'accounts.zoho.in',
    'com.au': 'accounts.zoho.com.au',
    jp: 'accounts.zoho.jp',
    ca: 'accounts.zohocloud.ca',
    sa: 'accounts.zoho.sa',
  };

  constructor(
    @Inject(IB_REDIS_CLIENT)
    private readonly redis: Redis,
  ) {}

  /**
   * Build the Zoho token endpoint URL from the dataCenter field value.
   * Returns undefined if the dataCenter value is not a recognised key
   * (callers should throw BadRequestException in that case).
   */
  tokenEndpoint(dataCenter: string): string | undefined {
    const host = ZohoTokenService.DATA_CENTER_HOSTS[dataCenter];
    return host ? `https://${host}/oauth/v2/token` : undefined;
  }

  /**
   * Mint (or return a cached) Zoho access token.
   *
   * @param connectorInstanceId  Used as the Redis cache key suffix.
   * @param clientId             Non-secret OAuth client ID (from metadata).
   * @param clientSecret         Secret OAuth client secret (from Vault, never logged).
   * @param refreshToken         Long-lived refresh token (from Vault, never logged).
   * @param dataCenter           Closed enum value (com/eu/in/com.au/jp/ca/sa).
   *
   * @returns { accessToken, apiDomain? } — the short-lived access token and the
   *   optional per-account Zoho API domain returned by the token endpoint.
   *
   * Throws `BadRequestException` on:
   *  - Unknown dataCenter value.
   *  - Zoho error body (invalid_code, invalid_client, etc.) → non-retry-able auth error.
   *  - HTTP 4xx from Zoho token endpoint.
   *
   * Throws `TransientMintError` when Zoho cannot be reached or fails itself.
   */
  async mintAndCache(connectorInstanceId: string, clientId: string, clientSecret: string, refreshToken: string, dataCenter: string): Promise<{ accessToken: string; apiDomain?: string }> {
    const tokenUrl = this.tokenEndpoint(dataCenter);
    if (!tokenUrl) {
      throw new BadRequestException(`Zoho ConnectorInstance ${connectorInstanceId}: unknown dataCenter "${dataCenter}" — must be one of: ${Object.keys(ZohoTokenService.DATA_CENTER_HOSTS).join(', ')}`);
    }

    // Cache check — avoid minting a new token if a valid one exists.
    const credentials = createHash('sha256')
      .update(JSON.stringify([clientId, clientSecret, refreshToken, dataCenter]))
      .digest('hex');
    const cacheKey = `zoho:token:${connectorInstanceId}:${credentials}`;
    // Only who has the credentials can read the token that was made with them.
    const cacheSecret = Buffer.from(hkdfSync('sha256', clientSecret + refreshToken, connectorInstanceId, 'kf-zoho-token', 32));
    try {
      const cached = await this.redis.get(cacheKey);
      if (cached) {
        const parsed = JSON.parse(aesGcmDecrypt(unpackAesGcm(cached), cacheSecret).toString('utf8')) as { accessToken?: string; apiDomain?: string };
        if (parsed.accessToken) {
          this.logger.debug(`ZohoTokenService: cache hit for connectorInstanceId=${connectorInstanceId}`);
          return { accessToken: parsed.accessToken, apiDomain: parsed.apiDomain };
        }
      }
    } catch (cacheErr) {
      // Cache failure is non-fatal — fall through and mint a fresh token.
      this.logger.warn(`ZohoTokenService: Redis read error for ${connectorInstanceId}: ${cacheErr instanceof Error ? cacheErr.message : String(cacheErr)}`);
    }

    // Cache miss — mint a fresh token.
    this.logger.debug(`ZohoTokenService: minting token for connectorInstanceId=${connectorInstanceId} dc=${dataCenter}`);

    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: clientId,
      // client_secret and refresh_token are secrets — passed in body, never in logs.
      client_secret: clientSecret,
      refresh_token: refreshToken,
    });

    let resp: Response;
    try {
      resp = await fetchNoRedirect(tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new TransientMintError(`Unable to reach Zoho accounts server (${dataCenter}) for ConnectorInstance ${connectorInstanceId}: ${msg}`);
    }

    let respBody: unknown;
    try {
      respBody = await resp.json();
    } catch {
      respBody = null;
    }

    const bodyObj = respBody != null && typeof respBody === 'object' ? (respBody as Record<string, unknown>) : {};

    if (typeof bodyObj.access_token === 'string' && bodyObj.access_token) {
      const accessToken = bodyObj.access_token;
      const apiDomain = typeof bodyObj.api_domain === 'string' ? bodyObj.api_domain : undefined;
      const expiresIn = typeof bodyObj.expires_in === 'number' && bodyObj.expires_in > 0 ? bodyObj.expires_in : 3600;
      const ttlSeconds = Math.floor(expiresIn - TOKEN_EXPIRY_SAFETY_MS / 1000);

      // Cache the minted token. Cache failure is non-fatal.
      try {
        const payload = JSON.stringify({ accessToken, ...(apiDomain !== undefined ? { apiDomain } : {}) });
        if (ttlSeconds > 0) await this.redis.set(cacheKey, packAesGcm(aesGcmEncrypt(Buffer.from(payload, 'utf8'), cacheSecret)), 'EX', ttlSeconds);
      } catch (cacheErr) {
        this.logger.warn(`ZohoTokenService: Redis write error for ${connectorInstanceId}: ${cacheErr instanceof Error ? cacheErr.message : String(cacheErr)}`);
      }

      return { accessToken, ...(apiDomain !== undefined ? { apiDomain } : {}) };
    }

    // Zoho error shapes: HTTP 200 + { error: 'invalid_code' } or HTTP 4xx + error body.
    // Log details server-side only — never forward vendor error text to the caller.
    const zohoError = typeof bodyObj.error === 'string' ? bodyObj.error : undefined;
    this.logger.warn(`ZohoTokenService: token mint failed for connectorInstanceId=${connectorInstanceId} status=${resp.status}${zohoError ? ` zohoError=${zohoError}` : ''}`);

    if (resp.status === 401 || zohoError === 'invalid_client') {
      throw new BadRequestException(`Zoho authentication failed for ConnectorInstance ${connectorInstanceId} — verify Client ID and Client Secret`);
    }

    // invalid_code / invalid_refresh_token / other error body
    if (zohoError !== undefined || resp.status === 400) {
      throw new BadRequestException(`Zoho authentication failed for ConnectorInstance ${connectorInstanceId} — verify Client ID, Client Secret, and Refresh Token`);
    }

    throw mintErrorForStatus(resp.status, `Zoho token endpoint returned HTTP ${resp.status} for ConnectorInstance ${connectorInstanceId} — check your credentials`);
  }
}
