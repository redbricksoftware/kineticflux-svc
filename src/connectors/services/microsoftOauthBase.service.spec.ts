import type { Redis } from 'ioredis';
import type { Repository } from 'typeorm';
import type { Connector, ConnectorInstance } from '@kineticflux/shared-dto';
import type { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { MicrosoftOauthBaseService, type MicrosoftOauthResourceConfig, type MicrosoftOauthStatePayload } from './microsoftOauthBase.service.js';

/**
 * Cross-vendor state separation for the Microsoft OAuth family.
 *
 * `m365`, `dynamics365` and `power-bi` all read the SAME
 * `MICROSOFT_OAUTH_STATE_SECRET` — one Azure AD app registration grants tokens
 * for several Microsoft resources through separate consent flows — so the
 * shared-key precondition here is guaranteed by construction rather than
 * depending on how an operator configured the deployment. The only thing that
 * can tell their state tokens apart is the vendor bound into the signature.
 *
 * Without that binding, a state minted at the resource an attacker controls
 * verifies at another resource's callback, and the per-vendor Redis nonce
 * prefix cannot help: the token arrives with a fresh, unclaimed nonce, so the
 * SET-NX has nothing to catch.
 */

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const USER = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const STATE_SECRET = 'a'.repeat(64);

function resourceFor(statePrefix: string): MicrosoftOauthResourceConfig {
  return {
    vendor: statePrefix,
    displayName: statePrefix,
    statePrefix,
    exchangeFailedErrorCode: 'PROBE_EXCHANGE_FAILED',
    notSeededErrorCode: 'PROBE_NOT_SEEDED',
    notConfiguredErrorCode: 'PROBE_NOT_CONFIGURED',
  };
}

/**
 * Minimal concrete subclass exposing the protected state surface.
 *
 * The four non-Redis constructor dependencies are cast placeholders on purpose:
 * the mint/verify path under test touches none of them, and supplying real
 * mocks would only obscure which collaborator actually matters here (Redis, for
 * the nonce claim).
 */
class ProbeService extends MicrosoftOauthBaseService {
  protected readonly resource: MicrosoftOauthResourceConfig;

  constructor(statePrefix: string, redis: Redis) {
    super(undefined as unknown as Repository<Connector>, undefined as unknown as Repository<ConnectorInstance>, undefined as unknown as SecretRefService, undefined as unknown as KFEventEmitterV2, redis);
    this.resource = resourceFor(statePrefix);
  }

  protected redirectUri(): string | undefined {
    return 'https://example.test/cb';
  }

  protected buildScope(): string {
    return 'offline_access';
  }

  public pubMint(nonce: string): string {
    return this.mintState({ organizationId: ORG, userId: USER, nonce, expiresAt: Date.now() + 9 * 60 * 1000 });
  }

  public pubVerify(state: string): Promise<MicrosoftOauthStatePayload> {
    return this.verifyState(state);
  }
}

interface Probe {
  svc: ProbeService;
  /** Every Redis nonce key this probe was asked to claim, in order. */
  claimedKeys: string[];
}

function makeProbe(statePrefix: string): Probe {
  const claimedKeys: string[] = [];
  const redis = {
    set: (key: string): Promise<string | null> => {
      claimedKeys.push(key);
      return Promise.resolve('OK');
    },
  };
  return { svc: new ProbeService(statePrefix, redis as unknown as Redis), claimedKeys };
}

describe('MicrosoftOauthBaseService — cross-vendor state separation', () => {
  let prevSecret: string | undefined;

  beforeEach(() => {
    prevSecret = process.env.MICROSOFT_OAUTH_STATE_SECRET;
    process.env.MICROSOFT_OAUTH_STATE_SECRET = STATE_SECRET;
  });

  afterEach(() => {
    if (prevSecret === undefined) delete process.env.MICROSOFT_OAUTH_STATE_SECRET;
    else process.env.MICROSOFT_OAUTH_STATE_SECRET = prevSecret;
  });

  it('NEGATIVE CONTROL: a state minted for m365 does not verify at dynamics365', async () => {
    // The attack: consent on the resource you control, then hand the resulting
    // state to a different resource's callback to land an instance there.
    const m365 = makeProbe('microsoft');
    const dynamics = makeProbe('dynamics365');

    const stateFromM365 = m365.svc.pubMint('nonce-from-m365-0123456789abcdef');

    await expect(dynamics.svc.pubVerify(stateFromM365)).rejects.toMatchObject({ response: { code: 'OAUTH_STATE_INVALID' } });
  });

  it('NEGATIVE CONTROL: holds for the power-bi pairing too', async () => {
    // Asserted per PAIR rather than once: the three resources share one secret,
    // so each direction is its own reachable path.
    const powerBi = makeProbe('power-bi');
    const dynamics = makeProbe('dynamics365');

    await expect(dynamics.svc.pubVerify(powerBi.svc.pubMint('nonce-from-powerbi-0123456789ab'))).rejects.toMatchObject({ response: { code: 'OAUTH_STATE_INVALID' } });
    await expect(powerBi.svc.pubVerify(dynamics.svc.pubMint('nonce-from-dynamics-0123456789'))).rejects.toMatchObject({ response: { code: 'OAUTH_STATE_INVALID' } });
  });

  it('POSITIVE CONTROL: each resource still verifies its own state', async () => {
    // Without this, the negative controls above would also pass if signing were
    // simply broken for everyone.
    for (const prefix of ['microsoft', 'dynamics365', 'power-bi']) {
      const probe = makeProbe(prefix);
      const state = probe.svc.pubMint(`nonce-${prefix}-0123456789abcdef`);

      await expect(probe.svc.pubVerify(state)).resolves.toMatchObject({ organizationId: ORG, userId: USER });
      expect(probe.claimedKeys).toEqual([`kf:oauth:${prefix}:state:nonce-${prefix}-0123456789abcdef`]);
    }
  });

  it('rejects at the signature, before the nonce is ever claimed', async () => {
    // Ordering matters: rejected only at the Redis claim, the cross-vendor token
    // would still burn a nonce slot at the target — and a deployment with Redis
    // unavailable would not reject it at all.
    const m365 = makeProbe('microsoft');
    const dynamics = makeProbe('dynamics365');

    await expect(dynamics.svc.pubVerify(m365.svc.pubMint('nonce-ordering-0123456789abcd'))).rejects.toMatchObject({ response: { code: 'OAUTH_STATE_INVALID' } });

    expect(dynamics.claimedKeys).toHaveLength(0);
  });
});
