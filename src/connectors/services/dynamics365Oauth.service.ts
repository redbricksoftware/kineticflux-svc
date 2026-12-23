import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Redis } from 'ioredis';
import { Connector } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';
import { MicrosoftOauthBaseService, type MicrosoftOauthResourceConfig, type MicrosoftOauthStatePayload } from './microsoftOauthBase.service.js';

/**
 * Extended state payload carries the per-org dataverseUrl through the OAuth
 * round-trip. Dataverse tokens are environment-scoped, so the URL controls
 * both the scope at the authorize/token endpoint AND the API base URL at
 * runtime.
 */
interface Dynamics365StatePayload extends MicrosoftOauthStatePayload {
  dataverseUrl: string;
}

const DYNAMICS365_RESOURCE: MicrosoftOauthResourceConfig = {
  vendor: 'dynamics365',
  displayName: 'Microsoft Dynamics 365',
  statePrefix: 'dynamics365',
  exchangeFailedErrorCode: 'DYNAMICS365_OAUTH_EXCHANGE_FAILED',
  notSeededErrorCode: 'DYNAMICS365_CONNECTOR_NOT_SEEDED',
  notConfiguredErrorCode: 'DYNAMICS365_OAUTH_NOT_CONFIGURED',
};

/**
 * Not all of dynamics.com: names under cloud.dynamics.com are virtual machines of
 * customers, and this host gets the token. The runner has the same rule. (runner-226-04)
 */
const DATAVERSE_URL_REGEX = /^https:\/\/[a-z0-9_-]+(\.api)?\.crm\d*\.dynamics\.com$/i;

/**
 * Normalise a user-supplied Dataverse URL: drop trailing slashes and any
 * /api/data/v9.x suffix the user might have pasted.
 */
function normaliseDataverseUrl(input: string): string {
  let url = input.trim().replace(/\/+$/, '');
  url = url.replace(/\/api\/data\/v[0-9.]+$/, '');
  return url;
}

/**
 * Handles Dynamics 365 (Dataverse) OAuth2 authorization-code grant.
 *
 * Differs from M365 / Power BI in two ways:
 *   1. The scope is per-org: `${dataverseUrl}/.default`. Each Dataverse
 *      environment has its own audience claim.
 *   2. The /start endpoint accepts the user's dataverseUrl. It travels
 *      through state (HMAC-signed) so it's tamper-proof.
 *
 * Reuses the same Azure AD app credentials as M365 / Power BI
 * (MICROSOFT_OAUTH_CLIENT_ID/SECRET/STATE_SECRET); the app must have
 * delegated permissions for `Dynamics CRM > user_impersonation`.
 *
 * Env vars:
 *   MICROSOFT_OAUTH_CLIENT_ID / _SECRET / _STATE_SECRET (shared)
 *   MICROSOFT_OAUTH_DYNAMICS365_REDIRECT_URI (preferred per-vendor callback)
 *   fallback: MICROSOFT_OAUTH_REDIRECT_URI
 */
@Injectable()
export class Dynamics365OauthService extends MicrosoftOauthBaseService<Dynamics365StatePayload> {
  protected readonly resource = DYNAMICS365_RESOURCE;

  constructor(@InjectRepository(Connector, 'read') connectorRead: Repository<Connector>, secretRefService: SecretRefService, events: KFEventEmitterV2, @Inject(IB_REDIS_CLIENT) redis: Redis) {
    super(connectorRead, secretRefService, events, redis);
  }

  /**
   * Build the authorize URL for a Dynamics 365 environment. Validates the URL
   * format upfront so a malformed input surfaces a clean 400 before the
   * Microsoft redirect.
   */
  buildAuthorizeUrl(organizationId: string, userId: string, dataverseUrl: string): string {
    const normalised = this.validateAndNormaliseDataverseUrl(dataverseUrl);

    const base = this.makeBaseStatePayload(organizationId, userId);
    const state: Dynamics365StatePayload = { ...base, dataverseUrl: normalised };
    return this.buildAuthorizeUrlForState(state);
  }

  protected redirectUri(): string | undefined {
    return this.envOr('MICROSOFT_OAUTH_DYNAMICS365_REDIRECT_URI') ?? this.envOr('MICROSOFT_OAUTH_REDIRECT_URI');
  }

  protected buildScope(state: Dynamics365StatePayload): string {
    return `${state.dataverseUrl}/.default openid offline_access`;
  }

  /**
   * Persist dataverseUrl as ConnectorInstance metadata so the runner-side
   * client can read it when resolving the credential envelope.
   */
  /** One user can connect several Dataverse environments; each is a connection of its own. */
  protected override accountId(idToken: string | undefined, state: Dynamics365StatePayload): string {
    return `${state.dataverseUrl.toLowerCase()} ${super.accountId(idToken, state)}`;
  }

  protected getExtraMetadata(state: Dynamics365StatePayload): Record<string, unknown> {
    return { dataverseUrl: state.dataverseUrl };
  }

  private validateAndNormaliseDataverseUrl(input: string | undefined): string {
    if (typeof input !== 'string' || !input.trim()) {
      throw new BadRequestException({ code: 'DYNAMICS365_DATAVERSE_URL_REQUIRED', message: 'dataverseUrl is required' });
    }
    const normalised = normaliseDataverseUrl(input);
    if (!DATAVERSE_URL_REGEX.test(normalised)) {
      throw new BadRequestException({
        code: 'DYNAMICS365_DATAVERSE_URL_INVALID',
        message: 'dataverseUrl must be the https URL of a Dataverse environment, such as https://yourorg.crm.dynamics.com',
      });
    }
    return normalised;
  }
}
