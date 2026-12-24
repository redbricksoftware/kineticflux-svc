import { BadRequestException } from '@nestjs/common';
import { createHmac } from 'node:crypto';
import { AuthCodeOauthBaseService, type AuthCodeOauthStatePayload } from './authCodeOauthBase.service.js';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const USER = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const STATE_SECRET = 'a'.repeat(64);
const STATE_SECRET_ENV = 'TEST_OAUTH_STATE_SECRET';

/**
 * Sign a raw payload object the same way the base does
 * (base64url(body).hmac-of-`<statePrefix>.<body>`), so a test can forge/omit
 * fields like `nonce`.
 *
 * The `testvendor.` prefix is not decoration: the base binds the vendor into the
 * signed material so a state minted for one vendor cannot verify at another's
 * callback. Omit it and every test here fails at the signature check instead of
 * at the guard it means to exercise — which is how it fails SILENTLY, since a
 * signature mismatch raises the same OAUTH_STATE_INVALID code.
 */
function signRaw(payloadObj: Record<string, unknown>): string {
  const body = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
  const sig = createHmac('sha256', STATE_SECRET).update(`testvendor.${body}`).digest('hex');
  return `${body}.${sig}`;
}

/**
 * Minimal concrete subclass exposing the protected surface for direct testing.
 * Records every Redis nonce-claim key and lets a test force a replay (null).
 */
class TestOauthService extends AuthCodeOauthBaseService {
  protected readonly statePrefix = 'testvendor';
  protected readonly stateSecretEnvVar = STATE_SECRET_ENV;

  public claimedKeys: string[] = [];
  public nextClaimResult: (string | null)[] = [];

  protected claimStateNonce(key: string, _ttlSeconds: number): Promise<string | null> {
    this.claimedKeys.push(key);
    return Promise.resolve(this.nextClaimResult.length > 0 ? this.nextClaimResult.shift()! : 'OK');
  }

  // Expose protected members for the test.
  public pubMint(organizationId: string, userId: string): string {
    return this.mintState({ organizationId, userId });
  }
  public pubVerify(state: string | undefined): Promise<AuthCodeOauthStatePayload> {
    return this.verifyState(state);
  }
}

describe('AuthCodeOauthBaseService', () => {
  let prevSecret: string | undefined;

  beforeEach(() => {
    prevSecret = process.env[STATE_SECRET_ENV];
    process.env[STATE_SECRET_ENV] = STATE_SECRET;
  });

  afterEach(() => {
    if (prevSecret === undefined) delete process.env[STATE_SECRET_ENV];
    else process.env[STATE_SECRET_ENV] = prevSecret;
    jest.useRealTimers();
  });

  it('mintState → verifyState round-trips and claims the vendor-scoped nonce key', async () => {
    const svc = new TestOauthService();
    const state = svc.pubMint(ORG, USER);

    const payload = await svc.pubVerify(state);
    expect(payload.organizationId).toBe(ORG);
    expect(payload.userId).toBe(USER);
    expect(typeof payload.nonce).toBe('string');
    expect(payload.nonce.length).toBeGreaterThan(0);

    expect(svc.claimedKeys).toHaveLength(1);
    expect(svc.claimedKeys[0]).toBe(`kf:oauth:testvendor:state:${payload.nonce}`);
  });

  it('svc-1037-01: carries the connection to renew, and reads a state of an older svc that has none', async () => {
    const svc = new TestOauthService();
    const renewing = (svc as unknown as { mintState(input: object): string }).mintState({ organizationId: ORG, userId: USER, connectorInstanceId: 'ci-1' });
    expect((await svc.pubVerify(renewing)).connectorInstanceId).toBe('ci-1');
    const older = signRaw({ organizationId: ORG, userId: USER, nonce: 'n', expiresAt: Date.now() + 60_000 });
    expect((await svc.pubVerify(older)).connectorInstanceId).toBeUndefined();
  });

  it('rejects a tampered signature with OAUTH_STATE_INVALID (timing-safe compare)', async () => {
    const svc = new TestOauthService();
    const good = svc.pubMint(ORG, USER);
    const tampered = good.replace(/[a-f0-9]$/, (c) => (c === '0' ? '1' : '0')); // flip last hex char
    await expect(svc.pubVerify(tampered)).rejects.toMatchObject({ response: { code: 'OAUTH_STATE_INVALID' } });
    // A rejected signature must NEVER reach the Redis claim.
    expect(svc.claimedKeys).toHaveLength(0);
  });

  it('rejects a replayed state with OAUTH_STATE_REPLAYED (Redis NX returns null)', async () => {
    const svc = new TestOauthService();
    const state = svc.pubMint(ORG, USER);

    // First verify wins.
    await expect(svc.pubVerify(state)).resolves.toBeDefined();
    // Second presentation: NX claim returns null → replay.
    svc.nextClaimResult = [null];
    await expect(svc.pubVerify(state)).rejects.toMatchObject({ response: { code: 'OAUTH_STATE_REPLAYED' } });
  });

  it('rejects a validly-signed state whose nonce is missing (typeof guard)', async () => {
    const svc = new TestOauthService();
    const state = signRaw({ organizationId: ORG, userId: USER, expiresAt: Date.now() + 9 * 60 * 1000 });
    await expect(svc.pubVerify(state)).rejects.toMatchObject({ response: { code: 'OAUTH_STATE_INVALID' } });
    expect(svc.claimedKeys).toHaveLength(0);
  });

  it('rejects a validly-signed state whose nonce is a non-string (typeof guard)', async () => {
    const svc = new TestOauthService();
    const state = signRaw({ organizationId: ORG, userId: USER, nonce: 12345, expiresAt: Date.now() + 9 * 60 * 1000 });
    await expect(svc.pubVerify(state)).rejects.toMatchObject({ response: { code: 'OAUTH_STATE_INVALID' } });
  });

  it('rejects an expired state with OAUTH_STATE_EXPIRED (and does not claim the nonce)', async () => {
    const svc = new TestOauthService();
    jest.useFakeTimers().setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const state = svc.pubMint(ORG, USER);
    jest.setSystemTime(new Date('2026-01-01T00:11:00Z')); // 11 min later
    await expect(svc.pubVerify(state)).rejects.toMatchObject({ response: { code: 'OAUTH_STATE_EXPIRED' } });
    expect(svc.claimedKeys).toHaveLength(0);
  });

  it('claims the nonce with a SET-NX TTL of at least STATE_TTL_MS seconds', async () => {
    const claimSpy = jest.fn().mockResolvedValue('OK');
    class TtlProbe extends TestOauthService {
      protected override claimStateNonce(key: string, ttlSeconds: number): Promise<string | null> {
        return claimSpy(key, ttlSeconds) as Promise<string | null>;
      }
    }
    const svc = new TtlProbe();
    const state = svc.pubMint(ORG, USER);
    await svc.pubVerify(state);
    expect(claimSpy).toHaveBeenCalledTimes(1);
    const [key, ttl] = claimSpy.mock.calls[0] as [string, number];
    expect(key.startsWith('kf:oauth:testvendor:state:')).toBe(true);
    expect(ttl).toBeGreaterThanOrEqual(600);
  });

  it('runs the validateExtraStateFields hook between base-field and expiry checks', async () => {
    class WithExtra extends TestOauthService {
      protected override validateExtraStateFields(payload: AuthCodeOauthStatePayload & { shop?: unknown }): void {
        if (typeof payload.shop !== 'string' || !payload.shop) {
          throw new BadRequestException({ code: 'OAUTH_STATE_INVALID', message: 'state payload missing shop' });
        }
      }
    }
    const svc = new WithExtra();
    // Missing shop → extra-field guard fires, nonce NOT claimed.
    const noShop = signRaw({ organizationId: ORG, userId: USER, nonce: 'abc123', expiresAt: Date.now() + 9 * 60 * 1000 });
    await expect(svc.pubVerify(noShop)).rejects.toMatchObject({ response: { code: 'OAUTH_STATE_INVALID', message: 'state payload missing shop' } });
    expect(svc.claimedKeys).toHaveLength(0);

    // With shop → passes through to the nonce claim.
    const withShop = signRaw({ organizationId: ORG, userId: USER, nonce: 'def456', shop: 'acme.myshopify.com', expiresAt: Date.now() + 9 * 60 * 1000 });
    await expect(svc.pubVerify(withShop)).resolves.toBeDefined();
    expect(svc.claimedKeys).toEqual(['kf:oauth:testvendor:state:def456']);
  });
});
