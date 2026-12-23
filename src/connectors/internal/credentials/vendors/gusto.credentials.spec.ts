import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { RenewingMaterialiseContext } from '../context.js';
import type { ResolvedConnectorCredentialsEnvelope } from '../envelope.js';
import { gustoEntries } from './gusto.credentials.js';

/**
 * Gusto GUSTO_OAUTH2 resolve arm.
 *
 * The behaviour worth pinning here is specific to Gusto's SINGLE-USE refresh
 * token: the expiry-aware gate must actually suppress refreshes (every avoidable
 * refresh is an avoidable chance for two concurrent runs to race and strand the
 * connection), the rotated token must be persisted, and the refresh token must
 * never reach the runner.
 */

const INSTANCE_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const ORG_ID = 'org-1';
const SECRET_REF_ID = 'secret-ref-1';
const COMPANY_UUID = 'c0ffee00-dead-4bee-8fee-0123456789ab';

const ENV_KEYS = ['GUSTO_CLIENT_ID', 'GUSTO_CLIENT_SECRET', 'GUSTO_OAUTH_REDIRECT_URI'] as const;
const ENV_BACKUP: Record<string, string | undefined> = {};

const entry = gustoEntries[0];

const HOUR_MS = 60 * 60 * 1000;

interface CtxOpts {
  metadata?: Record<string, unknown> | null;
  parsed?: Record<string, unknown>;
  refresh?: jest.Mock;
  update?: jest.Mock;
  logger?: { warn: jest.Mock; error: jest.Mock };
}

function ctxOf(opts: CtxOpts = {}): RenewingMaterialiseContext {
  return {
    connectorInstanceId: INSTANCE_ID,
    organizationId: ORG_ID,
    instance: { organizationId: ORG_ID, metadata: opts.metadata ?? { companyUuid: COMPANY_UUID, environment: 'production' } } as ConnectorInstance,
    parsed: opts.parsed ?? { accessToken: 'at-stored', refreshToken: 'rt-stored' },
    secretRef: { secretRefId: SECRET_REF_ID } as RenewingMaterialiseContext['secretRef'],
    vendor: 'gusto',
    authType: ConnectorAuthTypeENUM.GUSTO_OAUTH2,
    deps: {
      logger: opts.logger ?? { warn: jest.fn(), error: jest.fn() },
      secretRefService: { update: opts.update ?? jest.fn().mockResolvedValue(undefined) },
      gustoToken: {
        refresh: opts.refresh ?? jest.fn().mockResolvedValue({ accessToken: 'at-fresh', refreshToken: 'rt-rotated', expiresInSec: 7200 }),
      },
    } as unknown as RenewingMaterialiseContext['deps'],
  };
}

function materialise(ctx: RenewingMaterialiseContext): Promise<ResolvedConnectorCredentialsEnvelope> {
  return Promise.resolve(entry.materialise(ctx));
}

describe('gusto GUSTO_OAUTH2 materialiser', () => {
  beforeEach(() => {
    for (const k of ENV_KEYS) ENV_BACKUP[k] = process.env[k];
    process.env.GUSTO_CLIENT_ID = 'gusto-client-id';
    process.env.GUSTO_CLIENT_SECRET = 'gusto-client-secret';
    process.env.GUSTO_OAUTH_REDIRECT_URI = 'https://kineticflux.test/connectors/gusto/oauth/callback';
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (ENV_BACKUP[k] === undefined) delete process.env[k];
      else process.env[k] = ENV_BACKUP[k];
    }
  });

  it('registers under GUSTO_OAUTH2 with no vendor override', () => {
    expect(entry.authType).toBe(ConnectorAuthTypeENUM.GUSTO_OAUTH2);
    expect(entry.vendor).toBeUndefined();
  });

  // ─── required fields ───────────────────────────────────────────────────────

  it('rejects an instance with no companyUuid on metadata', async () => {
    await expect(materialise(ctxOf({ metadata: { environment: 'production' } }))).rejects.toThrow(BadRequestException);
  });

  it('rejects a vault payload with no accessToken', async () => {
    await expect(materialise(ctxOf({ parsed: { refreshToken: 'rt' } }))).rejects.toThrow(BadRequestException);
  });

  it('rejects a vault payload with no refreshToken', async () => {
    await expect(materialise(ctxOf({ parsed: { accessToken: 'at' } }))).rejects.toThrow(BadRequestException);
  });

  // ─── expiry-aware gate ─────────────────────────────────────────────────────

  it('reuses the stored token — and does NOT redeem the single-use refresh token — while it is comfortably valid', async () => {
    const refresh = jest.fn();
    const update = jest.fn();
    const env = await materialise(
      ctxOf({
        parsed: { accessToken: 'at-stored', refreshToken: 'rt-stored', accessTokenExpiresAt: Date.now() + HOUR_MS },
        refresh,
        update,
      }),
    );

    expect(env.creds).toEqual({ companyUuid: COMPANY_UUID, environment: 'production', accessToken: 'at-stored' });
    expect(refresh).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('refreshes once the stored token is inside the safety margin', async () => {
    const refresh = jest.fn().mockResolvedValue({ accessToken: 'at-fresh', refreshToken: 'rt-rotated', expiresInSec: 7200 });
    // 5 minutes left — inside the 20-minute margin.
    const env = await materialise(ctxOf({ parsed: { accessToken: 'at-stored', refreshToken: 'rt-stored', accessTokenExpiresAt: Date.now() + 5 * 60 * 1000 }, refresh }));

    expect(refresh).toHaveBeenCalledWith({
      environment: 'production',
      clientId: 'gusto-client-id',
      clientSecret: 'gusto-client-secret',
      refreshToken: 'rt-stored',
      redirectUri: 'https://kineticflux.test/connectors/gusto/oauth/callback',
    });
    expect(env.creds).toEqual({ companyUuid: COMPANY_UUID, environment: 'production', accessToken: 'at-fresh' });
  });

  it('refreshes when no expiry marker has been recorded yet', async () => {
    const refresh = jest.fn().mockResolvedValue({ accessToken: 'at-fresh', refreshToken: 'rt-rotated', expiresInSec: 7200 });
    await materialise(ctxOf({ refresh }));
    expect(refresh).toHaveBeenCalled();
  });

  // ─── rotation persistence ──────────────────────────────────────────────────

  it('persists the ROTATED refresh token, the new access token and a fresh expiry', async () => {
    const update = jest.fn().mockResolvedValue(undefined);
    const before = Date.now();
    await materialise(ctxOf({ update }));

    const [orgId, secretRefId, patch, actor] = update.mock.calls[0] as [string, string, { value: string }, string];
    expect(orgId).toBe(ORG_ID);
    expect(secretRefId).toBe(SECRET_REF_ID);
    expect(actor).toBe('system-oauth-refresh');

    const persisted = JSON.parse(patch.value) as Record<string, unknown>;
    expect(persisted.accessToken).toBe('at-fresh');
    // The single most important assertion in this file: losing this write means
    // the old (now-consumed) token stays on record and the connection is dead.
    expect(persisted.refreshToken).toBe('rt-rotated');
    expect(persisted.accessTokenExpiresAt as number).toBeGreaterThanOrEqual(before + 7200 * 1000 - 5_000);
  });

  it('logs the persist failure at ERROR (not WARN) and still serves the run', async () => {
    const logger = { warn: jest.fn(), error: jest.fn() };
    const update = jest.fn().mockRejectedValue(new Error('vault down'));
    const env = await materialise(ctxOf({ update, logger }));

    // The run must not fail — the in-memory token is valid.
    expect(env.creds).toMatchObject({ accessToken: 'at-fresh' });
    // But it MUST be loud: Gusto has already invalidated the old refresh token,
    // so this connection now needs a manual reconnect. Louder than the
    // Microsoft/Zoom equivalents, which have an IdP grace window to fall back on.
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.warn).not.toHaveBeenCalled();
    expect((logger.error.mock.calls[0] as [string])[0]).toMatch(/reconnect/i);
  });

  // ─── secret withholding ────────────────────────────────────────────────────

  it('never forwards the refresh token to the runner', async () => {
    const env = await materialise(ctxOf());
    expect(env.creds).not.toHaveProperty('refreshToken');
    expect(JSON.stringify(env.creds)).not.toContain('rt-rotated');
    expect(JSON.stringify(env.creds)).not.toContain('rt-stored');
  });

  // ─── environment handling ──────────────────────────────────────────────────

  it('carries the demo environment through to the runner envelope and the refresh call', async () => {
    const refresh = jest.fn().mockResolvedValue({ accessToken: 'at-fresh', refreshToken: 'rt-rotated', expiresInSec: 7200 });
    const env = await materialise(ctxOf({ metadata: { companyUuid: COMPANY_UUID, environment: 'demo' }, refresh }));

    expect(env.creds).toMatchObject({ environment: 'demo' });
    expect((refresh.mock.calls[0] as [{ environment: string }])[0].environment).toBe('demo');
  });

  // A row written before the environment field existed must not become a
  // malformed host — it reads as production, matching the runner's own fallback.
  it.each([undefined, 'staging', 42])('falls back to production for a %p environment', async (environment) => {
    const env = await materialise(ctxOf({ metadata: { companyUuid: COMPANY_UUID, environment } }));
    expect(env.creds).toMatchObject({ environment: 'production' });
  });

  // ─── unconfigured deployment ───────────────────────────────────────────────

  it('serves the stored token (and warns) when the deployment has no Gusto OAuth env', async () => {
    delete process.env.GUSTO_CLIENT_SECRET;
    const logger = { warn: jest.fn(), error: jest.fn() };
    const refresh = jest.fn();
    const env = await materialise(ctxOf({ refresh, logger }));

    expect(refresh).not.toHaveBeenCalled();
    expect(env.creds).toMatchObject({ accessToken: 'at-stored' });
    expect(logger.warn).toHaveBeenCalled();
  });

  // ─── vault-wins merge ──────────────────────────────────────────────────────

  it('lets the Vault copy win over a metadata copy of the same key', async () => {
    const env = await materialise(
      ctxOf({
        metadata: { companyUuid: COMPANY_UUID, environment: 'production', accessToken: 'leaked-metadata-token' },
        parsed: { accessToken: 'at-stored', refreshToken: 'rt-stored', accessTokenExpiresAt: Date.now() + HOUR_MS },
        refresh: jest.fn(),
      }),
    );
    expect(env.creds).toMatchObject({ accessToken: 'at-stored' });
  });
});
