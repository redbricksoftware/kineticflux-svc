import { BadRequestException, Inject, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Redis } from 'ioredis';
import { Connector, ConnectorAuthTypeENUM, ConnectorInstance, SecretRef } from '@kineticflux/shared-dto';
import { SecretKindENUM } from '@kineticflux/shared-dto/enums/secretKind.enum';
import { Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';

interface StatePayload {
  organizationId: string;
  userId: string;
  nonce: string;
  expiresAt: number;
}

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

const STATE_TTL_MS = 10 * 60 * 1000; // 10 min
const SLACK_OAUTH_AUTHORIZE_URL = 'https://slack.com/oauth/v2/authorize';
const SLACK_OAUTH_ACCESS_URL = 'https://slack.com/api/oauth.v2.access';

// Bot scopes requested at authorize time. Keep in sync with §2 of
// docs/superpowers/specs/2026-05-17-slack-oauth-design.md — adding scopes
// later requires every connected workspace to re-authorize.
const REQUESTED_BOT_SCOPES = ['chat:write', 'chat:write.public'];

@Injectable()
export class SlackOauthService {
  private readonly logger = new Logger(SlackOauthService.name);

  constructor(
    @InjectRepository(Connector, 'read')
    private readonly connectorRead: Repository<Connector>,
    @InjectRepository(ConnectorInstance)
    private readonly instanceWrite: Repository<ConnectorInstance>,
    @InjectRepository(SecretRef, 'read')
    private readonly secretRefRead: Repository<SecretRef>,
    private readonly secretRefService: SecretRefService,
    private readonly events: KFEventEmitterV2,
    @Inject(IB_REDIS_CLIENT) private readonly redis: Redis,
  ) {}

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

    // 1) SecretRef carrying the bot access token. Name uniqueness is
    // (organizationId, name) so we suffix with workspaceId to avoid clashes
    // when the same workspace is reconnected.
    const secretName = `Slack OAuth — ${exchange.team.name} (${exchange.team.id})`;
    const secret = await this.secretRefService.create(payload.organizationId, { name: secretName, kind: SecretKindENUM.GENERIC, value: exchange.access_token }, payload.userId);

    // 2) ConnectorInstance bound to the SecretRef + metadata.
    const instance = this.instanceWrite.create({
      organizationId: payload.organizationId,
      connectorId: connector.connectorId,
      name: `Slack — ${exchange.team.name}`,
      secretRefId: secret.secretRefId,
      authType: ConnectorAuthTypeENUM.OAUTH2,
      enabled: true,
      metadata: {
        workspaceId: exchange.team.id,
        workspaceName: exchange.team.name,
        botUserId: exchange.bot_user_id ?? null,
        scopes: exchange.scope ?? null,
        // Don't persist authed_user.access_token in metadata — it's another
        // secret. Phase 2 (user-context components) will move it to a
        // companion SecretRef.
      },
    });
    const saved = await this.instanceWrite.save(instance);

    this.events.emit('connectorInstance.created', {
      organizationId: payload.organizationId,
      connectorInstanceId: saved.connectorInstanceId,
      actorUserId: payload.userId,
      source: 'slack-oauth',
    });

    return { connectorInstanceId: saved.connectorInstanceId, workspaceName: exchange.team.name };
  }

  // ─── State token helpers ──────────────────────────────────────────────────

  private mintState(input: { organizationId: string; userId: string }): string {
    const payload: StatePayload = {
      organizationId: input.organizationId,
      userId: input.userId,
      nonce: randomBytes(16).toString('hex'),
      expiresAt: Date.now() + STATE_TTL_MS,
    };
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = this.hmac(body);
    return `${body}.${sig}`;
  }

  private async verifyState(state: string | undefined): Promise<StatePayload> {
    if (!state || typeof state !== 'string') {
      throw new BadRequestException({ code: 'OAUTH_STATE_INVALID', message: 'state missing' });
    }
    const dot = state.indexOf('.');
    if (dot <= 0 || dot === state.length - 1) {
      throw new BadRequestException({ code: 'OAUTH_STATE_INVALID', message: 'state malformed' });
    }
    const body = state.slice(0, dot);
    const sig = state.slice(dot + 1);
    const expected = this.hmac(body);

    const sigBuf = Buffer.from(sig);
    const expectedBuf = Buffer.from(expected);
    if (sigBuf.length !== expectedBuf.length || !timingSafeEqual(sigBuf, expectedBuf)) {
      throw new BadRequestException({ code: 'OAUTH_STATE_INVALID', message: 'state signature mismatch' });
    }

    let payload: StatePayload;
    try {
      payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as StatePayload;
    } catch {
      throw new BadRequestException({ code: 'OAUTH_STATE_INVALID', message: 'state payload unparseable' });
    }
    if (!payload?.organizationId || !payload?.userId || typeof payload.expiresAt !== 'number' || typeof payload.nonce !== 'string' || !payload.nonce) {
      // nonce MUST be a non-empty string — it keys the single-use Redis claim
      // below. Without this guard a missing/non-string nonce would build the
      // key `kf:oauth:slack:state:undefined`, collapsing every such request onto
      // one shared claim slot (mirror airtable/shopify which already guard).
      throw new BadRequestException({ code: 'OAUTH_STATE_INVALID', message: 'state payload incomplete' });
    }
    if (payload.expiresAt < Date.now()) {
      throw new BadRequestException({ code: 'OAUTH_STATE_EXPIRED' });
    }

    // SECURITY (audit 2026-05-21 svc-Vuln-4): single-use state enforcement.
    // See googleOauth.service.ts verifyState for the rationale — same pattern.
    const ttlSeconds = Math.ceil(STATE_TTL_MS / 1000);
    const claim = await this.redis.set(`kf:oauth:slack:state:${payload.nonce}`, '1', 'EX', ttlSeconds, 'NX');
    if (claim === null) {
      throw new BadRequestException({ code: 'OAUTH_STATE_REPLAYED', message: 'state already consumed' });
    }
    return payload;
  }

  private hmac(input: string): string {
    return createHmac('sha256', this.envOr('SLACK_OAUTH_STATE_SECRET')!).update(input).digest('hex');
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
    });

    if (!resp.ok) {
      this.logger.warn(`Slack oauth.v2.access returned HTTP ${resp.status}`);
      throw new BadRequestException({ code: 'SLACK_OAUTH_EXCHANGE_FAILED', message: `Slack returned HTTP ${resp.status}` });
    }
    return (await resp.json()) as SlackOAuthV2Response;
  }

  // ─── Env helpers ──────────────────────────────────────────────────────────

  private envOr(name: string): string | undefined {
    const v = process.env[name];
    return v && v.length > 0 ? v : undefined;
  }

  private requireConfigured(): void {
    if (!this.isConfigured()) {
      throw new ServiceUnavailableException({ code: 'SLACK_OAUTH_NOT_CONFIGURED', message: 'This deployment has not configured Slack OAuth. See docs/deployment/slack-oauth-setup.md.' });
    }
  }
}
