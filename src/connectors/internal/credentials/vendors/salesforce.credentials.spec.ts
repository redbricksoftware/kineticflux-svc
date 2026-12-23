import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { RenewingMaterialiseContext } from '../context.js';
import type { ResolvedConnectorCredentialsEnvelope } from '../envelope.js';
import { salesforceEntries } from './salesforce.credentials.js';

/**
 * Connector depth campaign — class-1 async-mint, PHASE 1 for Salesforce.
 *
 * Pins the two properties that make this arm ADDITIVE rather than a cutover:
 *  1. `accessToken` + `instanceUrl` are added on a successful mint, and the
 *     pre-existing fields (`myDomainUrl`, `consumerKey`, `consumerSecret`) are
 *     unchanged — jsforce's in-runner mint keeps working untouched.
 *  2. A mint failure DEGRADES to the exact pre-Phase-1 envelope instead of
 *     failing resolution, so a Salesforce token-endpoint outage can never take
 *     the five typed `salesforce-*` components down with it.
 *
 * The negative control asserts the new minted fields carry no trace of
 * `consumerSecret` — i.e. that the mint returns a distinct short-lived
 * credential rather than smuggling the long-lived one under a new name.
 * (`consumerSecret` itself remains in the envelope by design until Phase 3;
 * see the header on salesforce.credentials.ts.)
 */

const INSTANCE_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const MY_DOMAIN_URL = 'https://acme.my.salesforce.com';
const CONSUMER_KEY = 'consumer-key-123';
const CONSUMER_SECRET = 'consumer-secret-456';
const ACCESS_TOKEN = 'minted-sf-access-token-789';
const INSTANCE_URL = 'https://acme.my.salesforce.com';

const entry = salesforceEntries[0];

async function materialise(ctx: RenewingMaterialiseContext): Promise<ResolvedConnectorCredentialsEnvelope> {
  return entry.materialise(ctx);
}

function ctxOf(opts: { metadata: Record<string, unknown> | null; parsed: Record<string, unknown>; mintToken: jest.Mock; warn?: jest.Mock }): RenewingMaterialiseContext {
  return {
    connectorInstanceId: INSTANCE_ID,
    organizationId: 'org-1',
    instance: { metadata: opts.metadata } as ConnectorInstance,
    parsed: opts.parsed,
    secretRef: {} as RenewingMaterialiseContext['secretRef'],
    vendor: 'salesforce',
    authType: ConnectorAuthTypeENUM.SALESFORCE_CLIENT_CREDENTIALS,
    deps: {
      logger: { warn: opts.warn ?? jest.fn(), debug: jest.fn(), log: jest.fn(), error: jest.fn() },
      salesforceToken: { mintToken: opts.mintToken },
    } as unknown as RenewingMaterialiseContext['deps'],
  };
}

const LEGACY_CREDS = { myDomainUrl: MY_DOMAIN_URL, consumerKey: CONSUMER_KEY, consumerSecret: CONSUMER_SECRET };

describe('salesforce SALESFORCE_CLIENT_CREDENTIALS materialiser (class-1 async-mint, Phase 1)', () => {
  it('registers under SALESFORCE_CLIENT_CREDENTIALS with no vendor override', () => {
    expect(entry.authType).toBe(ConnectorAuthTypeENUM.SALESFORCE_CLIENT_CREDENTIALS);
    expect(entry.vendor).toBeUndefined();
  });

  it('success: ADDS accessToken + instanceUrl while keeping every pre-Phase-1 field — whole-set equality', async () => {
    const mintToken = jest.fn().mockResolvedValue({ accessToken: ACCESS_TOKEN, instanceUrl: INSTANCE_URL });
    const env = await materialise(ctxOf({ metadata: { myDomainUrl: MY_DOMAIN_URL, consumerKey: CONSUMER_KEY }, parsed: { consumerSecret: CONSUMER_SECRET }, mintToken }));

    expect(env.authType).toBe(ConnectorAuthTypeENUM.SALESFORCE_CLIENT_CREDENTIALS);
    expect(env.creds).toEqual({ ...LEGACY_CREDS, accessToken: ACCESS_TOKEN, instanceUrl: INSTANCE_URL });
    // Whole-set equality: an extra field fails as loudly as a missing one, so a
    // future Phase-3 `consumerSecret` drop cannot land here unnoticed.
    expect(Object.keys(env.creds as object).sort()).toEqual(['accessToken', 'consumerKey', 'consumerSecret', 'instanceUrl', 'myDomainUrl']);
    expect(mintToken).toHaveBeenCalledWith(MY_DOMAIN_URL, CONSUMER_KEY, CONSUMER_SECRET);
    expect(mintToken).toHaveBeenCalledTimes(1);
  });

  it('negative control: the NEW minted fields carry no trace of consumerSecret', async () => {
    const mintToken = jest.fn().mockResolvedValue({ accessToken: ACCESS_TOKEN, instanceUrl: INSTANCE_URL });
    const env = await materialise(ctxOf({ metadata: { myDomainUrl: MY_DOMAIN_URL, consumerKey: CONSUMER_KEY }, parsed: { consumerSecret: CONSUMER_SECRET }, mintToken }));

    const creds = env.creds as { accessToken?: string; instanceUrl?: string };
    expect(JSON.stringify({ accessToken: creds.accessToken, instanceUrl: creds.instanceUrl })).not.toContain(CONSUMER_SECRET);
    // Proves the assertion above is not vacuous: the SAME check over the whole
    // envelope DOES find consumerSecret today, because Phase 1 still forwards
    // it for jsforce. When Phase 3 drops it, this line is what must be flipped.
    expect(JSON.stringify(env.creds)).toContain(CONSUMER_SECRET);
  });

  describe('mint failure degrades to the pre-Phase-1 envelope', () => {
    it.each([
      ['genuine credential rejection', new Error('Salesforce token endpoint returned HTTP 401 — verify the Consumer Key and Consumer Secret')],
      ['transient network failure', new Error('Unable to reach Salesforce token endpoint: The operation was aborted due to timeout')],
      ['non-Error rejection', 'boom'],
    ])('%s: resolves the legacy three-field envelope instead of throwing', async (_label, rejection) => {
      const mintToken = jest.fn().mockRejectedValue(rejection);
      const env = await materialise(ctxOf({ metadata: { myDomainUrl: MY_DOMAIN_URL, consumerKey: CONSUMER_KEY }, parsed: { consumerSecret: CONSUMER_SECRET }, mintToken }));

      expect(env.creds).toEqual(LEGACY_CREDS);
      expect(Object.keys(env.creds as object).sort()).toEqual(['consumerKey', 'consumerSecret', 'myDomainUrl']);
      // No half-built envelope: the two new fields are absent, never undefined
      // placeholders that would render as `Bearer undefined` downstream.
      expect('accessToken' in (env.creds as object)).toBe(false);
      expect('instanceUrl' in (env.creds as object)).toBe(false);
    });

    it('logs a warning naming the instance, and never the secret', async () => {
      const warn = jest.fn();
      const mintToken = jest.fn().mockRejectedValue(new Error(`upstream said: bad client_secret ${CONSUMER_SECRET}`));
      await materialise(ctxOf({ metadata: { myDomainUrl: MY_DOMAIN_URL, consumerKey: CONSUMER_KEY }, parsed: { consumerSecret: CONSUMER_SECRET }, mintToken, warn }));

      expect(warn).toHaveBeenCalledTimes(1);
      const message = String((warn.mock.calls[0] as unknown[])[0]);
      expect(message).toContain(INSTANCE_ID);
      expect(message).toContain('Salesforce JIT token mint failed');
      // The mint error deliberately EMBEDS the secret here — an upstream/library
      // message the token service itself would never produce. The log line must
      // scrub it, so this assertion is a real test of the redaction rather than
      // a restatement of the token service's own discipline.
      expect(message).not.toContain(CONSUMER_SECRET);
      expect(message).toContain('[REDACTED]');
    });
  });

  it('throws BadRequestException when myDomainUrl is missing from metadata — before any mint', async () => {
    const mintToken = jest.fn();
    await expect(materialise(ctxOf({ metadata: { consumerKey: CONSUMER_KEY }, parsed: { consumerSecret: CONSUMER_SECRET }, mintToken }))).rejects.toBeInstanceOf(BadRequestException);
    expect(mintToken).not.toHaveBeenCalled();
  });

  it('throws BadRequestException when consumerKey is missing from metadata — before any mint', async () => {
    const mintToken = jest.fn();
    await expect(materialise(ctxOf({ metadata: { myDomainUrl: MY_DOMAIN_URL }, parsed: { consumerSecret: CONSUMER_SECRET }, mintToken }))).rejects.toBeInstanceOf(BadRequestException);
    expect(mintToken).not.toHaveBeenCalled();
  });

  it('throws BadRequestException when consumerSecret is missing from the Vault payload — before any mint', async () => {
    const mintToken = jest.fn();
    await expect(materialise(ctxOf({ metadata: { myDomainUrl: MY_DOMAIN_URL, consumerKey: CONSUMER_KEY }, parsed: {}, mintToken }))).rejects.toBeInstanceOf(BadRequestException);
    expect(mintToken).not.toHaveBeenCalled();
  });

  it('reads myDomainUrl/consumerKey from metadata ONLY — a Vault-side copy does not override', async () => {
    const mintToken = jest.fn().mockResolvedValue({ accessToken: ACCESS_TOKEN, instanceUrl: INSTANCE_URL });
    await materialise(
      ctxOf({
        metadata: { myDomainUrl: MY_DOMAIN_URL, consumerKey: CONSUMER_KEY },
        parsed: { consumerSecret: CONSUMER_SECRET, myDomainUrl: 'https://evil.my.salesforce.com', consumerKey: 'other-key' },
        mintToken,
      }),
    );
    expect(mintToken).toHaveBeenCalledWith(MY_DOMAIN_URL, CONSUMER_KEY, CONSUMER_SECRET);
  });
});
