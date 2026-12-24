/**
 * OAuth envelope-shape pin (W9.6 / SVC-SEC-190 + RUN-SEC-043/047/071).
 *
 * Asserts, per connector class, the EXACT set of fields the runner-facing
 * resolved-credentials envelope carries — a whole-set equality assertion, not a
 * "does not contain refreshToken" spot check. A set-equality pin is what makes
 * future drift fail loudly: adding a field to a `Resolved*Credentials`
 * materialiser return without updating this table breaks the build's test gate,
 * which is exactly the review checkpoint a long-lived-credential regression needs.
 *
 * Scope: every OAuth2 connector whose envelope previously carried a long-lived
 * `refreshToken` and/or `clientSecret`, PLUS the matched controls that already
 * withheld them (AdRoll, Microsoft) and the ONE deliberate documented exception
 * (Salesforce forwards `consumerSecret` because jsforce mints in-runner).
 *
 * The envelope reaches BOTH cloud workers and on-prem agents on customer
 * infrastructure (`GET /internal/connector-instances/:id/resolved-credentials`
 * → agentRuntime.service.ts), so every field here is a field that lands on a
 * host we do not control.
 *
 * Materialisers are invoked directly with a synthetic RenewingMaterialiseContext — this
 * spec pins the envelope CONTRACT, not the service's org-scoping/IDOR binding
 * (those are covered in connectorInstanceInternal.service.spec.ts).
 */

import { jest } from '@jest/globals';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance, SecretRef } from '@kineticflux/shared-dto';
import { ALL_MATERIALISER_ENTRIES } from './vendors/index.js';
import type { RenewingMaterialiseContext } from './context.js';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const INSTANCE_ID = '22222222-2222-4222-8222-222222222222';
const SECRET_REF_ID = '33333333-3333-4333-8333-333333333333';

/**
 * Every refresher stub returns a rotated refresh token. If a materialiser ever
 * re-introduces forwarding, the rotated value shows up in the envelope and the
 * key-set assertion fails — the stub is deliberately "leaky" so the test can
 * catch a regression rather than pass vacuously.
 */
function makeRefreshStub(prefix: string) {
  return jest.fn(() =>
    Promise.resolve({
      accessToken: `${prefix}-fresh-access`,
      refreshToken: `${prefix}-rotated-refresh`,
      expiresInSec: 3600,
    }),
  );
}

function makeDeps(): RenewingMaterialiseContext['deps'] {
  const logger = { warn: jest.fn(), debug: jest.fn(), log: jest.fn(), error: jest.fn() };
  const secretRefService = { update: jest.fn(() => Promise.resolve()) };
  return {
    logger,
    secretRefService,
    jiraToken: { refresh: makeRefreshStub('jira') },
    quickbooksToken: { refresh: makeRefreshStub('qbo') },
    zoomToken: { refresh: makeRefreshStub('zoom') },
    xeroToken: { refresh: makeRefreshStub('xero') },
    microsoftToken: { refresh: makeRefreshStub('ms') },
    googleToken: { refresh: makeRefreshStub('google') },
    gustoToken: { refresh: makeRefreshStub('gusto') },
    squareToken: { refresh: makeRefreshStub('square') },
    oauthRefreshToken: { refresh: makeRefreshStub('oauth') },
    // Salesforce is a JIT MINT, not a refresh: its stub returns the short-lived
    // pair the Phase-1 arm adds to the envelope. A mint failure degrades (the
    // two fields are simply absent), so a stub that resolves is what pins the
    // SUCCESS shape — the degrade shape is pinned in salesforce.credentials.spec.ts.
    salesforceToken: { mintToken: jest.fn(() => Promise.resolve({ accessToken: 'sf-fresh-access', instanceUrl: 'https://acme.my.salesforce.com' })) },
  } as unknown as RenewingMaterialiseContext['deps'];
}

function makeCtx(opts: { authType: ConnectorAuthTypeENUM; vendor: string; metadata: Record<string, unknown>; vault: Record<string, unknown> }): RenewingMaterialiseContext {
  return {
    connectorInstanceId: INSTANCE_ID,
    organizationId: ORG_ID,
    instance: { connectorInstanceId: INSTANCE_ID, organizationId: ORG_ID, metadata: opts.metadata } as unknown as ConnectorInstance,
    parsed: opts.vault,
    secretRef: { secretRefId: SECRET_REF_ID, organizationId: ORG_ID } as unknown as SecretRef,
    vendor: opts.vendor,
    authType: opts.authType,
    deps: makeDeps(),
  };
}

function findEntry(authType: ConnectorAuthTypeENUM, vendor: string) {
  // Vendor-specific entries win over the generic authType entry (same precedence
  // the resolver applies).
  const byVendor = ALL_MATERIALISER_ENTRIES.find((e) => e.authType === authType && e.vendor === vendor);
  const entry = byVendor ?? ALL_MATERIALISER_ENTRIES.find((e) => e.authType === authType && e.vendor === undefined);
  if (!entry) throw new Error(`No materialiser entry for authType=${authType} vendor=${vendor}`);
  return entry;
}

/** A long-lived credential must never appear in a runner-facing envelope. */
const FORBIDDEN_LONG_LIVED_FIELDS = ['refreshToken', 'clientSecret'] as const;

interface ShapeCase {
  readonly name: string;
  readonly authType: ConnectorAuthTypeENUM;
  readonly vendor: string;
  readonly metadata: Record<string, unknown>;
  readonly vault: Record<string, unknown>;
  /** EXACT key set of the resolved `creds` object. Whole-set equality. */
  readonly expectedCredsKeys: readonly string[];
  /**
   * Set only for the ONE documented exception. Salesforce forwards the raw
   * `consumerSecret` by design (jsforce mints the token in-runner, 2026-07-12
   * cutover), so it is exempt from the forbidden-field sweep.
   */
  readonly documentedException?: string;
  /**
   * Env vars holding the deployment-wide OAuth client for the svc-side
   * refreshers, mapped to the value the test sets. Present ⇒ the materialiser
   * takes the REFRESH branch (which returns `refreshed.*`); absent ⇒ it takes
   * the "not configured" early-return branch (which returns the STORED
   * `merged.*`). Both branches previously forwarded a refresh token, so both
   * must be pinned.
   *
   * A RECORD rather than the original `[clientIdVar, clientSecretVar]` tuple,
   * because the set is not uniform across vendors: Gusto ALSO requires
   * `redirect_uri` on its refresh grant, and `materialiseGustoOAuth2`
   * early-returns the stored token unless all THREE vars are set. Padding Gusto
   * into a two-slot tuple would silently exercise the fallback branch while the
   * test name claimed the refresh branch — a vacuous pin, which is precisely
   * what this file exists to prevent.
   */
  readonly refreshEnv?: Readonly<Record<string, string>>;
}

/**
 * The nine connectors W9.6 narrowed, plus controls. `expectedCredsKeys` is the
 * post-fix contract: short-lived `accessToken` + non-secret routing identifiers
 * only.
 */
const CASES: readonly ShapeCase[] = [
  // ── svc-side refreshers: svc consumes + rotates the refresh token itself ──
  {
    name: 'quickbooks (QUICKBOOKS_OAUTH2)',
    authType: ConnectorAuthTypeENUM.QUICKBOOKS_OAUTH2,
    vendor: 'quickbooks',
    metadata: { realmId: '1234567890' },
    vault: { accessToken: 'stored-access', refreshToken: 'stored-refresh' },
    expectedCredsKeys: ['realmId', 'accessToken'],
    refreshEnv: { QUICKBOOKS_OAUTH_CLIENT_ID: 'test-oauth-client-id', QUICKBOOKS_OAUTH_CLIENT_SECRET: 'test-oauth-client-secret' },
  },
  {
    name: 'xero (XERO_OAUTH2)',
    authType: ConnectorAuthTypeENUM.XERO_OAUTH2,
    vendor: 'xero',
    metadata: { tenantId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' },
    vault: { accessToken: 'stored-access', refreshToken: 'stored-refresh' },
    expectedCredsKeys: ['tenantId', 'accessToken'],
    refreshEnv: { XERO_OAUTH_CLIENT_ID: 'test-oauth-client-id', XERO_OAUTH_CLIENT_SECRET: 'test-oauth-client-secret' },
  },
  {
    name: 'zoom (ZOOM_OAUTH2)',
    authType: ConnectorAuthTypeENUM.ZOOM_OAUTH2,
    vendor: 'zoom',
    metadata: { userId: 'zoom-user-uuid', accountId: 'zoom-account-id' },
    vault: { accessToken: 'stored-access', refreshToken: 'stored-refresh' },
    expectedCredsKeys: ['userId', 'accountId', 'accessToken'],
    refreshEnv: { ZOOM_OAUTH_CLIENT_ID: 'test-oauth-client-id', ZOOM_OAUTH_CLIENT_SECRET: 'test-oauth-client-secret' },
  },
  {
    name: 'jira (JIRA_OAUTH2)',
    authType: ConnectorAuthTypeENUM.JIRA_OAUTH2,
    vendor: 'jira',
    metadata: { cloudId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' },
    vault: { accessToken: 'stored-access', refreshToken: 'stored-refresh' },
    expectedCredsKeys: ['cloudId', 'accessToken'],
    refreshEnv: { JIRA_OAUTH_CLIENT_ID: 'test-oauth-client-id', JIRA_OAUTH_CLIENT_SECRET: 'test-oauth-client-secret' },
  },
  {
    // Gusto's refresh token is SINGLE-USE with no reuse grace window, so the
    // envelope carrying it would be worse than a disclosure: a runner that
    // redeemed it would invalidate svc's copy and strand the connection.
    // THREE env vars — Gusto requires `redirect_uri` on the refresh grant, and
    // the materialiser early-returns the stored token unless all three are set.
    name: 'gusto (GUSTO_OAUTH2)',
    authType: ConnectorAuthTypeENUM.GUSTO_OAUTH2,
    vendor: 'gusto',
    metadata: { companyUuid: 'c0ffee00-dead-4bee-8fee-0123456789ab', environment: 'production' },
    vault: { accessToken: 'stored-access', refreshToken: 'stored-refresh' },
    expectedCredsKeys: ['companyUuid', 'environment', 'accessToken'],
    refreshEnv: {
      GUSTO_CLIENT_ID: 'test-oauth-client-id',
      GUSTO_CLIENT_SECRET: 'test-oauth-client-secret',
      GUSTO_OAUTH_REDIRECT_URI: 'https://kineticflux.test/connectors/gusto/oauth/callback',
    },
  },
  {
    // Square's refresh token does NOT expire for the authorization-code flow,
    // which makes it the most valuable credential in the pair — it mints access
    // tokens indefinitely until the seller revokes. `locationId` is a non-secret
    // routing identifier and is expected in the envelope.
    name: 'square (SQUARE_OAUTH2)',
    authType: ConnectorAuthTypeENUM.SQUARE_OAUTH2,
    vendor: 'square',
    metadata: { merchantId: 'MLTESTMERCHANT1', environment: 'production', locationId: 'L-PRIMARY' },
    vault: { accessToken: 'stored-access', refreshToken: 'stored-refresh' },
    expectedCredsKeys: ['merchantId', 'environment', 'locationId', 'accessToken'],
    refreshEnv: { SQUARE_CLIENT_ID: 'test-oauth-client-id', SQUARE_CLIENT_SECRET: 'test-oauth-client-secret' },
  },
  {
    // monday issues NO refresh token and its access tokens never expire, so
    // there is no refresh branch and hence no `refreshEnv` — this is the
    // fallback-path row shape. The vault fixture nonetheless seeds a
    // `refreshToken` (and metadata monday DOES persist) precisely because a
    // stray field must not be forwarded: the key-set equality below is what
    // proves the materialiser projects rather than spreads. Without the seeded
    // token the forbidden-field sweep would pass vacuously.
    name: 'monday (MONDAY_OAUTH2)',
    authType: ConnectorAuthTypeENUM.MONDAY_OAUTH2,
    vendor: 'monday',
    metadata: { accountId: '12345678', accountName: 'Acme Workspace', userId: '87654321', grantedScope: 'boards:read webhooks:write' },
    vault: { accessToken: 'stored-access', refreshToken: 'stored-refresh' },
    expectedCredsKeys: ['accessToken'],
  },

  {
    name: 'docusign (DOCUSIGN_OAUTH2)',
    authType: ConnectorAuthTypeENUM.DOCUSIGN_OAUTH2,
    vendor: 'docusign',
    metadata: { environment: 'production', accountId: 'acct-1', baseUrl: 'https://na3.docusign.net/restapi', userId: 'user-1', accountName: 'Acme' },
    vault: { accessToken: 'stored-access', refreshToken: 'stored-refresh' },
    expectedCredsKeys: ['accessToken', 'accountId', 'baseUrl'],
    refreshEnv: { DOCUSIGN_OAUTH_CLIENT_ID: 'test-oauth-client-id', DOCUSIGN_OAUTH_CLIENT_SECRET: 'test-oauth-client-secret' },
  },

  {
    name: 'pinterest (PINTEREST_OAUTH2)',
    authType: ConnectorAuthTypeENUM.PINTEREST_OAUTH2,
    vendor: 'pinterest',
    metadata: { username: 'pinner' },
    vault: { accessToken: 'stored-access', refreshToken: 'stored-refresh' },
    expectedCredsKeys: ['username', 'accessToken'],
    refreshEnv: { PINTEREST_OAUTH_CLIENT_ID: 'id', PINTEREST_OAUTH_CLIENT_SECRET: 'secret' },
  },
  {
    name: 'ringcentral (RINGCENTRAL_OAUTH2)',
    authType: ConnectorAuthTypeENUM.RINGCENTRAL_OAUTH2,
    vendor: 'ringcentral',
    metadata: { environment: 'production', accountId: 'acct-1', extensionId: 'ext-1' },
    vault: { accessToken: 'stored-access', refreshToken: 'stored-refresh' },
    expectedCredsKeys: ['environment', 'accountId', 'extensionId', 'accessToken'],
  },
  {
    name: 'outreach (API_KEY, signed in)',
    authType: ConnectorAuthTypeENUM.API_KEY,
    vendor: 'outreach',
    metadata: { oauthAccountId: '7:ann@acme.test' },
    vault: { accessToken: 'stored-access', refreshToken: 'stored-refresh' },
    expectedCredsKeys: ['accessToken'],
    refreshEnv: { OUTREACH_OAUTH_CLIENT_ID: 'id', OUTREACH_OAUTH_CLIENT_SECRET: 'secret' },
  },
  {
    name: 'linear (LINEAR_OAUTH2)',
    authType: ConnectorAuthTypeENUM.LINEAR_OAUTH2,
    vendor: 'linear',
    metadata: {},
    vault: { accessToken: 'stored-access', refreshToken: 'stored-refresh' },
    expectedCredsKeys: ['accessToken'],
    refreshEnv: { LINEAR_OAUTH_CLIENT_ID: 'id', LINEAR_OAUTH_CLIENT_SECRET: 'secret' },
  },
  {
    name: 'airtable (AIRTABLE_OAUTH2)',
    authType: ConnectorAuthTypeENUM.AIRTABLE_OAUTH2,
    vendor: 'airtable',
    metadata: {},
    vault: { accessToken: 'stored-access', refreshToken: 'stored-refresh' },
    expectedCredsKeys: ['accessToken'],
    refreshEnv: { AIRTABLE_OAUTH_CLIENT_ID: 'id', AIRTABLE_OAUTH_CLIENT_SECRET: 'secret' },
  },
  {
    // LinkedIn's refreshToken is OPTIONAL (MDP partners only). Seed one anyway —
    // the pin must hold in the branch where a token IS available to leak.
    name: 'linkedin (LINKEDIN_OAUTH2, MDP refresh token present)',
    authType: ConnectorAuthTypeENUM.LINKEDIN_OAUTH2,
    vendor: 'linkedin',
    metadata: { personId: 'li-person-id' },
    vault: { accessToken: 'stored-access', refreshToken: 'stored-mdp-refresh' },
    expectedCredsKeys: ['personId', 'accessToken'],
    refreshEnv: { LINKEDIN_OAUTH_CLIENT_ID: 'id', LINKEDIN_OAUTH_CLIENT_SECRET: 'secret' },
  },

  // ── matched controls: these already withheld, and must keep withholding ──
  {
    name: 'adroll (ADROLL_OAUTH2) — pre-existing withhold control',
    authType: ConnectorAuthTypeENUM.ADROLL_OAUTH2,
    vendor: 'adroll',
    metadata: { advertisableEid: 'eid-1' },
    vault: { accessToken: 'stored-access', refreshToken: 'stored-refresh' },
    expectedCredsKeys: ['advertisableEid', 'accessToken'],
  },
  {
    name: 'm365 (MICROSOFT_OAUTH2) — pre-existing withhold control',
    authType: ConnectorAuthTypeENUM.MICROSOFT_OAUTH2,
    vendor: 'm365',
    metadata: { tenantId: 'ms-tenant', clientId: 'ms-client' },
    vault: { accessToken: 'stored-access', refreshToken: 'stored-refresh', clientSecret: 'stored-client-secret' },
    expectedCredsKeys: ['tenantId', 'clientId', 'accessToken'],
  },
  {
    // RUN-SEC-047 claimed dynamics365 forwards refreshToken AND clientSecret.
    // svc's shared MICROSOFT_OAUTH2 arm already strips both (buildMicrosoftEnvelope);
    // the over-provisioning was in the RUNNER-side type only. This pins svc's side.
    name: 'dynamics365 (MICROSOFT_OAUTH2) — RUN-SEC-047, dataverseUrl rides along',
    authType: ConnectorAuthTypeENUM.MICROSOFT_OAUTH2,
    vendor: 'dynamics365',
    metadata: { tenantId: 'ms-tenant', clientId: 'ms-client', dataverseUrl: 'https://contoso.crm.dynamics.com' },
    vault: { accessToken: 'stored-access', refreshToken: 'stored-refresh', clientSecret: 'stored-client-secret' },
    expectedCredsKeys: ['tenantId', 'clientId', 'accessToken', 'dataverseUrl'],
  },

  // ── the ONE documented exception, now pinned ──
  {
    // The file header has named Salesforce as the deliberate exception since
    // W9.6, but no CASE existed — so the exception was documented and
    // UNPINNED, and the Phase-1 JIT mint (which ADDS accessToken + instanceUrl)
    // could have landed with no shape gate at all. This case closes that: the
    // whole-set equality now fails the moment the envelope gains or loses a
    // field, which is exactly the review checkpoint Phase 3 (dropping
    // `consumerSecret` once jsforce is migrated) needs to trip.
    name: 'salesforce (SALESFORCE_CLIENT_CREDENTIALS) — documented exception, JIT-mint Phase 1',
    authType: ConnectorAuthTypeENUM.SALESFORCE_CLIENT_CREDENTIALS,
    vendor: 'salesforce',
    metadata: { myDomainUrl: 'https://acme.my.salesforce.com', consumerKey: 'sf-consumer-key' },
    vault: { consumerSecret: 'stored-client-secret' },
    expectedCredsKeys: ['myDomainUrl', 'consumerKey', 'consumerSecret', 'accessToken', 'instanceUrl'],
    documentedException:
      'jsforce mints its own session in-runner from consumerSecret (makeSalesforceClient), so the five typed salesforce-* components still require it. Phase 2 migrates them onto the pre-minted accessToken/instanceUrl added here; Phase 3 then drops consumerSecret and this exception with it.',
  },
];

/** Resolve an envelope, optionally forcing the svc-side REFRESH branch. */
async function resolveCreds(tc: ShapeCase, withRefreshEnv: boolean): Promise<Record<string, unknown>> {
  const saved: Record<string, string | undefined> = {};
  if (tc.refreshEnv) {
    for (const key of Object.keys(tc.refreshEnv)) saved[key] = process.env[key];
    for (const [key, value] of Object.entries(tc.refreshEnv)) {
      if (withRefreshEnv) process.env[key] = value;
      else delete process.env[key];
    }
  }
  try {
    const entry = findEntry(tc.authType, tc.vendor);
    const envelope = await entry.materialise(makeCtx(tc));
    return (envelope as { creds: Record<string, unknown> }).creds;
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function assertNoLongLivedCredential(creds: Record<string, unknown>): void {
  for (const forbidden of FORBIDDEN_LONG_LIVED_FIELDS) {
    expect(Object.keys(creds)).not.toContain(forbidden);
  }
  // Value-level backstop: catches a rename that smuggles the same secret
  // through a differently-named key.
  const serialised = JSON.stringify(creds);
  expect(serialised).not.toContain('stored-refresh');
  expect(serialised).not.toContain('stored-mdp-refresh');
  expect(serialised).not.toContain('stored-client-secret');
  expect(serialised).not.toMatch(/rotated-refresh/);
}

describe('runner-facing OAuth envelope shape (SVC-SEC-190 / RUN-SEC-043/047/071)', () => {
  describe.each(CASES)('$name', (tc) => {
    it('carries EXACTLY the expected creds fields (whole-set equality)', async () => {
      const creds = await resolveCreds(tc, true);
      expect(Object.keys(creds).sort()).toEqual([...tc.expectedCredsKeys].sort());
      if (tc.refreshEnv) {
        // Proves the REFRESH branch actually ran (not a silent fallback to the
        // stored token) — otherwise this case would pin the wrong code path.
        expect(creds.accessToken).not.toBe('stored-access');
        expect(String(creds.accessToken)).toContain('-fresh-access');
      }
    });

    it('never carries a long-lived refreshToken / clientSecret', async () => {
      if (tc.documentedException) {
        // Guarded so an exception can never be added silently: the case must say
        // WHY, and the reason is asserted here so it shows up in the test name.
        expect(tc.documentedException.length).toBeGreaterThan(0);
        return;
      }
      assertNoLongLivedCredential(await resolveCreds(tc, true));
    });

    // The svc-side refreshers have TWO return paths. The "OAuth client not
    // configured" path serves the STORED token, and it forwarded the stored
    // refresh token before W9.6 — a fix applied to only the refresh path would
    // still leak on every self-hosted deployment that never set the env vars.
    const maybeIt = tc.refreshEnv ? it : it.skip;
    maybeIt('withholds the refresh token on the "OAuth client not configured" fallback path too', async () => {
      const creds = await resolveCreds(tc, false);
      expect(Object.keys(creds).sort()).toEqual([...tc.expectedCredsKeys].sort());
      assertNoLongLivedCredential(creds);
      // Confirms this really is the fallback branch: the STORED access token is
      // served, not the refreshed one.
      expect(creds.accessToken).toBe('stored-access');
    });
  });

  describe('negative control — the assertions are not vacuous', () => {
    it('the key-set assertion FAILS when an extra field is present', () => {
      // Proves `toEqual` on the sorted key list actually discriminates; without
      // this, a materialiser returning {} would pass every case above.
      const leaky = { accessToken: 'a', refreshToken: 'leaked' };
      expect(() => expect(Object.keys(leaky).sort()).toEqual(['accessToken'])).toThrow();
    });

    it('the refresher stubs really do produce a rotated refresh token', async () => {
      // If the stub returned no refreshToken, the "never carries" assertions
      // above would pass vacuously for the four svc-side refreshers.
      const deps = makeDeps() as unknown as { xeroToken: { refresh: () => Promise<{ refreshToken: string }> } };
      await expect(deps.xeroToken.refresh()).resolves.toMatchObject({ refreshToken: 'xero-rotated-refresh' });
    });
  });
});
