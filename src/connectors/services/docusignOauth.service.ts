import { BadRequestException, Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { fetchNoRedirect } from '../../shared/network/fetchNoRedirect.js';
import { InjectRepository } from '@nestjs/typeorm';
import type { Redis } from 'ioredis';
import { Connector, ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { reissueOAuthSecretAndUpsertInstance } from './reissueOAuthInstance.util.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';
import { AuthCodeOauthBaseService } from './authCodeOauthBase.service.js';
import { oauthExpiresInSec } from './oauthRefreshToken.service.js';
import { docusignApiAddress } from '../utils/docusignApiAddress.util.js';

export type DocusignEnvironment = 'production' | 'demo';

const AUTH_HOST: Readonly<Record<DocusignEnvironment, string>> = {
  production: 'https://account.docusign.com',
  demo: 'https://account-d.docusign.com',
};

/** `signature`: the eSignature REST API. `extended`: each renewal gives a refresh token with a full lifetime of about 30 days. */
const SCOPES = 'signature extended';

interface DocusignAccount {
  readonly accountId: string;
  readonly accountName: string | null;
  readonly baseUrl: string;
  readonly userId: string;
}

/**
 * DocuSign's sign-in page: authorization code grant of a confidential app.
 * https://developers.docusign.com/platform/auth/confidential-authcode-get-token/
 *
 * Our app at DocuSign belongs to one environment (its secret and its redirect addresses do), so the
 * environment is a setting of the deployment. It is kept on the connection, whose tokens are renewed there.
 * Developer accounts exist in `demo` only.
 *
 * Env vars required:
 *   DOCUSIGN_OAUTH_CLIENT_ID     — integration key
 *   DOCUSIGN_OAUTH_CLIENT_SECRET — secret key
 *   DOCUSIGN_OAUTH_STATE_SECRET  — HMAC key for the state (or the shared OAUTH_STATE_SECRET)
 *   DOCUSIGN_OAUTH_REDIRECT_URI  — {svc}/connectors/docusign/oauth/callback, as registered at DocuSign
 * Optional: DOCUSIGN_ENVIRONMENT — `demo`; everything else is production.
 */
@Injectable()
export class DocusignOauthService extends AuthCodeOauthBaseService {
  protected readonly statePrefix = 'docusign';
  protected readonly stateSecretEnvVar = 'DOCUSIGN_OAUTH_STATE_SECRET';

  constructor(
    @InjectRepository(Connector, 'read')
    private readonly connectorRead: Repository<Connector>,
    private readonly secretRefService: SecretRefService,
    private readonly events: KFEventEmitterV2,
    @Inject(IB_REDIS_CLIENT) private readonly redis: Redis,
  ) {
    super();
  }

  protected claimStateNonce(key: string, ttlSeconds: number): Promise<string | null> {
    return this.redis.set(key, '1', 'EX', ttlSeconds, 'NX');
  }

  private environment(): DocusignEnvironment {
    return this.envOr('DOCUSIGN_ENVIRONMENT') === 'demo' ? 'demo' : 'production';
  }

  isConfigured(): boolean {
    return Boolean(this.envOr('DOCUSIGN_OAUTH_CLIENT_ID') && this.envOr('DOCUSIGN_OAUTH_CLIENT_SECRET') && this.envOr('DOCUSIGN_OAUTH_STATE_SECRET') && this.envOr('DOCUSIGN_OAUTH_REDIRECT_URI'));
  }

  buildAuthorizeUrl(organizationId: string, userId: string, connectorInstanceId?: string): string {
    this.requireConfigured();
    const params = new URLSearchParams({
      response_type: 'code',
      scope: SCOPES,
      client_id: this.envOr('DOCUSIGN_OAUTH_CLIENT_ID')!,
      redirect_uri: this.envOr('DOCUSIGN_OAUTH_REDIRECT_URI')!,
      state: this.mintState({ organizationId, userId, connectorInstanceId }),
    });
    return `${AUTH_HOST[this.environment()]}/oauth/auth?${params.toString().replaceAll('+', '%20')}`;
  }

  /** Verifies the state, exchanges the code, looks up the account and stores the connection. */
  async completeCallback(code: string, state: string): Promise<{ connectorInstanceId: string }> {
    this.requireConfigured();
    const payload = await this.verifyState(state);
    const environment = this.environment();

    // Before the request: the token is never valid for longer than this says.
    const askedAt = Date.now();
    const tokens = await this.ask(`${AUTH_HOST[environment]}/oauth/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        Authorization: `Basic ${Buffer.from(`${this.envOr('DOCUSIGN_OAUTH_CLIENT_ID')}:${this.envOr('DOCUSIGN_OAUTH_CLIENT_SECRET')}`).toString('base64')}`,
      },
      body: new URLSearchParams({ grant_type: 'authorization_code', code }).toString(),
    });
    const { access_token: accessToken, refresh_token: refreshToken, expires_in: expiresIn } = tokens;
    if (typeof accessToken !== 'string' || !accessToken || typeof refreshToken !== 'string' || !refreshToken) {
      throw new BadRequestException({ code: 'DOCUSIGN_OAUTH_NO_TOKENS', message: 'DocuSign did not return both an access token and a refresh token. Try connecting again.' });
    }

    const { accountId, accountName, baseUrl, userId } = this.accountOf(await this.ask(`${AUTH_HOST[environment]}/oauth/userinfo`, { headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' } }));

    const connector = await this.connectorRead.findOne({ where: { vendor: 'docusign' } });
    if (!connector) throw new BadRequestException({ code: 'DOCUSIGN_CONNECTOR_NOT_SEEDED' });

    // A token acts as one user in the account, so each of them is a connection of its own.
    const saved = await reissueOAuthSecretAndUpsertInstance(
      { secretRefService: this.secretRefService, events: this.events },
      {
        organizationId: payload.organizationId,
        userId: payload.userId,
        renews: payload.connectorInstanceId,
        connectorId: connector.connectorId,
        account: { id: `${environment}/${accountId}/${userId}`, storedAs: { environment, accountId, userId } },
        secretName: `DocuSign OAuth — ${environment}/${accountId}/${userId}`,
        secretValue: JSON.stringify({ accessToken, refreshToken, accessTokenExpiresAt: askedAt + oauthExpiresInSec('docusign', expiresIn) * 1000 }),
        instanceName: `DocuSign — ${accountName ?? accountId}`,
        authType: ConnectorAuthTypeENUM.DOCUSIGN_OAUTH2,
        metadata: { environment, accountId, baseUrl, userId, accountName },
        eventSource: 'docusign-oauth',
      },
    );
    return { connectorInstanceId: saved.connectorInstanceId };
  }

  /** The user's default account. https://developers.docusign.com/platform/auth/reference/user-info/ */
  private accountOf(info: Record<string, unknown>): DocusignAccount {
    const accounts = Array.isArray(info.accounts) ? (info.accounts as (Record<string, unknown> | null)[]) : [];
    const account = accounts.find((a) => a?.is_default === true) ?? (accounts.length === 1 ? accounts[0] : undefined);
    if (typeof info.sub !== 'string' || !info.sub || typeof account?.account_id !== 'string' || !account.account_id) {
      throw new BadRequestException({ code: 'DOCUSIGN_OAUTH_NO_ACCOUNT', message: 'DocuSign reported no default account for this user. Set one in DocuSign and connect again.' });
    }
    const baseUrl = docusignApiAddress(account.base_uri);
    if (!baseUrl) {
      this.logger.error('DocuSign userinfo named an API address that is not one of DocuSign');
      throw new BadRequestException({ code: 'DOCUSIGN_OAUTH_BAD_BASE_URI', message: 'DocuSign named an address for this account that is not known to belong to DocuSign.' });
    }
    return { accountId: account.account_id, accountName: typeof account.account_name === 'string' && account.account_name ? account.account_name : null, baseUrl, userId: info.sub };
  }

  /** Neither the code, the tokens nor the answer of DocuSign are logged or shown; of an error only the status and the RFC 6749 code. */
  private async ask(url: string, init: RequestInit): Promise<Record<string, unknown>> {
    const what = new URL(url).pathname;
    let resp: Response;
    try {
      resp = await fetchNoRedirect(url, { ...init, signal: AbortSignal.timeout(30_000) });
    } catch (err) {
      this.logger.warn(`DocuSign ${what} could not be reached: ${err instanceof Error ? err.name : 'unknown'}`);
      throw new BadRequestException({ code: 'DOCUSIGN_OAUTH_UNREACHABLE', message: 'Unable to reach DocuSign. Try connecting again.' });
    }
    const answer: unknown = await resp.json().catch(() => null);
    const body = answer !== null && typeof answer === 'object' ? (answer as Record<string, unknown>) : {};
    if (!resp.ok) {
      const code = typeof body.error === 'string' && /^[a-z_]{1,40}$/.test(body.error) ? body.error : 'no error code';
      this.logger.warn(`DocuSign ${what} returned HTTP ${resp.status} (${code})`);
      throw new BadRequestException({ code: 'DOCUSIGN_OAUTH_FAILED', message: `DocuSign refused the sign-in (HTTP ${resp.status}). Try connecting again.` });
    }
    return body;
  }

  private requireConfigured(): void {
    if (!this.isConfigured()) {
      throw new ServiceUnavailableException({
        code: 'DOCUSIGN_OAUTH_NOT_CONFIGURED',
        message: 'This deployment has not configured the sign-in with DocuSign. Set DOCUSIGN_OAUTH_CLIENT_ID, DOCUSIGN_OAUTH_CLIENT_SECRET, DOCUSIGN_OAUTH_STATE_SECRET, and DOCUSIGN_OAUTH_REDIRECT_URI.',
      });
    }
  }
}
