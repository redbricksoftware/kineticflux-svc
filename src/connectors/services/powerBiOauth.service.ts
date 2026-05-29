import { Inject, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Redis } from 'ioredis';
import { Connector, ConnectorInstance, SecretRef } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';
import { MicrosoftOauthBaseService, type MicrosoftOauthResourceConfig } from './microsoftOauthBase.service.js';

const POWER_BI_SCOPES = [
  'https://analysis.windows.net/powerbi/api/.default',
  'offline_access',
].join(' ');

const POWER_BI_RESOURCE: MicrosoftOauthResourceConfig = {
  vendor: 'power-bi',
  displayName: 'Power BI',
  statePrefix: 'power-bi',
  exchangeFailedErrorCode: 'POWER_BI_OAUTH_EXCHANGE_FAILED',
  notSeededErrorCode: 'POWER_BI_CONNECTOR_NOT_SEEDED',
  notConfiguredErrorCode: 'POWER_BI_OAUTH_NOT_CONFIGURED',
};

/**
 * Handles Power BI OAuth2 authorization-code grant.
 *
 * Reuses the same Azure AD app credentials as `MicrosoftOauthService`
 * (MICROSOFT_OAUTH_CLIENT_ID/SECRET/STATE_SECRET) but requests a Power BI
 * audience token. The Azure AD app must have API permissions for Power BI
 * Service granted in addition to Microsoft Graph.
 *
 * Optional:
 *   MICROSOFT_OAUTH_POWER_BI_REDIRECT_URI — preferred per-vendor callback URL.
 *     Falls back to MICROSOFT_OAUTH_REDIRECT_URI for single-redirect deployments.
 */
@Injectable()
export class PowerBiOauthService extends MicrosoftOauthBaseService {
  protected readonly resource = POWER_BI_RESOURCE;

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

  buildAuthorizeUrl(organizationId: string, userId: string): string {
    return this.buildAuthorizeUrlForState(this.makeBaseStatePayload(organizationId, userId));
  }

  protected redirectUri(): string | undefined {
    return this.envOr('MICROSOFT_OAUTH_POWER_BI_REDIRECT_URI') ?? this.envOr('MICROSOFT_OAUTH_REDIRECT_URI');
  }

  protected buildScope(): string {
    return POWER_BI_SCOPES;
  }
}
