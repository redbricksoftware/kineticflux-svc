import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { RenewingMaterialiseContext } from '../context.js';
import { mondayEntries } from './monday.credentials.js';

/**
 * monday MONDAY_OAUTH2 resolve arm.
 *
 * What is worth pinning here is what this materialiser deliberately does NOT
 * do. monday issues no refresh token and its access tokens never expire, so the
 * arm is a pure projection: no token round-trip, no Vault write-back, and — the
 * security-relevant part — no passthrough of anything else that happens to be
 * sitting in the Vault blob or on instance.metadata.
 */

const INSTANCE_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const ORG_ID = 'org-1';
const SECRET_REF_ID = 'secret-ref-1';

const entry = mondayEntries[0];

interface CtxOpts {
  metadata?: Record<string, unknown> | null;
  parsed?: Record<string, unknown>;
  update?: jest.Mock;
}

function ctxOf(opts: CtxOpts = {}): RenewingMaterialiseContext {
  return {
    connectorInstanceId: INSTANCE_ID,
    organizationId: ORG_ID,
    instance: { organizationId: ORG_ID, metadata: opts.metadata ?? { accountId: '12345678', accountName: 'Acme Workspace' } } as ConnectorInstance,
    parsed: opts.parsed ?? { accessToken: 'at-stored' },
    secretRef: { secretRefId: SECRET_REF_ID } as RenewingMaterialiseContext['secretRef'],
    vendor: 'monday',
    authType: ConnectorAuthTypeENUM.MONDAY_OAUTH2,
    deps: {
      logger: { warn: jest.fn(), error: jest.fn() },
      secretRefService: { update: opts.update ?? jest.fn().mockResolvedValue(undefined) },
    } as unknown as RenewingMaterialiseContext['deps'],
  };
}

/**
 * `MaterialiserEntry.materialise` is typed sync-OR-Promise across the registry.
 * monday's arm is synchronous (asserted below), so narrow once here rather than
 * awaiting — an accidental Promise would fail that assertion loudly instead of
 * silently making these key-set checks compare against a thenable.
 */
function credsOf(ctx: RenewingMaterialiseContext): Record<string, unknown> {
  const envelope = entry.materialise(ctx);
  if (envelope instanceof Promise) throw new Error('monday materialiser unexpectedly returned a Promise');
  return envelope.creds as unknown as Record<string, unknown>;
}

describe('monday MONDAY_OAUTH2 materialiser', () => {
  it('is registered for MONDAY_OAUTH2 with no vendor override', () => {
    expect(mondayEntries).toHaveLength(1);
    expect(entry.authType).toBe(ConnectorAuthTypeENUM.MONDAY_OAUTH2);
    expect(entry.vendor).toBeUndefined();
  });

  it('resolves the stored accessToken into a single-field envelope', () => {
    const envelope = entry.materialise(ctxOf());
    expect(envelope).toEqual({
      authType: ConnectorAuthTypeENUM.MONDAY_OAUTH2,
      creds: { accessToken: 'at-stored' },
    });
  });

  it('throws when the vault blob carries no accessToken', () => {
    expect(() => entry.materialise(ctxOf({ parsed: {} }))).toThrow(BadRequestException);
  });

  it('throws when accessToken is present but empty', () => {
    // An empty string is a misconfiguration, not a credential — it would
    // otherwise be forwarded and produce an opaque 401 at the vendor.
    expect(() => entry.materialise(ctxOf({ parsed: { accessToken: '' } }))).toThrow(BadRequestException);
  });

  it('throws when accessToken is a non-string (a hand-edited or corrupted blob)', () => {
    expect(() => entry.materialise(ctxOf({ parsed: { accessToken: 12345 } }))).toThrow(BadRequestException);
  });

  // ── Negative controls: the projection must not become a spread ────────────

  it('does NOT forward a refreshToken that somehow appears in the vault blob', () => {
    // monday never issues one, so this can only arrive by regression or by a
    // hand-edited secret. Either way it must not cross the runner boundary.
    // This test fails if the materialiser is ever rewritten as `{ ...parsed }`.
    const creds = credsOf(ctxOf({ parsed: { accessToken: 'at-stored', refreshToken: 'rt-should-not-leak' } }));
    expect(creds).toEqual({ accessToken: 'at-stored' });
    expect(JSON.stringify(creds)).not.toContain('rt-should-not-leak');
  });

  it('does NOT forward a clientSecret that somehow appears in the vault blob', () => {
    const creds = credsOf(ctxOf({ parsed: { accessToken: 'at-stored', clientSecret: 'cs-should-not-leak' } }));
    expect(creds).toEqual({ accessToken: 'at-stored' });
    expect(JSON.stringify(creds)).not.toContain('cs-should-not-leak');
  });

  it('does NOT forward instance metadata — monday has no per-account host to route to', () => {
    const creds = credsOf(ctxOf({ metadata: { accountId: '999', accountName: 'Acme', userId: '42', grantedScope: 'boards:read' } }));
    expect(creds).toEqual({ accessToken: 'at-stored' });
  });

  it('never writes back to Vault — there is nothing to rotate', () => {
    const update = jest.fn();
    void entry.materialise(ctxOf({ update }));
    expect(update).not.toHaveBeenCalled();
  });

  it('is synchronous — no token round-trip on the resolve path', () => {
    // Guards against a future refactor quietly introducing a network call (and
    // therefore a per-run latency + failure mode) into a path that needs none.
    expect(entry.materialise(ctxOf())).not.toBeInstanceOf(Promise);
  });
});
