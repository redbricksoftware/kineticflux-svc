/**
 * envelope-1-2 (type-safety) — compiler-enforcement pin for the vendor-specific
 * API_KEY arms of `ResolvedConnectorCredentialsEnvelope`.
 *
 * The generic API_KEY arm carries `vendor?: undefined`, so a vendor-tagged
 * object (jobvite / trello / copper / … / zoho / yotpo) can no longer fall
 * through to it and silently bypass its dedicated arm's creds-shape check. That
 * matters precisely BECAUSE `ResolvedApiKeyCredentials` is the wide
 * `Record<string, unknown>` (SVC-BUG-319, deliberately un-narrowed): without the
 * discriminant, a materialiser returning the WRONG `Resolved<Vendor>Credentials`
 * would still structurally satisfy the generic arm and typecheck.
 *
 * This is primarily a TYPE-LEVEL test: the `@ts-expect-error` directives below
 * are the assertions, verified by the `tsc -p tsconfig.test.json` gate
 * (`npm run typecheck`, folded into `npm test`). Because `tsconfig.test.json`
 * includes `src/**\/*`, these directives are checked on every typecheck.
 *
 * MUTATION KILL: delete `vendor?: undefined` from the generic API_KEY arm in
 * envelope.ts and the wrong-shape objects below compile again (they re-match the
 * generic arm) — each `@ts-expect-error` then becomes an UNUSED directive and
 * tsc reports TS2578, failing the gate. That is what proves this test catches a
 * regression rather than passing vacuously.
 *
 * A runtime `it()` keeps the file a non-vacuous jest suite (N>0) and pins the
 * shapes of the positively-typed values.
 */
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ResolvedConnectorCredentialsEnvelope } from './envelope.js';

/** Sink that only accepts a well-formed envelope; its argument is the assertion. */
function acceptEnvelope(envelope: ResolvedConnectorCredentialsEnvelope): ResolvedConnectorCredentialsEnvelope {
  return envelope;
}

// ── POSITIVE: a correctly-shaped vendor-specific arm typechecks. ─────────────
const validJobvite = acceptEnvelope({
  vendor: 'jobvite',
  authType: ConnectorAuthTypeENUM.API_KEY,
  creds: { apiKey: 'jv-key', apiSecret: 'jv-secret' },
});

// ── POSITIVE: a vendorless generic API_KEY object still typechecks — the wide
//    SVC-BUG-319 record is intact (absent `vendor` satisfies `vendor?: undefined`).
const validGeneric = acceptEnvelope({
  authType: ConnectorAuthTypeENUM.API_KEY,
  creds: { apiKey: 'stripe-key', account: 'acct_123', extra: 42 },
});

// ── NEGATIVE: a vendor-tagged API_KEY object with the WRONG creds shape must be
//    REJECTED. `{ apiKey, token }` is a real, valid record (it is trello's exact
//    shape) but wrong for jobvite (which needs `apiSecret`), so it can neither
//    match the jobvite arm (shape mismatch) nor fall through to the generic arm
//    (its `vendor` is set). Without `vendor?: undefined` this would compile.
// @ts-expect-error envelope-1-2: wrong-shape jobvite creds must NOT fall through to the generic API_KEY arm
acceptEnvelope({ vendor: 'jobvite', authType: ConnectorAuthTypeENUM.API_KEY, creds: { apiKey: 'k', token: 't' } });

// ── NEGATIVE: second vendor. `{ apiKey, email }` is copper's exact shape but
//    wrong for trello (which needs `token`) — again rejected on both counts.
// @ts-expect-error envelope-1-2: wrong-shape trello creds must NOT fall through to the generic API_KEY arm
acceptEnvelope({ vendor: 'trello', authType: ConnectorAuthTypeENUM.API_KEY, creds: { apiKey: 'k', email: 'x@y.z' } });

describe('ResolvedConnectorCredentialsEnvelope — API_KEY vendor discriminant (envelope-1-2)', () => {
  it('accepts a correctly-shaped vendor arm and a vendorless generic API_KEY object', () => {
    // The `@ts-expect-error` directives above are the type-level assertions
    // (checked by tsc). These runtime assertions pin the positively-typed
    // values' shapes so the suite is non-vacuous.
    expect(validJobvite).toEqual({
      vendor: 'jobvite',
      authType: ConnectorAuthTypeENUM.API_KEY,
      creds: { apiKey: 'jv-key', apiSecret: 'jv-secret' },
    });
    expect(validGeneric.authType).toBe(ConnectorAuthTypeENUM.API_KEY);
    expect((validGeneric.creds as Record<string, unknown>).account).toBe('acct_123');
  });
});
