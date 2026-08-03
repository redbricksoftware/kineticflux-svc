import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { MaterialiseContext } from '../context.js';
import type { ResolvedConnectorCredentialsEnvelope } from '../envelope.js';
import { yotpoEntries } from './yotpo.credentials.js';

/**
 * Connector depth campaign — class-1 async-mint. Covers the yotpo vendor-scoped
 * API_KEY materialiser: it intercepts the generic schema-driven API_KEY arm,
 * mints a JIT accessToken via `deps.yotpoToken`, and — UNLIKE the cvent/domo/
 * zoominfo precedents — continues forwarding secretKey (legacy-compat for the
 * three existing typed yotpo components; see the file-header doc on
 * yotpo.credentials.ts).
 */

const INSTANCE_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const APP_KEY = 'app-key-123';
const SECRET_KEY = 'secret-key-456';
const ACCESS_TOKEN = 'minted-access-token-789';

const entry = yotpoEntries[0];

async function materialise(ctx: MaterialiseContext): Promise<ResolvedConnectorCredentialsEnvelope> {
  return entry.materialise(ctx) as Promise<ResolvedConnectorCredentialsEnvelope>;
}

function ctxOf(opts: { metadata: Record<string, unknown> | null; parsed: Record<string, unknown>; mintToken: jest.Mock }): MaterialiseContext {
  return {
    connectorInstanceId: INSTANCE_ID,
    organizationId: 'org-1',
    instance: { metadata: opts.metadata } as ConnectorInstance,
    parsed: opts.parsed,
    secretRef: {} as MaterialiseContext['secretRef'],
    vendor: 'yotpo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    deps: {
      yotpoToken: { mintToken: opts.mintToken },
    } as unknown as MaterialiseContext['deps'],
  };
}

describe('yotpo API_KEY materialiser (class-1 async-mint)', () => {
  it('registers as a vendor-scoped API_KEY override', () => {
    expect(entry.authType).toBe(ConnectorAuthTypeENUM.API_KEY);
    expect(entry.vendor).toBe('yotpo');
  });

  it('success: adds accessToken AND keeps legacy appKey/secretKey unchanged', async () => {
    const mintToken = jest.fn().mockResolvedValue(ACCESS_TOKEN);
    const env = await materialise(
      ctxOf({
        metadata: { appKey: APP_KEY },
        parsed: { secretKey: SECRET_KEY },
        mintToken,
      }),
    );

    expect(env.authType).toBe(ConnectorAuthTypeENUM.API_KEY);
    expect(env.creds).toEqual({ appKey: APP_KEY, secretKey: SECRET_KEY, accessToken: ACCESS_TOKEN });
    expect(mintToken).toHaveBeenCalledWith(APP_KEY, SECRET_KEY);
    expect(mintToken).toHaveBeenCalledTimes(1);
  });

  // Negative control: proves the "keeps legacy fields" assertion above is not
  // vacuous. If the materialiser regressed to the cvent/domo/zoominfo shape
  // (drop the secret from the envelope), this exact assertion would fail —
  // confirming the positive test actually bites on the field it names.
  it('negative control: the legacy-field assertion fails against a cvent-shaped (secret-dropped) envelope', () => {
    const cventShapedEnvelope = { authType: ConnectorAuthTypeENUM.API_KEY, creds: { appKey: APP_KEY, accessToken: ACCESS_TOKEN } };
    expect(() => expect(cventShapedEnvelope.creds).toEqual({ appKey: APP_KEY, secretKey: SECRET_KEY, accessToken: ACCESS_TOKEN })).toThrow();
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
