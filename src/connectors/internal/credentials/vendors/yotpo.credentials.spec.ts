import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { RenewingMaterialiseContext } from '../context.js';
import type { ResolvedConnectorCredentialsEnvelope } from '../envelope.js';
import { yotpoEntries } from './yotpo.credentials.js';

/**
 * Connector depth campaign — class-1 async-mint, P3 (secret-distribution
 * hygiene). Covers the yotpo vendor-scoped API_KEY materialiser: it
 * intercepts the generic schema-driven API_KEY arm, mints a JIT accessToken
 * via `deps.yotpoToken`, and — as of P3 — drops `secretKey` from the
 * runner-facing envelope, matching cvent/domo/zoominfo exactly. `secretKey`
 * is read from the Vault payload ONLY to perform the mint; see the
 * file-header doc on yotpo.credentials.ts for the P1 → P2 → P3 history.
 */

const INSTANCE_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const APP_KEY = 'app-key-123';
const SECRET_KEY = 'secret-key-456';
const ACCESS_TOKEN = 'minted-access-token-789';

const entry = yotpoEntries[0];

async function materialise(ctx: RenewingMaterialiseContext): Promise<ResolvedConnectorCredentialsEnvelope> {
  return entry.materialise(ctx);
}

function ctxOf(opts: { metadata: Record<string, unknown> | null; parsed: Record<string, unknown>; mintToken: jest.Mock }): RenewingMaterialiseContext {
  return {
    connectorInstanceId: INSTANCE_ID,
    organizationId: 'org-1',
    instance: { metadata: opts.metadata } as ConnectorInstance,
    parsed: opts.parsed,
    secretRef: {} as RenewingMaterialiseContext['secretRef'],
    vendor: 'yotpo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    deps: {
      yotpoToken: { mintToken: opts.mintToken },
    } as unknown as RenewingMaterialiseContext['deps'],
  };
}

describe('yotpo API_KEY materialiser (class-1 async-mint)', () => {
  it('registers as a vendor-scoped API_KEY override', () => {
    expect(entry.authType).toBe(ConnectorAuthTypeENUM.API_KEY);
    expect(entry.vendor).toBe('yotpo');
  });

  it('success: adds accessToken AND drops secretKey — whole-set equality, matching cvent/domo/zoominfo', async () => {
    const mintToken = jest.fn().mockResolvedValue(ACCESS_TOKEN);
    const env = await materialise(
      ctxOf({
        metadata: { appKey: APP_KEY },
        parsed: { secretKey: SECRET_KEY },
        mintToken,
      }),
    );

    expect(env.authType).toBe(ConnectorAuthTypeENUM.API_KEY);
    // Whole-set equality (not a "does not contain secretKey" spot check) —
    // an extra field would fail this exactly as loudly as a missing one, so
    // this is also the shape pin `oauthEnvelopeShape.spec.ts` uses for the
    // OAuth2 family, applied here for yotpo's API_KEY class-1 arm.
    expect(env.creds).toEqual({ appKey: APP_KEY, accessToken: ACCESS_TOKEN });
    expect(Object.keys(env.creds as object).sort()).toEqual(['accessToken', 'appKey']);
    expect(mintToken).toHaveBeenCalledWith(APP_KEY, SECRET_KEY);
    expect(mintToken).toHaveBeenCalledTimes(1);
  });

  it('the resolved envelope never carries secretKey, by key or by value', async () => {
    const mintToken = jest.fn().mockResolvedValue(ACCESS_TOKEN);
    const env = await materialise(
      ctxOf({
        metadata: { appKey: APP_KEY },
        parsed: { secretKey: SECRET_KEY },
        mintToken,
      }),
    );

    expect('secretKey' in (env.creds as object)).toBe(false);
    // Value-level backstop: catches a rename that smuggles the same secret
    // through a differently-named key.
    expect(JSON.stringify(env.creds)).not.toContain(SECRET_KEY);
  });

  // Negative control: proves the two assertions above are not vacuous. If the
  // materialiser REVERTED to P1's LEGACY-COMPAT shape (secretKey forwarded
  // alongside accessToken), both would fail — confirming they actually bite
  // on the field they name rather than passing regardless of what the
  // materialiser returns.
  it('negative control: both drop-secretKey assertions FAIL against a reverted (P1 LEGACY-COMPAT) envelope', () => {
    const legacyCompatEnvelope = { authType: ConnectorAuthTypeENUM.API_KEY, creds: { appKey: APP_KEY, secretKey: SECRET_KEY, accessToken: ACCESS_TOKEN } };

    expect(() => expect(legacyCompatEnvelope.creds).toEqual({ appKey: APP_KEY, accessToken: ACCESS_TOKEN })).toThrow();
    expect(() => expect(Object.keys(legacyCompatEnvelope.creds).sort()).toEqual(['accessToken', 'appKey'])).toThrow();
    expect('secretKey' in legacyCompatEnvelope.creds).toBe(true);
    expect(JSON.stringify(legacyCompatEnvelope.creds)).toContain(SECRET_KEY);
  });

  it('vendor metadata takes appKey from instance.metadata, secretKey from Vault parsed', async () => {
    const mintToken = jest.fn().mockResolvedValue(ACCESS_TOKEN);
    await materialise(
      ctxOf({
        metadata: { appKey: APP_KEY, stray: 'ignored-not-in-envelope' },
        parsed: { secretKey: SECRET_KEY },
        mintToken,
      }),
    );
    expect(mintToken).toHaveBeenCalledWith(APP_KEY, SECRET_KEY);
  });

  it('throws BadRequestException when appKey is missing from metadata', async () => {
    const mintToken = jest.fn();
    await expect(materialise(ctxOf({ metadata: {}, parsed: { secretKey: SECRET_KEY }, mintToken }))).rejects.toBeInstanceOf(BadRequestException);
    expect(mintToken).not.toHaveBeenCalled();
  });

  it('throws BadRequestException when secretKey is missing from the Vault payload', async () => {
    const mintToken = jest.fn();
    await expect(materialise(ctxOf({ metadata: { appKey: APP_KEY }, parsed: {}, mintToken }))).rejects.toBeInstanceOf(BadRequestException);
    expect(mintToken).not.toHaveBeenCalled();
  });

  it('failure surfaces as a resolve-time error, never a silent envelope without accessToken', async () => {
    const mintToken = jest.fn().mockRejectedValue(new Error('Yotpo credentials are invalid — verify that the App Key and Secret Key are correct.'));
    await expect(materialise(ctxOf({ metadata: { appKey: APP_KEY }, parsed: { secretKey: SECRET_KEY }, mintToken }))).rejects.toBeInstanceOf(BadRequestException);
  });

  it('timeout / transient mint failure is classified as ServiceUnavailableException (503, retryable) — not a genuine-credential 400', async () => {
    // Mirrors what YotpoTokenService throws when its own fetch's
    // AbortSignal.timeout fires: "Unable to reach Yotpo token endpoint: ...".
    const mintToken = jest.fn().mockRejectedValue(new Error('Unable to reach Yotpo token endpoint: The operation was aborted due to timeout'));
    await expect(materialise(ctxOf({ metadata: { appKey: APP_KEY }, parsed: { secretKey: SECRET_KEY }, mintToken }))).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
