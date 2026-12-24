import { BadRequestException, Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { fetchNoRedirect } from '../../shared/network/fetchNoRedirect.js';
import { InjectRepository } from '@nestjs/typeorm';
import type { Redis } from 'ioredis';
import { Connector, ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';
import { reissueOAuthSecretAndUpsertInstance } from './reissueOAuthInstance.util.js';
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
    private readonly secretRefService: SecretRefService,
    private readonly events: KFEventEmitterV2,
    @Inject(IB_REDIS_CLIENT) private readonly redis: Redis,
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
  buildAuthorizeUrl(organizationId: string, userId: string, connectorInstanceId?: string): string {
    this.requireConfigured();

    const state = this.mintState({ organizationId, userId, connectorInstanceId });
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

    // The same envelope as a pasted bot token: that is what the resolver, the runner
    // and the revocation on delete read (svc-040-01).
    const saved = await reissueOAuthSecretAndUpsertInstance(
      { secretRefService: this.secretRefService, events: this.events },
      {
        organizationId: payload.organizationId,
        userId: payload.userId,
        renews: payload.connectorInstanceId,
        connectorId: connector.connectorId,
        account: { id: exchange.team.id, storedAs: { workspaceId: exchange.team.id } },
        secretName,
        secretValue: JSON.stringify({ botToken: exchange.access_token }),
        instanceName,
        authType: ConnectorAuthTypeENUM.BOT_TOKEN,
        metadata,
        eventSource: 'slack-oauth',
      },
    );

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

    const resp = await fetchNoRedirect(SLACK_OAUTH_ACCESS_URL, {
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
