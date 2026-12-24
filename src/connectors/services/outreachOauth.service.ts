import { BadRequestException, Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Redis } from 'ioredis';
import { Connector, ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { fetchNoRedirect } from '../../shared/network/fetchNoRedirect.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';
import { AuthCodeOauthBaseService } from './authCodeOauthBase.service.js';
import { oauthExpiresInSec } from './oauthRefreshToken.service.js';
import { reissueOAuthSecretAndUpsertInstance } from './reissueOAuthInstance.util.js';

const TOKEN_URL = 'https://api.outreach.io/oauth/token';

/**
 * What the typed steps read, and what the API request step needs to change records and to put a prospect
 * into a sequence. The OAuth app must have all of them. A name is the plural of the resource, and `all`
 * includes `read`: https://developers.outreach.io/api/getting-started
 */
export const OUTREACH_SCOPES = ['accounts.all', 'prospects.all', 'sequences.read', 'sequenceStates.all', 'mailboxes.read', 'users.read'];

interface OutreachTokenResponse {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  scope?: unknown;
}

/**
 * Outreach's sign-in (authorization code). An access token lasts two hours, a refresh token 14 days, and each
 * renewal gives a new one. One that no run uses is renewed in time by SignInRenewalSchedule (D125).
 * https://developers.outreach.io/api/oauth, https://developers.outreach.io/api/getting-started
 *
 * The connection has the type API_KEY, as one with a pasted token: the steps ask for that type, and get
 * `accessToken` either way. The refresh token in the secret says that svc renews it (outreach.credentials.ts).
 *
 * OUTREACH_OAUTH_CLIENT_ID, _CLIENT_SECRET, _REDIRECT_URI and _STATE_SECRET must be set.
 */
@Injectable()
export class OutreachOauthService extends AuthCodeOauthBaseService {
  protected readonly statePrefix = 'outreach';
  protected readonly stateSecretEnvVar = 'OUTREACH_OAUTH_STATE_SECRET';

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

  isConfigured(): boolean {
    return Boolean(this.envOr('OUTREACH_OAUTH_CLIENT_ID') && this.envOr('OUTREACH_OAUTH_CLIENT_SECRET') && this.envOr('OUTREACH_OAUTH_STATE_SECRET') && this.envOr('OUTREACH_OAUTH_REDIRECT_URI'));
  }

  buildAuthorizeUrl(organizationId: string, userId: string, connectorInstanceId?: string): string {
    this.requireConfigured();
    const params = new URLSearchParams({
      client_id: this.envOr('OUTREACH_OAUTH_CLIENT_ID')!,
      redirect_uri: this.envOr('OUTREACH_OAUTH_REDIRECT_URI')!,
      response_type: 'code',
      scope: OUTREACH_SCOPES.join(' '),
      state: this.mintState({ organizationId, userId, connectorInstanceId }),
    });
    return `https://api.outreach.io/oauth/authorize?${params.toString()}`;
  }

  async completeCallback(code: string, state: string): Promise<{ connectorInstanceId: string }> {
    this.requireConfigured();
    const { organizationId, userId, connectorInstanceId } = await this.verifyState(state);
    const tokens = await this.exchangeCode(code);
    const account = this.accountOf(tokens.accessToken);

    const connector = await this.connectorRead.findOne({ where: { vendor: 'outreach' } });
    if (!connector) throw new BadRequestException({ code: 'OUTREACH_CONNECTOR_NOT_SEEDED' });

    const saved = await reissueOAuthSecretAndUpsertInstance(
      { secretRefService: this.secretRefService, events: this.events },
      {
        organizationId,
        userId,
        renews: connectorInstanceId,
        connectorId: connector.connectorId,
        account: { id: account.id },
        secretName: `Outreach OAuth — ${account.id}`,
        secretValue: JSON.stringify({ accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, accessTokenExpiresAt: Date.now() + tokens.expiresInSec * 1000 }),
        instanceName: `Outreach — ${account.label}`,
        authType: ConnectorAuthTypeENUM.API_KEY,
        metadata: { grantedScopes: tokens.scopes },
        eventSource: 'outreach-oauth',
      },
    );
    return { connectorInstanceId: saved.connectorInstanceId };
  }

  private async exchangeCode(code: string): Promise<{ accessToken: string; refreshToken: string; expiresInSec: number; scopes: string[] }> {
    const resp = await fetchNoRedirect(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: this.envOr('OUTREACH_OAUTH_REDIRECT_URI')!,
        client_id: this.envOr('OUTREACH_OAUTH_CLIENT_ID')!,
        client_secret: this.envOr('OUTREACH_OAUTH_CLIENT_SECRET')!,
      }).toString(),
      signal: AbortSignal.timeout(30_000),
    });
    const answer = ((await resp.json().catch(() => null)) ?? {}) as OutreachTokenResponse;
    const { access_token: accessToken, refresh_token: refreshToken, expires_in: expiresIn, scope } = answer;
    if (!resp.ok || typeof accessToken !== 'string' || !accessToken || typeof refreshToken !== 'string' || !refreshToken) {
      this.logger.warn(`Outreach's token endpoint answered HTTP ${resp.status} without both tokens`);
      throw new BadRequestException({ code: 'OUTREACH_OAUTH_EXCHANGE_FAILED', message: 'The sign-in at Outreach could not be completed. Try connecting again.' });
    }
    return { accessToken, refreshToken, expiresInSec: oauthExpiresInSec('outreach', expiresIn), scopes: typeof scope === 'string' ? scope.split(/\s+/).filter(Boolean) : [] };
  }

  /**
   * Who signed in, from the claims of the access token (a JWT), which came from Outreach itself over TLS.
   * Outreach does not document the claims; github.com/ekohe/omniauth-outreach reads these two. The number of a
   * user may be the same in two Outreach organizations, so the email address is part of the id: after a change
   * of address the next sign-in makes a new connection, and never takes over that of somebody else.
   */
  private accountOf(accessToken: string): { id: string; label: string } {
    const claims = claimsOf(accessToken);
    const { org_user_id: userId, sub } = claims;
    if ((typeof userId === 'number' || (typeof userId === 'string' && userId)) && typeof sub === 'string' && sub) {
      return { id: `${userId}:${sub.toLowerCase()}`, label: sub };
    }
    this.logger.warn(`Outreach's access token does not say who signed in. Its claims: ${Object.keys(claims).join(', ') || 'none'}`);
    throw new BadRequestException({ code: 'OUTREACH_OAUTH_NO_ACCOUNT_ID', message: 'Outreach did not say which account was connected. Contact support.' });
  }

  private requireConfigured(): void {
    if (this.isConfigured()) return;
    throw new ServiceUnavailableException({
      code: 'OUTREACH_OAUTH_NOT_CONFIGURED',
      message: 'This deployment has not configured Outreach OAuth. Set OUTREACH_OAUTH_CLIENT_ID, OUTREACH_OAUTH_CLIENT_SECRET, OUTREACH_OAUTH_STATE_SECRET, and OUTREACH_OAUTH_REDIRECT_URI.',
    });
  }
}

function claimsOf(jwt: string): Record<string, unknown> {
  try {
    return (JSON.parse(Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString('utf8')) ?? {}) as Record<string, unknown>;
  } catch {
    return {};
  }
}
