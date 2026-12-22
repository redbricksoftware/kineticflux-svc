import { AuthCodeOauthBaseService } from './authCodeOauthBase.service.js';
import { setConnectorAppSnapshot, type ConnectorAppRecord } from '../../connector-apps/connectorAppConfig.store.js';

/**
 * Env resolution for the OAuth connector base — the `envOr` chokepoint that all
 * ~23 authorization-code vendor services read their deployment config through.
 *
 * Two behaviours are under test here, and both are security-relevant:
 *
 *  1. **Store-first.** A platform admin's registration in `connector_oauth_apps`
 *     (DB row + Vault blob, published into the process-local snapshot) outranks
 *     the legacy `*_OAUTH_*` env vars. A row explicitly marked `enabled:false`
 *     must actually DISABLE the vendor — falling through to env there would
 *     silently resurrect the credentials the admin just turned off.
 *  2. **Shared state secret.** `*_OAUTH_STATE_SECRET` signs OUR `state`
 *     parameter, not the vendor's app registration, so it never comes from the
 *     store. A deployment may set one shared `OAUTH_STATE_SECRET` instead of 23
 *     per-vendor copies.
 *
 * Everything else must be byte-for-byte what it was before: empty string means
 * unset, an unmapped vendor reads env, and the `envRaw` seam the
 * ConfigService-based services override still decides where "env" comes from.
 */

// ─── Probes ──────────────────────────────────────────────────────────────────

/** Minimal concrete subclass exposing the protected env chokepoint. */
class ProbeService extends AuthCodeOauthBaseService {
  // Annotated `string` rather than left to infer the literal `'zendesk'`, so the
  // cross-vendor probes below can narrow it to their own prefix.
  protected readonly statePrefix: string = 'zendesk';
  protected readonly stateSecretEnvVar: string = 'ZENDESK_OAUTH_STATE_SECRET';

  /** Every Redis nonce key this probe was asked to claim, in order. */
  public claimedKeys: string[] = [];

  protected claimStateNonce(key: string, _ttlSeconds: number): Promise<string | null> {
    this.claimedKeys.push(key);
    return Promise.resolve('OK');
  }

  public read(name: string): string | undefined {
    return this.envOr(name);
  }
  public pubMint(organizationId: string, userId: string): string {
    return this.mintState({ organizationId, userId });
  }
  public pubVerify(state: string): Promise<{ organizationId: string }> {
    return this.verifyState(state);
  }
}

/**
 * Stands in for zoom/jira/quickbooks/xero, which read deployment config through
 * `ConfigService` rather than `process.env`. They override the RAW seam only —
 * store-first resolution and the shared-state-secret fallback are the base's job
 * and must still apply to them.
 */
class ConfigBackedProbe extends ProbeService {
  constructor(private readonly values: Readonly<Record<string, string | undefined>>) {
    super();
  }

  protected override envRaw(name: string): string | undefined {
    const v = this.values[name];
    return v && v.length > 0 ? v : undefined;
  }
}

// ─── Env harness ─────────────────────────────────────────────────────────────

const originals = new Map<string, string | undefined>();

/** Set (or unset, with `undefined`) an env var, remembering its original value. */
function setEnv(name: string, value: string | undefined): void {
  if (!originals.has(name)) originals.set(name, process.env[name]);
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function restoreEnv(): void {
  for (const [name, value] of originals) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  originals.clear();
}

function snapshotOf(...records: ConnectorAppRecord[]): void {
  setConnectorAppSnapshot(new Map(records.map((r) => [r.vendor, r])));
}

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const USER = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

describe('AuthCodeOauthBaseService — env resolution', () => {
  beforeEach(() => {
    // The unit tier does not load `.env`, but a sibling spec in the same worker
    // may have left these set; start every case from a known-empty baseline.
    for (const name of ['ZENDESK_OAUTH_CLIENT_ID', 'ZENDESK_OAUTH_CLIENT_SECRET', 'ZENDESK_OAUTH_REDIRECT_URI', 'ZENDESK_OAUTH_STATE_SECRET', 'OAUTH_STATE_SECRET', 'SLACK_CLIENT_ID']) {
      setEnv(name, undefined);
    }
  });

  afterEach(() => {
    restoreEnv();
    setConnectorAppSnapshot(new Map());
  });

  // ─── 1. Store-first ────────────────────────────────────────────────────────

  describe('store-first resolution', () => {
    it('serves the store value over a set env var', () => {
      setEnv('ZENDESK_OAUTH_CLIENT_ID', 'env-cid');
      snapshotOf({ vendor: 'zendesk', enabled: true, clientId: 'store-cid', clientSecret: 'store-cs', redirectUri: 'https://store.example/cb' });

      const svc = new ProbeService();
      expect(svc.read('ZENDESK_OAUTH_CLIENT_ID')).toBe('store-cid');
      expect(svc.read('ZENDESK_OAUTH_CLIENT_SECRET')).toBe('store-cs');
      expect(svc.read('ZENDESK_OAUTH_REDIRECT_URI')).toBe('https://store.example/cb');
    });

    it('falls back to env when no store record exists (the pre-migration deployment)', () => {
      setEnv('ZENDESK_OAUTH_CLIENT_ID', 'env-cid');
      snapshotOf(); // empty snapshot — every existing deployment, and every existing spec

      expect(new ProbeService().read('ZENDESK_OAUTH_CLIENT_ID')).toBe('env-cid');
    });

    it('falls back to env for a field the store record leaves unset (partial registration)', () => {
      setEnv('ZENDESK_OAUTH_REDIRECT_URI', 'https://env.example/cb');
      snapshotOf({ vendor: 'zendesk', enabled: true, clientId: 'store-cid' });

      const svc = new ProbeService();
      expect(svc.read('ZENDESK_OAUTH_CLIENT_ID')).toBe('store-cid');
      expect(svc.read('ZENDESK_OAUTH_REDIRECT_URI')).toBe('https://env.example/cb');
    });

    it('returns undefined for a DISABLED vendor even when the env var is set', () => {
      // The whole point of the enabled flag: an admin who turns a vendor off must
      // not have the legacy env credentials silently take over.
      setEnv('ZENDESK_OAUTH_CLIENT_ID', 'env-cid');
      setEnv('ZENDESK_OAUTH_CLIENT_SECRET', 'env-cs');
      setEnv('ZENDESK_OAUTH_REDIRECT_URI', 'https://env.example/cb');
      snapshotOf({ vendor: 'zendesk', enabled: false, clientId: 'store-cid', clientSecret: 'store-cs' });

      const svc = new ProbeService();
      expect(svc.read('ZENDESK_OAUTH_CLIENT_ID')).toBeUndefined();
      expect(svc.read('ZENDESK_OAUTH_CLIENT_SECRET')).toBeUndefined();
      expect(svc.read('ZENDESK_OAUTH_REDIRECT_URI')).toBeUndefined();
    });

    it('reads env for a vendor prefix the store does not map', () => {
      // Only migrated vendors are registered in the store's prefix table; the
      // other ~21 services must be completely untouched by this change.
      setEnv('SLACK_CLIENT_ID', 'slack-env-cid');
      snapshotOf({ vendor: 'zendesk', enabled: true, clientId: 'store-cid' });

      expect(new ProbeService().read('SLACK_CLIENT_ID')).toBe('slack-env-cid');
    });
  });

  // ─── 2. State secret ───────────────────────────────────────────────────────

  describe('OAuth state secret', () => {
    it('is never served from the store — it signs OUR state, not the vendor app', () => {
      setEnv('ZENDESK_OAUTH_STATE_SECRET', 'per-vendor-secret');
      snapshotOf({ vendor: 'zendesk', enabled: true, clientId: 'store-cid', clientSecret: 'store-cs' });

      expect(new ProbeService().read('ZENDESK_OAUTH_STATE_SECRET')).toBe('per-vendor-secret');
    });

    it('falls back to the shared OAUTH_STATE_SECRET when the per-vendor var is unset', () => {
      setEnv('OAUTH_STATE_SECRET', 'shared-secret');

      expect(new ProbeService().read('ZENDESK_OAUTH_STATE_SECRET')).toBe('shared-secret');
    });

    it('prefers the per-vendor var over the shared one', () => {
      setEnv('ZENDESK_OAUTH_STATE_SECRET', 'per-vendor-secret');
      setEnv('OAUTH_STATE_SECRET', 'shared-secret');

      expect(new ProbeService().read('ZENDESK_OAUTH_STATE_SECRET')).toBe('per-vendor-secret');
    });

    it('treats an EMPTY per-vendor var as unset and uses the shared one', () => {
      // `.env.example` ships `SLACK_OAUTH_STATE_SECRET=` / `GOOGLE_OAUTH_STATE_SECRET=`,
      // so a deployment that copies it has these vars SET-but-empty. Nullish
      // fallback would hand back '' here and the shared secret would never fire.
      setEnv('ZENDESK_OAUTH_STATE_SECRET', '');
      setEnv('OAUTH_STATE_SECRET', 'shared-secret');

      expect(new ProbeService().read('ZENDESK_OAUTH_STATE_SECRET')).toBe('shared-secret');
    });

    it('is undefined when neither the per-vendor nor the shared var is usable', () => {
      setEnv('ZENDESK_OAUTH_STATE_SECRET', '');
      setEnv('OAUTH_STATE_SECRET', '');

      expect(new ProbeService().read('ZENDESK_OAUTH_STATE_SECRET')).toBeUndefined();
    });

    it('still resolves for a DISABLED vendor — the store never claims state secrets', () => {
      setEnv('ZENDESK_OAUTH_STATE_SECRET', 'per-vendor-secret');
      snapshotOf({ vendor: 'zendesk', enabled: false });

      expect(new ProbeService().read('ZENDESK_OAUTH_STATE_SECRET')).toBe('per-vendor-secret');
    });

    it('signs and verifies state off the shared secret alone', () => {
      // Proves the fallback reaches the signing path (hmac() reads through
      // envOr), not just the raw getter.
      setEnv('OAUTH_STATE_SECRET', 'shared-secret');

      const svc = new ProbeService();
      return expect(svc.pubVerify(svc.pubMint(ORG, USER))).resolves.toMatchObject({ organizationId: ORG });
    });
  });

  // ─── 3. Cross-vendor state separation under a shared key ───────────────────

  describe('cross-vendor state separation', () => {
    /**
     * Two vendors that resolve the SAME HMAC key — the exact configuration the
     * shared `OAUTH_STATE_SECRET` fallback makes ordinary. The only thing
     * telling their state tokens apart is the vendor bound into the signature.
     */
    class VendorA extends ProbeService {
      protected readonly statePrefix = 'vendor-a';
    }
    class VendorB extends ProbeService {
      protected readonly statePrefix = 'vendor-b';
    }

    beforeEach(() => setEnv('OAUTH_STATE_SECRET', 'one-key-for-both-vendors'));

    it('NEGATIVE CONTROL: a state minted at vendor A does not verify at vendor B', async () => {
      // The attack this closes: start a handshake at the vendor you control,
      // then hand the resulting state to a different vendor's callback. The
      // per-vendor Redis nonce prefix cannot see this — the nonce is fresh and
      // unclaimed at B, so only the signature can reject it.
      const a = new VendorA();
      const b = new VendorB();

      const stateFromA = a.pubMint(ORG, USER);

      await expect(b.pubVerify(stateFromA)).rejects.toMatchObject({ response: { code: 'OAUTH_STATE_INVALID' } });
    });

    it('POSITIVE CONTROL: each vendor still verifies its own state', async () => {
      // Without this the negative control above would also pass if signing were
      // simply broken for everyone.
      const a = new VendorA();
      const b = new VendorB();

      await expect(a.pubVerify(a.pubMint(ORG, USER))).resolves.toMatchObject({ organizationId: ORG });
      await expect(b.pubVerify(b.pubMint(ORG, USER))).resolves.toMatchObject({ organizationId: ORG });
    });

    it('rejects at the signature, before the nonce is ever claimed', async () => {
      // Ordering matters: if the cross-vendor token were rejected only at the
      // Redis claim, the attacker would still have consumed a slot at B — and
      // a deployment without Redis would not reject it at all.
      const a = new VendorA();
      const b = new VendorB();

      await expect(b.pubVerify(a.pubMint(ORG, USER))).rejects.toMatchObject({ response: { code: 'OAUTH_STATE_INVALID' } });
      expect(b.claimedKeys).toHaveLength(0);
    });
  });

  // ─── 4. Empty-string semantics (unchanged) ─────────────────────────────────

  describe('empty-string semantics', () => {
    it('treats a set-but-empty env var as unset', () => {
      setEnv('ZENDESK_OAUTH_CLIENT_ID', '');

      expect(new ProbeService().read('ZENDESK_OAUTH_CLIENT_ID')).toBeUndefined();
    });

    it('treats an empty store value as absent and falls through to env', () => {
      setEnv('ZENDESK_OAUTH_CLIENT_ID', 'env-cid');
      snapshotOf({ vendor: 'zendesk', enabled: true, clientId: '' });

      expect(new ProbeService().read('ZENDESK_OAUTH_CLIENT_ID')).toBe('env-cid');
    });
  });

  // ─── 5. The envRaw seam (zoom/jira/quickbooks/xero) ────────────────────────

  describe('ConfigService-backed services (envRaw override)', () => {
    it('still gets store-first resolution', () => {
      snapshotOf({ vendor: 'zendesk', enabled: true, clientId: 'store-cid' });
      const svc = new ConfigBackedProbe({ ZENDESK_OAUTH_CLIENT_ID: 'config-cid' });

      expect(svc.read('ZENDESK_OAUTH_CLIENT_ID')).toBe('store-cid');
    });

    it('reads its own seam — not process.env — when the store misses', () => {
      setEnv('ZENDESK_OAUTH_CLIENT_ID', 'env-cid');
      const svc = new ConfigBackedProbe({ ZENDESK_OAUTH_CLIENT_ID: 'config-cid' });

      expect(svc.read('ZENDESK_OAUTH_CLIENT_ID')).toBe('config-cid');
    });

    it('is disabled by a disabled store record, same as everyone else', () => {
      snapshotOf({ vendor: 'zendesk', enabled: false });
      const svc = new ConfigBackedProbe({ ZENDESK_OAUTH_CLIENT_ID: 'config-cid' });

      expect(svc.read('ZENDESK_OAUTH_CLIENT_ID')).toBeUndefined();
    });

    it('gets the shared OAUTH_STATE_SECRET fallback through its own seam', () => {
      // The fallback lives in envOr, not envRaw, precisely so these four services
      // are not the only ones excluded from it.
      const svc = new ConfigBackedProbe({ OAUTH_STATE_SECRET: 'config-shared-secret' });

      expect(svc.read('ZENDESK_OAUTH_STATE_SECRET')).toBe('config-shared-secret');
    });
  });
});
