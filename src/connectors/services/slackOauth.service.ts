import { BadRequestException, Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import type { Redis } from 'ioredis';
import { Connector, ConnectorAuthTypeENUM, ConnectorInstance } from '@kineticflux/shared-dto';
import { SecretKindENUM } from '@kineticflux/shared-dto/enums/secretKind.enum';
import { DataSource, Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';
import { AuthCodeOauthBaseService } from './authCodeOauthBase.service.js';

interface SlackOAuthV2Response {
  ok: boolean;
  error?: string;
  access_token?: string;
  token_type?: string;
  scope?: string;
  bot_user_id?: string;
  app_id?: string;
  team?: { id: string; name: string };
  authed_user?: { id: string; access_token?: string };
}

const SLACK_OAUTH_AUTHORIZE_URL = 'https://slack.com/oauth/v2/authorize';
const SLACK_OAUTH_ACCESS_URL = 'https://slack.com/api/oauth.v2.access';

// Bot scopes requested at authorize time. Keep in sync with §2 of
// docs/superpowers/specs/2026-05-17-slack-oauth-design.md — adding scopes
// later requires every connected workspace to re-authorize.
const REQUESTED_BOT_SCOPES = ['chat:write', 'chat:write.public'];

@Injectable()
export class SlackOauthService extends AuthCodeOauthBaseService {
  protected readonly statePrefix = 'slack';
  protected readonly stateSecretEnvVar = 'SLACK_OAUTH_STATE_SECRET';

  constructor(
    @InjectRepository(Connector, 'read')
    private readonly connectorRead: Repository<Connector>,
    @InjectRepository(ConnectorInstance)
    private readonly instanceWrite: Repository<ConnectorInstance>,
    private readonly secretRefService: SecretRefService,
    private readonly events: KFEventEmitterV2,
    @Inject(IB_REDIS_CLIENT) private readonly redis: Redis,
    @InjectDataSource() private readonly dataSource: DataSource,
  ) {
    super();
  }

  protected claimStateNonce(key: string, ttlSeconds: number): Promise<string | null> {
    return this.redis.set(key, '1', 'EX', ttlSeconds, 'NX');
  }

  /**
   * Returns true when the deployment has the SLACK_CLIENT_ID/SECRET +
   * SLACK_OAUTH_STATE_SECRET + SLACK_OAUTH_REDIRECT_URI env vars set.
   * The web modal calls this to decide whether to show the "Connect with
   * Slack" button. See spec §3 "Feature gate".
   */
  isConfigured(): boolean {
    return Boolean(this.envOr('SLACK_CLIENT_ID') && this.envOr('SLACK_CLIENT_SECRET') && this.envOr('SLACK_OAUTH_STATE_SECRET') && this.envOr('SLACK_OAUTH_REDIRECT_URI'));
  }

  /**
   * Mints a fresh HMAC-signed state token + builds the Slack authorize URL.
   * The state binds the eventual callback to (organizationId, userId) so a
   * cross-org user can't redeem someone else's code, and to a 10-minute
   * window so a stolen state can't be replayed indefinitely.
   */
  buildAuthorizeUrl(organizationId: string, userId: string): string {
    this.requireConfigured();

    const state = this.mintState({ organizationId, userId });
    const params = new URLSearchParams({
      client_id: this.envOr('SLACK_CLIENT_ID')!,
      scope: REQUESTED_BOT_SCOPES.join(','),
      redirect_uri: this.envOr('SLACK_OAUTH_REDIRECT_URI')!,
      state,
    });
    return `${SLACK_OAUTH_AUTHORIZE_URL}?${params.toString()}`;
  }

  /**
   * Verifies the state token returned by Slack, exchanges the code, creates a
   * SecretRef + ConnectorInstance. Returns the new instance id so the
   * callback HTML can postMessage it back to the opener.
   */
  async completeCallback(code: string, state: string): Promise<{ connectorInstanceId: string; workspaceName: string }> {
    this.requireConfigured();

    const payload = await this.verifyState(state);
    const exchange = await this.exchangeCode(code);

    if (!exchange.ok || !exchange.access_token || !exchange.team?.id) {
      throw new BadRequestException({ code: 'SLACK_OAUTH_EXCHANGE_FAILED', message: exchange.error ?? 'Slack rejected the OAuth code.' });
    }

    const connector = await this.connectorRead.findOne({ where: { vendor: 'slack' } });
    if (!connector) {
      // Should never happen — connector seed bootstraps Slack at startup.
      throw new BadRequestException({ code: 'SLACK_CONNECTOR_NOT_SEEDED' });
    }

    // Instance name includes the workspaceId suffix to make it unique per
    // workspace within an org (svc-14-F1: the old name `Slack — ${teamName}` had
    // no such suffix, so reconnecting the same workspace collided on the
    // UQ_connector_instances_org_name (organizationId, name) constraint).
    const instanceName = `Slack — ${exchange.team.name} (${exchange.team.id})`;
    const secretName = `Slack OAuth — ${exchange.team.name} (${exchange.team.id})`;
    const metadata = {
      workspaceId: exchange.team.id,
      workspaceName: exchange.team.name,
      botUserId: exchange.bot_user_id ?? null,
      scopes: exchange.scope ?? null,
      // Don't persist authed_user.access_token in metadata — it's another
      // secret. Phase 2 (user-context components) will move it to a
      // companion SecretRef.
    };

    // Detect an existing ConnectorInstance for this (org, workspace) BEFORE
    // minting any SecretRef, so re-authorizing an already-connected workspace
    // (the documented recovery path when a token is revoked) updates in place
    // instead of colliding on a unique constraint (svc-14-F1).
    //
    // SVC-BUG-002: the old code minted the new SecretRef under the
    // deterministic `secretName` FIRST, unconditionally INSERTing an
    // isActive row — which collides with the partial unique index
    // UQ_secret_refs_org_name(organizationId, name) WHERE isActive=true
    // whenever the prior connect's ref (same team name, so same secretName)
    // is still active. That threw before this existing-instance branch was
    // ever reached, so the in-place-update path below was dead code for any
    // workspace whose display name hadn't changed. Mirror
    // ConnectorInstanceService's rotation pattern: flip the OLD ref
    // inactive and insert the NEW ref inside the SAME transaction, so the
    // (org, name) slot is freed before the new INSERT runs.
    const existing = await this.instanceWrite.findOne({
      where: {
        organizationId: payload.organizationId,
        connectorId: connector.connectorId,
        name: instanceName,
      },
    });

    let saved: ConnectorInstance;
    if (existing) {
      const oldSecretRefId = existing.secretRefId;
      saved = await this.dataSource.transaction(async (em) => {
        if (oldSecretRefId) {
          await this.secretRefService.markInactive(em, payload.organizationId, oldSecretRefId, payload.userId);
        }
        const secret = await this.secretRefService.create(payload.organizationId, { name: secretName, kind: SecretKindENUM.GENERIC, value: exchange.access_token! }, payload.userId, undefined, em);

        existing.secretRefId = secret.secretRefId;
        existing.enabled = true;
        existing.metadata = metadata;
        return em.save(ConnectorInstance, existing);
      });

      this.events.emit('connector_instance.updated', {
        organizationId: payload.organizationId,
        connectorInstanceId: saved.connectorInstanceId,
        actorUserId: payload.userId,
        source: 'slack-oauth',
      });
    } else {
      // No prior instance for this workspace — no unique-index collision risk,
      // so a plain (non-transactional) create matches every other first-connect
      // path in this service.
      const secret = await this.secretRefService.create(payload.organizationId, { name: secretName, kind: SecretKindENUM.GENERIC, value: exchange.access_token }, payload.userId);
      const instance = this.instanceWrite.create({
        organizationId: payload.organizationId,
        connectorId: connector.connectorId,
        name: instanceName,
        secretRefId: secret.secretRefId,
        authType: ConnectorAuthTypeENUM.OAUTH2,
        enabled: true,
        metadata,
      });
      saved = await this.instanceWrite.save(instance);

      this.events.emit('connector_instance.created', {
        organizationId: payload.organizationId,
        connectorInstanceId: saved.connectorInstanceId,
        actorUserId: payload.userId,
        source: 'slack-oauth',
      });
    }

    return { connectorInstanceId: saved.connectorInstanceId, workspaceName: exchange.team.name };
  }

  // ─── Slack API helpers ────────────────────────────────────────────────────

  private async exchangeCode(code: string): Promise<SlackOAuthV2Response> {
    const body = new URLSearchParams({
      code,
      client_id: this.envOr('SLACK_CLIENT_ID')!,
      client_secret: this.envOr('SLACK_CLIENT_SECRET')!,
      redirect_uri: this.envOr('SLACK_OAUTH_REDIRECT_URI')!,
    });

    const resp = await fetch(SLACK_OAUTH_ACCESS_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(30_000),
    });

    if (!resp.ok) {
      this.logger.warn(`Slack oauth.v2.access returned HTTP ${resp.status}`);
      throw new BadRequestException({ code: 'SLACK_OAUTH_EXCHANGE_FAILED', message: `Slack returned HTTP ${resp.status}` });
    }
    return (await resp.json()) as SlackOAuthV2Response;
  }

  // ─── Env helpers ──────────────────────────────────────────────────────────

  private requireConfigured(): void {
    if (!this.isConfigured()) {
      throw new ServiceUnavailableException({ code: 'SLACK_OAUTH_NOT_CONFIGURED', message: 'This deployment has not configured Slack OAuth. See docs/deployment/slack-oauth-setup.md.' });
    }
  }
}
