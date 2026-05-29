import { Inject, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Redis } from 'ioredis';
import { Connector, ConnectorInstance, SecretRef } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';
import { MicrosoftOauthBaseService, type MicrosoftOauthResourceConfig } from './microsoftOauthBase.service.js';

const M365_SCOPES = [
  'Mail.ReadWrite',
  'Mail.Send',
  'ChannelMessage.Send',
  'Team.ReadBasic.All',
  'Channel.ReadBasic.All',
  'Files.ReadWrite.All',
  'Sites.ReadWrite.All',
  'offline_access',
].join(' ');

const M365_RESOURCE: MicrosoftOauthResourceConfig = {
  vendor: 'm365',
  displayName: 'Microsoft 365',
  statePrefix: 'microsoft',
  exchangeFailedErrorCode: 'MICROSOFT_OAUTH_EXCHANGE_FAILED',
  notSeededErrorCode: 'M365_CONNECTOR_NOT_SEEDED',
  notConfiguredErrorCode: 'MICROSOFT_OAUTH_NOT_CONFIGURED',
};

/**
 * Handles Microsoft 365 OAuth2 authorization-code grant.
 *
 * Authorization URL: https://login.microsoftonline.com/{tenantId}/oauth2/v2.0/authorize
 * Token URL: https://login.microsoftonline.com/{tenantId}/oauth2/v2.0/token
 *
 * State nonces stored in Redis under `kf:oauth:microsoft:state:` for single-use
 * enforcement (anti-replay). Uses the `common` tenant endpoint when no
 * tenant-specific flow is needed (allows any Microsoft account to connect).
 *
 * Env vars required:
 *   MICROSOFT_OAUTH_CLIENT_ID
 *   MICROSOFT_OAUTH_CLIENT_SECRET
 *   MICROSOFT_OAUTH_STATE_SECRET
 *   MICROSOFT_OAUTH_REDIRECT_URI
 *
 * Optional:
 *   MICROSOFT_OAUTH_TENANT_ID  — locks the flow to a specific AAD tenant.
 *                                Omit to use 'common' (any Microsoft account).
 */
@Injectable()
export class MicrosoftOauthService extends MicrosoftOauthBaseService {
  protected readonly resource = M365_RESOURCE;

  constructor(
    @InjectRepository(Connector, 'read') connectorRead: Repository<Connector>,
    @InjectRepository(ConnectorInstance) instanceWrite: Repository<ConnectorInstance>,
    @InjectRepository(SecretRef, 'read') secretRefRead: Repository<SecretRef>,
    secretRefService: SecretRefService,
    events: KFEventEmitterV2,
    @Inject(IB_REDIS_CLIENT) redis: Redis,
  ) {
    super(connectorRead, instanceWrite, secretRefRead, secretRefService, events, redis);
  }

  /**
   * Mints an HMAC-signed state token and builds the Microsoft authorize URL.
   */
  buildAuthorizeUrl(organizationId: string, userId: string): string {
    return this.buildAuthorizeUrlForState(this.makeBaseStatePayload(organizationId, userId));
  }

  protected redirectUri(): string | undefined {
    return this.envOr('MICROSOFT_OAUTH_REDIRECT_URI');
  }

  protected buildScope(): string {
    return M365_SCOPES;
  }
}
