import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { RenewingMaterialiseContext } from '../context.js';
import type { ResolvedConnectorCredentialsEnvelope } from '../envelope.js';
import { squareEntries } from './square.credentials.js';

/**
 * Square SQUARE_OAUTH2 resolve arm.
 *
 * Square's refresh token is multi-use and non-expiring, so unlike Gusto a lost
 * persist costs nothing and a concurrent double-refresh is harmless — the tests
 * below pin that difference deliberately (WARN, not ERROR) alongside the shared
 * invariants: expiry-aware reuse, refresh-token withholding, and the optional
 * locationId passthrough.
 */

const INSTANCE_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const ORG_ID = 'org-1';
const SECRET_REF_ID = 'secret-ref-1';
const MERCHANT_ID = 'MLTESTMERCHANT1';

const ENV_KEYS = ['SQUARE_CLIENT_ID', 'SQUARE_CLIENT_SECRET'] as const;
const ENV_BACKUP: Record<string, string | undefined> = {};

const entry = squareEntries[0];

const DAY_MS = 24 * 60 * 60 * 1000;
const THIRTY_DAYS_SEC = 30 * 24 * 60 * 60;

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
    instance: {
      organizationId: ORG_ID,
      metadata: opts.metadata ?? { merchantId: MERCHANT_ID, environment: 'production', locationId: 'L-PRIMARY' },
    } as ConnectorInstance,
    parsed: opts.parsed ?? { accessToken: 'at-stored', refreshToken: 'rt-stored' },
    secretRef: { secretRefId: SECRET_REF_ID } as RenewingMaterialiseContext['secretRef'],
    vendor: 'square',
    authType: ConnectorAuthTypeENUM.SQUARE_OAUTH2,
    deps: {
      logger: opts.logger ?? { warn: jest.fn(), error: jest.fn() },
      secretRefService: { update: opts.update ?? jest.fn().mockResolvedValue(undefined) },
      squareToken: {
        refresh: opts.refresh ?? jest.fn().mockResolvedValue({ accessToken: 'at-fresh', refreshToken: 'rt-same', expiresInSec: THIRTY_DAYS_SEC }),
      },
    } as unknown as RenewingMaterialiseContext['deps'],
  };
}

function materialise(ctx: RenewingMaterialiseContext): Promise<ResolvedConnectorCredentialsEnvelope> {
  return Promise.resolve(entry.materialise(ctx));
}

describe('square SQUARE_OAUTH2 materialiser', () => {
  beforeEach(() => {
    for (const k of ENV_KEYS) ENV_BACKUP[k] = process.env[k];
    process.env.SQUARE_CLIENT_ID = 'square-app-id';
    process.env.SQUARE_CLIENT_SECRET = 'square-app-secret';
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (ENV_BACKUP[k] === undefined) delete process.env[k];
      else process.env[k] = ENV_BACKUP[k];
    }
  });

  it('registers under SQUARE_OAUTH2 with no vendor override', () => {
    expect(entry.authType).toBe(ConnectorAuthTypeENUM.SQUARE_OAUTH2);
    expect(entry.vendor).toBeUndefined();
  });

  // ─── required fields ───────────────────────────────────────────────────────

  it('rejects an instance with no merchantId on metadata', async () => {
    await expect(materialise(ctxOf({ metadata: { environment: 'production' } }))).rejects.toThrow(BadRequestException);
  });

  it('rejects a vault payload with no accessToken', async () => {
    await expect(materialise(ctxOf({ parsed: { refreshToken: 'rt' } }))).rejects.toThrow(BadRequestException);
  });

  it('rejects a vault payload with no refreshToken', async () => {
    await expect(materialise(ctxOf({ parsed: { accessToken: 'at' } }))).rejects.toThrow(BadRequestException);
  });

  // ─── expiry-aware gate ─────────────────────────────────────────────────────

  it('reuses the stored token while it is comfortably valid', async () => {
    const refresh = jest.fn();
    const update = jest.fn();
    const env = await materialise(
      ctxOf({
        parsed: { accessToken: 'at-stored', refreshToken: 'rt-stored', accessTokenExpiresAt: Date.now() + 10 * DAY_MS },
        refresh,
        update,
      }),
    );

    expect(env.creds).toEqual({
      merchantId: MERCHANT_ID,
      environment: 'production',
      accessToken: 'at-stored',
      locationId: 'L-PRIMARY',
    });
    expect(refresh).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('refreshes once the stored token is inside the 24-hour safety margin', async () => {
    const refresh = jest.fn().mockResolvedValue({ accessToken: 'at-fresh', refreshToken: 'rt-same', expiresInSec: THIRTY_DAYS_SEC });
    const env = await materialise(
      ctxOf({
        // 2 hours left — inside the 24-hour margin.
        parsed: { accessToken: 'at-stored', refreshToken: 'rt-stored', accessTokenExpiresAt: Date.now() + 2 * 60 * 60 * 1000 },
        refresh,
      }),
    );

    expect(refresh).toHaveBeenCalledWith({
      environment: 'production',
      clientId: 'square-app-id',
      clientSecret: 'square-app-secret',
      refreshToken: 'rt-stored',
    });
    expect(env.creds).toMatchObject({ accessToken: 'at-fresh' });
  });

  it('refreshes when no expiry marker has been recorded yet', async () => {
    const refresh = jest.fn().mockResolvedValue({ accessToken: 'at-fresh', refreshToken: 'rt-same', expiresInSec: THIRTY_DAYS_SEC });
    await materialise(ctxOf({ refresh }));
    expect(refresh).toHaveBeenCalled();
  });

  // ─── persistence ───────────────────────────────────────────────────────────

  it('persists the refreshed token and a fresh expiry', async () => {
    const update = jest.fn().mockResolvedValue(undefined);
    const before = Date.now();
    await materialise(ctxOf({ update }));

    const [orgId, secretRefId, patch, actor] = update.mock.calls[0] as [string, string, { value: string }, string];
    expect(orgId).toBe(ORG_ID);
    expect(secretRefId).toBe(SECRET_REF_ID);
    expect(actor).toBe('system-oauth-refresh');

    const persisted = JSON.parse(patch.value) as Record<string, unknown>;
    expect(persisted.accessToken).toBe('at-fresh');
    expect(persisted.refreshToken).toBe('rt-same');
    expect(persisted.accessTokenExpiresAt as number).toBeGreaterThanOrEqual(before + THIRTY_DAYS_SEC * 1000 - 5_000);
  });

  // The deliberate contrast with the Gusto arm: Square's refresh token survives,
  // so a lost write costs one wasted refresh next time, not the connection.
  it('logs a persist failure at WARN (not ERROR) and still serves the run', async () => {
    const logger = { warn: jest.fn(), error: jest.fn() };
    const update = jest.fn().mockRejectedValue(new Error('vault down'));
    const env = await materialise(ctxOf({ update, logger }));

    expect(env.creds).toMatchObject({ accessToken: 'at-fresh' });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.error).not.toHaveBeenCalled();
  });

  // ─── secret withholding ────────────────────────────────────────────────────

  it('never forwards the refresh token to the runner', async () => {
    const env = await materialise(ctxOf());
    expect(env.creds).not.toHaveProperty('refreshToken');
    expect(JSON.stringify(env.creds)).not.toContain('rt-same');
    expect(JSON.stringify(env.creds)).not.toContain('rt-stored');
  });

  // ─── optional locationId ───────────────────────────────────────────────────

  it('omits locationId entirely when the seller has none', async () => {
    const env = await materialise(ctxOf({ metadata: { merchantId: MERCHANT_ID, environment: 'production' } }));
    expect(env.creds).not.toHaveProperty('locationId');
  });

  // A null (rather than absent) locationId is what the OAuth callback writes for
  // a seller with no locations — it must not become the string "null".
  it('omits locationId when metadata stores it as null', async () => {
    const env = await materialise(ctxOf({ metadata: { merchantId: MERCHANT_ID, environment: 'production', locationId: null } }));
    expect(env.creds).not.toHaveProperty('locationId');
  });

  // ─── environment handling ──────────────────────────────────────────────────

  it('carries the sandbox environment through to the runner envelope and the refresh call', async () => {
    const refresh = jest.fn().mockResolvedValue({ accessToken: 'at-fresh', refreshToken: 'rt-same', expiresInSec: THIRTY_DAYS_SEC });
    const env = await materialise(ctxOf({ metadata: { merchantId: MERCHANT_ID, environment: 'sandbox' }, refresh }));

    expect(env.creds).toMatchObject({ environment: 'sandbox' });
    expect((refresh.mock.calls[0] as [{ environment: string }])[0].environment).toBe('sandbox');
  });

  it.each([undefined, 'staging', 42])('falls back to production for a %p environment', async (environment) => {
    const env = await materialise(ctxOf({ metadata: { merchantId: MERCHANT_ID, environment } }));
    expect(env.creds).toMatchObject({ environment: 'production' });
  });

  // ─── unconfigured deployment ───────────────────────────────────────────────

  it('serves the stored token (and warns) when the deployment has no Square OAuth env', async () => {
    delete process.env.SQUARE_CLIENT_SECRET;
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
        metadata: { merchantId: MERCHANT_ID, environment: 'production', accessToken: 'leaked-metadata-token' },
        parsed: { accessToken: 'at-stored', refreshToken: 'rt-stored', accessTokenExpiresAt: Date.now() + 10 * DAY_MS },
        refresh: jest.fn(),
      }),
    );
    expect(env.creds).toMatchObject({ accessToken: 'at-stored' });
  });
});
