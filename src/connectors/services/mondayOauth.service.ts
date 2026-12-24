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
import { MondayTokenService, MONDAY_AUTHORIZE_URL } from './mondayToken.service.js';

/** monday's single GraphQL endpoint — a fixed host, used for post-exchange discovery. */
const MONDAY_API_URL = 'https://api.monday.com/v2';

/**
 * Scopes requested at authorize time. Space-separated per monday's docs.
 *
 * Least-privilege for what this connector actually ships:
 *   - `me:read`         — the post-exchange discovery query below.
 *   - `boards:read`     — monday-list-boards / monday-get-board / monday-list-items.
 *   - `boards:write`    — monday-create-item.
 *   - `webhooks:read`
 *   - `webhooks:write`  — the `create_webhook` mutation behind
 *                         monday_webhook_trigger. THIS is the scope that makes
 *                         deliveries arrive JWT-signed: monday only signs a
 *                         webhook it considers app-created, which requires the
 *                         subscription to be created with an app/OAuth token.
 *
 * Widening this list re-prompts every existing user for consent, so add a scope
 * only alongside the component that needs it.
 */
const MONDAY_OAUTH_SCOPES = ['me:read', 'boards:read', 'boards:write', 'webhooks:read', 'webhooks:write'] as const;

interface MondayMeResponse {
  data?: {
    me?: {
      id?: string | number;
      name?: string;
      account?: { id?: string | number; name?: string };
    };
  };
  errors?: Array<{ message?: string }>;
}

/**
 * monday.com OAuth2 service (confidential server-side authorization-code flow).
 *
 * Key facts:
 *   - Authorize URL: `https://auth.monday.com/oauth2/authorize`
 *   - Token URL:     `https://auth.monday.com/oauth2/token`
 *     Both are FIXED hosts — monday has no per-tenant auth subdomain, so unlike
 *     Zendesk there is no tenant value to bind into the signed state.
 *   - Token exchange: client_id + client_secret in the POST body (not Basic).
 *   - Access tokens are PERMANENT and monday issues NO refresh token
 *     (https://developer.monday.com/apps/docs/oauth). There is consequently no
 *     refresh path, no expiry bookkeeping, and no rotation write-back —
 *     `MondayTokenService` has only `exchangeCode`.
 *   - Post-exchange discovery: `{ me { id name account { id name } } }` names
 *     the account the token is scoped to, for the instance display name.
 *   - accessToken lives in Vault via SecretRef (encrypted at rest).
 *   - accountId/accountName/userId/grantedScope are non-secret (instance.metadata).
 *   - Single-use state HMAC enforced via Redis nonce at `kf:oauth:monday:state:{nonce}`.
 *
 * WHY THIS EXISTS: monday signs webhook deliveries with an HS256 JWT (verified
 * by `MondayJwtStrategy`) ONLY for webhooks created via an app/OAuth token. A
 * subscription created with a personal API token — the connector's `API_KEY`
 * arm — is delivered unsigned and rejected fail-closed by the ingress, which is
 * why `monday_webhook_trigger` shipped as scaffolding-only. A connection made
 * through THIS flow is what makes that trigger work end-to-end.
 *
 * Env vars:
 *   MONDAY_OAUTH_CLIENT_ID      — OAuth app client ID
 *   MONDAY_OAUTH_CLIENT_SECRET  — OAuth app client secret
 *   MONDAY_OAUTH_REDIRECT_URI   — Registered redirect URI (must match exactly)
 *   MONDAY_OAUTH_STATE_SECRET   — HMAC key for signing state tokens
 *
 * The first three are read through `envOr`, so a PLATFORM_ADMIN registration in
 * `connector_oauth_apps` takes precedence over the env values and an
 * `enabled:false` row turns the vendor off — `monday` is already registered in
 * `ENV_PREFIX_TO_VENDOR`, and that store lookup ONLY matches the `*_OAUTH_*`
 * spellings, which is why the client id/secret vars are named
 * `MONDAY_OAUTH_CLIENT_ID`/`MONDAY_OAUTH_CLIENT_SECRET` rather than the
 * older `<VENDOR>_CLIENT_ID` form some pre-store vendors still use. Naming them
 * the old way would silently bypass the admin kill switch for exactly the two
 * fields that matter. `MONDAY_OAUTH_STATE_SECRET` is deliberately NOT
 * store-backed (it signs OUR state parameter) and falls back to the shared
 * `OAUTH_STATE_SECRET`.
 */
@Injectable()
export class MondayOauthService extends AuthCodeOauthBaseService {
  protected readonly statePrefix = 'monday';
  protected readonly stateSecretEnvVar = 'MONDAY_OAUTH_STATE_SECRET';

  constructor(
    @InjectRepository(Connector, 'read')
    private readonly connectorRead: Repository<Connector>,
    private readonly secretRefService: SecretRefService,
    private readonly events: KFEventEmitterV2,
    private readonly mondayToken: MondayTokenService,
    @Inject(IB_REDIS_CLIENT) private readonly redis: Redis,
  ) {
    super();
  }

  protected claimStateNonce(key: string, ttlSeconds: number): Promise<string | null> {
    return this.redis.set(key, '1', 'EX', ttlSeconds, 'NX');
  }

  /**
   * Returns true when the deployment has the required monday OAuth config set
   * (from the connector-app store or env). The web modal calls this to decide
   * whether to show the "Connect with monday.com" button.
   */
  isConfigured(): boolean {
    return Boolean(this.envOr('MONDAY_OAUTH_CLIENT_ID') && this.envOr('MONDAY_OAUTH_CLIENT_SECRET') && this.envOr('MONDAY_OAUTH_STATE_SECRET') && this.envOr('MONDAY_OAUTH_REDIRECT_URI'));
  }

  /** Mints a fresh HMAC-signed state token and returns the monday authorize URL. */
  buildAuthorizeUrl(organizationId: string, userId: string, connectorInstanceId?: string): string {
    this.requireConfigured();

    const state = this.mintState({ organizationId, userId, connectorInstanceId });
    const params = new URLSearchParams({
      client_id: this.envOr('MONDAY_OAUTH_CLIENT_ID')!,
      redirect_uri: this.envOr('MONDAY_OAUTH_REDIRECT_URI')!,
      scope: MONDAY_OAUTH_SCOPES.join(' '),
      state,
    });
    return `${MONDAY_AUTHORIZE_URL}?${params.toString()}`;
  }

  /**
   * Verifies the state token returned by monday, exchanges the code, reads the
   * account via the `me` query, then creates a SecretRef + ConnectorInstance.
   *
   * Returns the new instance id so the callback HTML can postMessage it back to
   * the opener.
   */
  async completeCallback(code: string, state: string): Promise<{ connectorInstanceId: string }> {
    this.requireConfigured();

    const payload = await this.verifyState(state);

    const tokens = await this.mondayToken.exchangeCode({
      clientId: this.envOr('MONDAY_OAUTH_CLIENT_ID')!,
      clientSecret: this.envOr('MONDAY_OAUTH_CLIENT_SECRET')!,
      code,
      redirectUri: this.envOr('MONDAY_OAUTH_REDIRECT_URI')!,
    });

    const { accountId, accountName, userId } = await this.fetchMe(tokens.accessToken);

    const connector = await this.connectorRead.findOne({ where: { vendor: 'monday' } });
    if (!connector) {
      throw new BadRequestException({ code: 'MONDAY_CONNECTOR_NOT_SEEDED' });
    }

    // Reissue the OAuth SecretRef + repoint the ConnectorInstance in ONE txn so a
    // repoint failure can't strand the instance on the now-inactive old secret
    // (SVC-BUG-244 WS-E follow-up). secretName + instanceName are deterministic
    // per account so reconnecting updates in place rather than piling up rows.
    //
    // The Vault payload is JUST `{ accessToken }` — no refreshToken (monday
    // issues none) and no accessTokenExpiresAt (monday tokens do not expire),
    // so unlike gusto/square there is nothing here for the resolve path to
    // rotate or write back.
    const saved = await reissueOAuthSecretAndUpsertInstance(
      { secretRefService: this.secretRefService, events: this.events },
      {
        organizationId: payload.organizationId,
        userId: payload.userId,
        renews: payload.connectorInstanceId,
        connectorId: connector.connectorId,
        account: { id: accountId, storedAs: { accountId } },
        secretName: `Monday.com OAuth — ${accountId}`,
        secretValue: JSON.stringify({ accessToken: tokens.accessToken }),
        instanceName: `Monday.com — ${accountName ?? accountId}`,
        authType: ConnectorAuthTypeENUM.MONDAY_OAUTH2,
        metadata: { accountId, accountName: accountName ?? null, userId, grantedScope: tokens.scope },
        eventSource: 'monday-oauth',
      },
    );

    return { connectorInstanceId: saved.connectorInstanceId };
  }

  // ─── monday API helpers ───────────────────────────────────────────────────

  /**
   * Read the account the freshly-minted token is scoped to.
   *
   * monday's whole API is one POST endpoint, so this is a GraphQL query rather
   * than a REST discovery call. `me.account.id` identifies the monday account
   * (tenant); it is what makes the secret/instance names deterministic per
   * connection so a reconnect updates in place.
   *
   * Sent as `Authorization: Bearer <token>` — monday's token response sets
   * `token_type: "Bearer"` for OAuth tokens. This differs from the personal
   * API token of the `API_KEY` arm, which is sent RAW.
   */
  private async fetchMe(accessToken: string): Promise<{ accountId: string; accountName: string | null; userId: string | null }> {
    let resp: Response;
    try {
      resp = await fetchNoRedirect(MONDAY_API_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ query: '{ me { id name account { id name } } }' }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new BadRequestException({
        code: 'MONDAY_OAUTH_ME_FAILED',
        message: `Unable to reach the monday.com API: ${msg}`,
      });
    }

    if (!resp.ok) {
      this.logger.warn(`monday.com me query returned HTTP ${resp.status}`);
      throw new BadRequestException({
        code: 'MONDAY_OAUTH_ME_FAILED',
        message: `Unable to read monday.com account info: HTTP ${resp.status}`,
      });
    }

    const body = (await resp.json()) as MondayMeResponse;
    // monday returns GraphQL errors with HTTP 200 — always check.
    if (body?.errors && body.errors.length > 0) {
      this.logger.warn(`monday.com me query returned GraphQL errors: ${body.errors.map((e) => e?.message ?? 'unknown').join('; ')}`);
      throw new BadRequestException({
        code: 'MONDAY_OAUTH_ME_FAILED',
        message: 'monday.com rejected the account-info query for this authorization.',
      });
    }

    const account = body?.data?.me?.account;
    const accountId = account?.id;
    if (accountId === undefined || accountId === null || String(accountId).length === 0) {
      this.logger.error('monday.com me query returned no account.id');
      throw new BadRequestException({
        code: 'MONDAY_OAUTH_NO_ACCOUNT',
        message: 'monday.com did not report an account for this authorization. Ensure the account has access to at least one workspace.',
      });
    }

    const rawUserId = body?.data?.me?.id;
    return {
      accountId: String(accountId),
      accountName: typeof account?.name === 'string' && account.name.length > 0 ? account.name : null,
      userId: rawUserId === undefined || rawUserId === null ? null : String(rawUserId),
    };
  }

  // ─── Env helpers ──────────────────────────────────────────────────────────

  private requireConfigured(): void {
    if (!this.isConfigured()) {
      throw new ServiceUnavailableException({
        code: 'MONDAY_OAUTH_NOT_CONFIGURED',
        message: 'This deployment has not configured monday.com OAuth. Register the app under /admin/connector-apps, or set MONDAY_OAUTH_CLIENT_ID, MONDAY_OAUTH_CLIENT_SECRET, MONDAY_OAUTH_STATE_SECRET, and MONDAY_OAUTH_REDIRECT_URI.',
      });
    }
  }
}
