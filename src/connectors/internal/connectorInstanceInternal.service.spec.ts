import type { Repository } from 'typeorm';
import { BadRequestException, Logger, NotFoundException } from '@nestjs/common';
import { Connector, ConnectorAuthTypeENUM, ConnectorInstance, FlowRun, SecretRef, StandardFields } from '@kineticflux/shared-dto';
import { VaultClient } from '../../secretRefs/services/vault.client.js';
import { ConnectorInstanceInternalService } from './connectorInstanceInternal.service.js';
import { TransientMintError } from './mintErrorClassifier.js';
import { SUPPORTED_AUTH_TYPES } from './credentials/envelope.js';
import { ALL_MATERIALISER_ENTRIES } from './credentials/vendors/index.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { ConnectorRegistryService } from '../services/connectorRegistry.service.js';
import { MarketoTokenService } from '../services/marketoToken.service.js';
import { PaypalTokenService } from '../services/paypalToken.service.js';
import { SfmcTokenService } from '../services/sfmcToken.service.js';
import { SalesforceTokenService } from '../services/salesforceToken.service.js';
import { PaylocityTokenService } from '../services/paylocityToken.service.js';
import { CventTokenService } from '../services/cventToken.service.js';
import { CoupaTokenService } from '../services/coupaToken.service.js';
import { DomoTokenService } from '../services/domoToken.service.js';
import { SugarcrmTokenService } from '../services/sugarcrmToken.service.js';
import { ZoominfoTokenService } from '../services/zoominfoToken.service.js';
import { AnaplanTokenService } from '../services/anaplanToken.service.js';
import { OneloginTokenService } from '../services/oneloginToken.service.js';
import { MicrosoftTokenService } from '../services/microsoftToken.service.js';
import { GenericHttpTokenService } from '../services/genericHttpToken.service.js';
import { GoogleTokenService } from '../services/googleToken.service.js';
import { JiraTokenService } from '../services/jiraToken.service.js';
import { QuickbooksTokenService } from '../services/quickbooksToken.service.js';
import { ZoomTokenService } from '../services/zoomToken.service.js';
import { XeroTokenService } from '../services/xeroToken.service.js';
import { ZohoTokenService } from '../services/zohoToken.service.js';
import { YotpoTokenService } from '../services/yotpoToken.service.js';
import { ShopwareTokenService } from '../services/shopwareToken.service.js';
import { ClientCredentialsTokenService } from '../services/clientCredentialsToken.service.js';
import { GustoTokenService } from '../services/gustoToken.service.js';
import { SquareTokenService } from '../services/squareToken.service.js';
import type { OauthRefreshTokenService } from '../services/oauthRefreshToken.service.js';
import { CredentialSsrfGuardService } from '../services/credentialSsrfGuard.service.js';
import type { Redis } from 'ioredis';
import { RotatedSecretStore } from './credentials/rotatedSecret.store.js';
import { ConnectorRefreshLeaseService } from './credentials/refreshLease.service.js';

// Minimal stubs for the embedded relation (`connector`) and embedded value
// (`standardFields`) fields. The service only reads `connector.vendor` /
// `connector.authType`, so a two-field stub widened to the real relation type
// is sufficient and keeps the fixtures free of `any`.
function connectorStub(vendor: string, authType: ConnectorAuthTypeENUM | string): Connector {
  return { vendor, authType } as unknown as Connector;
}
const EMPTY_STANDARD_FIELDS = {} as unknown as StandardFields;

const INSTANCE_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const SECRET_REF_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const ORG_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const VAULT_PATH = 'kv/data/orgs/cccccccc/secrets/my-s3';

function buildS3Instance(overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
  return {
    connectorInstanceId: INSTANCE_ID,
    organizationId: ORG_ID,
    connectorId: 'dddddddd-dddd-dddd-dddd-dddddddddddd',
    name: 'My S3 Bucket',
    secretRefId: SECRET_REF_ID,
    enabled: true,
    lastUsedAt: null,
    metadata: {
      region: 'us-east-1',
      bucket: 'my-kf-artifacts',
    },
    // Catalog row authType is S3_ACCESS_KEY in Plan C; we cast the string
    // here because the enum value is added later. The service compares
    // by string so this still exercises the dispatch path correctly.
    connector: connectorStub('s3', 'S3_ACCESS_KEY'),
    standardFields: EMPTY_STANDARD_FIELDS,
    ...overrides,
  } as ConnectorInstance;
}

function buildSftpInstance(overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
  // Post-Task-3 (schema-driven `splitCredsByClassification`): non-secret
  // SFTP fields (host/port/username/authMode/hostKeyFingerprint) live on
  // `instance.metadata`; only the auth-mode-appropriate secret(s)
  // (password OR privateKey [+ passphrase]) live in the vault payload.
  return {
    connectorInstanceId: INSTANCE_ID,
    organizationId: ORG_ID,
    connectorId: 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee',
    name: 'Partner SFTP',
    secretRefId: SECRET_REF_ID,
    enabled: true,
    lastUsedAt: null,
    metadata: {
      host: 'sftp.example.com',
      username: 'svc',
      authMode: 'password',
    },
    connector: connectorStub('sftp', ConnectorAuthTypeENUM.SFTP),
    standardFields: EMPTY_STANDARD_FIELDS,
    ...overrides,
  } as ConnectorInstance;
}

function buildSlackInstance(overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
  return {
    connectorInstanceId: INSTANCE_ID,
    organizationId: ORG_ID,
    connectorId: 'ffffffff-ffff-ffff-ffff-ffffffffffff',
    name: 'Workspace bot',
    secretRefId: SECRET_REF_ID,
    enabled: true,
    lastUsedAt: null,
    metadata: {},
    connector: connectorStub('slack', ConnectorAuthTypeENUM.BOT_TOKEN),
    standardFields: EMPTY_STANDARD_FIELDS,
    ...overrides,
  } as ConnectorInstance;
}

function buildStripeInstance(overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
  return {
    connectorInstanceId: INSTANCE_ID,
    organizationId: ORG_ID,
    connectorId: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
    name: 'Prod Stripe',
    secretRefId: SECRET_REF_ID,
    enabled: true,
    lastUsedAt: null,
    metadata: {},
    connector: connectorStub('stripe', ConnectorAuthTypeENUM.API_KEY),
    standardFields: EMPTY_STANDARD_FIELDS,
    ...overrides,
  } as ConnectorInstance;
}

function buildDatadogInstance(overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
  // SVC-BUG-319: datadog is a multi-field API_KEY vendor — `site` is non-secret
  // metadata, `apiKey`+`appKey` are Vault secrets. The schema-driven generic arm
  // must return ALL THREE (the old `{ apiKey }`-only arm dropped site+appKey).
  return {
    connectorInstanceId: INSTANCE_ID,
    organizationId: ORG_ID,
    connectorId: 'dddddddd-dddd-dddd-dddd-dddddddddddd',
    name: 'Prod Datadog',
    secretRefId: SECRET_REF_ID,
    enabled: true,
    lastUsedAt: null,
    metadata: { site: 'us5.datadoghq.com' },
    connector: connectorStub('datadog', ConnectorAuthTypeENUM.API_KEY),
    standardFields: EMPTY_STANDARD_FIELDS,
    ...overrides,
  } as ConnectorInstance;
}

function buildAdpInstance(overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
  // Post-Task-3 (schema-driven `splitCredsByClassification`): `clientId`
  // (CredentialFieldType='text') lives on `instance.metadata` alongside
  // the non-schema `tokenUrl` stitched in by ConnectorInstanceService.
  // Only the three secret-typed fields (clientSecret/certificatePem/
  // privateKeyPem) appear in the vault payload.
  return {
    connectorInstanceId: INSTANCE_ID,
    organizationId: ORG_ID,
    connectorId: '99999999-9999-9999-9999-999999999999',
    name: 'Production ADP',
    secretRefId: SECRET_REF_ID,
    enabled: true,
    lastUsedAt: null,
    metadata: {
      clientId: 'adp-client-id-123',
      tokenUrl: 'https://accounts.adp.com/auth/oauth/v2/token',
    },
    connector: connectorStub('adp', ConnectorAuthTypeENUM.MTLS_OAUTH2),
    standardFields: EMPTY_STANDARD_FIELDS,
    ...overrides,
  } as ConnectorInstance;
}

const ADP_VAULT_OK = JSON.stringify({
  clientSecret: 'adp-secret-abc-def',
  certificatePem: '-----BEGIN CERTIFICATE-----\nFAKE_CERT_BYTES\n-----END CERTIFICATE-----\n',
  privateKeyPem: '-----BEGIN PRIVATE KEY-----\nFAKE_KEY_BYTES\n-----END PRIVATE KEY-----\n',
});

// Microsoft family (m365 / dynamics365 / power-bi) — all MICROSOFT_OAUTH2.
// tenantId/clientId/grantedScopes (and dynamics' dataverseUrl) are non-secret
// metadata; clientSecret/accessToken/refreshToken live in the Vault payload.
function buildMicrosoftInstance(vendor: string, overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
  return {
    connectorInstanceId: INSTANCE_ID,
    organizationId: ORG_ID,
    connectorId: '11111111-2222-3333-4444-555555555555',
    name: `My ${vendor}`,
    secretRefId: SECRET_REF_ID,
    enabled: true,
    lastUsedAt: null,
    metadata: {
      tenantId: 'tenant-abc',
      clientId: 'client-xyz',
      grantedScopes: 'https://graph.microsoft.com/.default',
    },
    connector: connectorStub(vendor, ConnectorAuthTypeENUM.MICROSOFT_OAUTH2),
    standardFields: EMPTY_STANDARD_FIELDS,
    ...overrides,
  } as ConnectorInstance;
}

function buildGoogleInstance(overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
  return {
    connectorInstanceId: INSTANCE_ID,
    organizationId: ORG_ID,
    connectorId: '11111111-2222-3333-4444-555555555555',
    name: 'My Google',
    secretRefId: SECRET_REF_ID,
    enabled: true,
    lastUsedAt: null,
    // grantedScopes is an ARRAY for Google (unlike Microsoft's space-joined
    // string). clientId is present only for BYO instances (override metadata).
    metadata: {
      grantedScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
    },
    connector: connectorStub('google', ConnectorAuthTypeENUM.GOOGLE_OAUTH2),
    standardFields: EMPTY_STANDARD_FIELDS,
    ...overrides,
  } as ConnectorInstance;
}

function buildSecretRef(overrides: Partial<SecretRef> = {}): SecretRef {
  return {
    secretRefId: SECRET_REF_ID,
    organizationId: ORG_ID,
    vaultPath: VAULT_PATH,
    name: 'My Connector Secret',
    ...overrides,
  } as SecretRef;
}

function build(
  opts: {
    instance?: ConnectorInstance | null;
    secretRef?: SecretRef | null;
    vaultValue?: string;
    vaultError?: Error;
    /**
     * Stateful Vault payload: `resolve` reads `.value` and `update` writes it,
     * so a second resolve sees what the first wrote. Needed by the concurrent-
     * refresh tests, where the whole point is whether the loser re-reads the
     * ROTATED refresh token or the one the winner already spent.
     */
    vaultStore?: { value: string };
    /** Override the pass-through single-flight lease with a real one. */
    refreshLease?: ConnectorRefreshLeaseService;
  } = {},
) {
  const { instance = buildS3Instance(), secretRef = buildSecretRef(), vaultValue = JSON.stringify({ accessKeyId: 'AKIA123', secretAccessKey: 'secret456' }), vaultError } = opts;

  // Org-aware findOne: honor the organizationId predicate so cross-org lookups
  // return null (mirrors the real scoped query added for the G2 IDOR fix).
  // Each mock fn is exposed as a standalone handle so assertions reference the
  // handle directly — never `expect(repo.method)`, which trips unbound-method.
  const instanceFindOne = jest.fn().mockImplementation((args: { where?: { organizationId?: string } } = {}) => {
    const whereOrg = args?.where?.organizationId;
    if (instance && whereOrg != null && instance.organizationId !== whereOrg) {
      return Promise.resolve(null);
    }
    return Promise.resolve(instance);
  });
  // One database, so that nothing is looked up a second time.
  const manager = { connection: {} };
  /** The connections whose mark of a refused renewal was taken away. */
  const unmarked: unknown[] = [];
  const unmark = { update: () => unmark, set: () => unmark, where: (which: unknown) => (unmarked.push(which), unmark), andWhere: () => unmark, execute: () => Promise.resolve() };
  const instanceRead = { findOne: instanceFindOne, manager, createQueryBuilder: () => unmark } as unknown as Repository<ConnectorInstance>;

  const secretRefFindOne = jest.fn().mockResolvedValue(secretRef);
  const secretRefRead = { findOne: secretRefFindOne, manager } as unknown as Repository<SecretRef>;

  // SecretRefService.resolve() is now the canonical Phase-aware decrypt path
  // (XC-secrets-F1 fix). Mock it at the service boundary; vault.read is no
  // longer called for cred resolution.
  // SecretRefService.update() is now the canonical Phase-aware write-back path
  // (W0.12 fix). materialise*OAuth2 methods call it instead of vault.write.
  const store = opts.vaultStore;
  const secretRefResolveFn = vaultError ? jest.fn().mockRejectedValue(vaultError) : store ? jest.fn().mockImplementation(() => Promise.resolve(store.value)) : jest.fn().mockResolvedValue(vaultValue);
  const secretRefUpdateFn = store
    ? jest.fn().mockImplementation((_org: string, _refId: string, patch: { value: string }) => {
        store.value = patch.value;
        return Promise.resolve(undefined);
      })
    : jest.fn().mockResolvedValue(undefined);
  const restartAgeFn = jest.fn().mockResolvedValue(undefined);
  const secretRefService = { resolve: secretRefResolveFn, update: secretRefUpdateFn, restartAge: restartAgeFn } as unknown as SecretRefService;

  // VaultClient read is still needed for non-SecretRef paths (e.g., platform config).
  // write is no longer called from materialise*OAuth2 methods after W0.12.
  const vaultReadFn = jest.fn().mockResolvedValue(vaultValue);
  const vaultWriteFn = jest.fn().mockResolvedValue(undefined);
  const vault = { read: vaultReadFn, write: vaultWriteFn } as unknown as VaultClient;

  // Real ConnectorRegistryService — the in-process schema map is
  // build-time-stable and Fix 1 requires it for the schema-driven location
  // resolution inside `requireFieldFromMerged`. Its one dep is the SSRF guard
  // (CONNREG-1-1: validateAndRun dispatches it); these tests never call
  // validateAndRun, so a real guard instance is inert here.
  const registry = new ConnectorRegistryService(new CredentialSsrfGuardService(), {} as never);

  // The token-minting services (Marketo, PayPal, SFMC, Paylocity, Cvent, Coupa, Domo)
  // and flowRunRead are only exercised by their respective authType dispatch
  // arms. The S3/SFTP tests in this file never reach those paths, so minimal
  // no-op stubs satisfy the constructor signature.
  const marketoToken = {} as unknown as MarketoTokenService;
  const paypalToken = {} as unknown as PaypalTokenService;
  const sfmcToken = {} as unknown as SfmcTokenService;
  // SalesforceTokenService.mintToken is exercised by the SALESFORCE_CLIENT_CREDENTIALS
  // arm's additive JIT mint (Phase 1). No test in THIS file reaches that arm;
  // salesforce.credentials.spec.ts covers the materialiser (success + degrade) in depth.
  const salesforceToken = { mintToken: jest.fn().mockResolvedValue({ accessToken: 'fresh-sf-token', instanceUrl: 'https://acme.my.salesforce.com' }) } as unknown as SalesforceTokenService;
  const paylocityToken = {} as unknown as PaylocityTokenService;
  const cventToken = {} as unknown as CventTokenService;
  const coupaToken = {} as unknown as CoupaTokenService;
  const domoToken = {} as unknown as DomoTokenService;
  const sugarcrmToken = {} as unknown as SugarcrmTokenService;
  const zoominfoToken = {} as unknown as ZoominfoTokenService;
  const anaplanToken = {} as unknown as AnaplanTokenService;
  const oneloginToken = {} as unknown as OneloginTokenService;
  // MicrosoftTokenService.refresh + GenericHttpTokenService.mintClientCredentials
  // are exercised by the MICROSOFT_OAUTH2 / generic_http OAUTH2_CLIENT_CREDENTIALS
  // arms. Default mocks return a fresh token; tests assert call args / no-call.
  const microsoftRefreshFn = jest.fn().mockResolvedValue({ accessToken: 'fresh-ms-token', refreshToken: 'rotated-rt', expiresInSec: 3600 });
  const microsoftToken = { refresh: microsoftRefreshFn } as unknown as MicrosoftTokenService;
  const genericHttpMintFn = jest.fn().mockResolvedValue({ accessToken: 'minted-cc-token', expiresAt: new Date('2027-01-01T00:05:00Z') });
  const genericHttpToken = { mintClientCredentials: genericHttpMintFn } as unknown as GenericHttpTokenService;
  // GoogleTokenService.refresh is exercised by the BYO GOOGLE_OAUTH2 arm.
  // Default mock returns a fresh token; tests assert call args / no-call.
  const googleRefreshFn = jest.fn().mockResolvedValue({ accessToken: 'fresh-google-token', expiresInSec: 3600 });
  const googleToken = { refresh: googleRefreshFn } as unknown as GoogleTokenService;
  // JiraTokenService, QuickbooksTokenService, ZoomTokenService, XeroTokenService —
  // exercised by their respective OAuth2 refresh writeback arms.
  const jiraRefreshFn = jest.fn().mockResolvedValue({ accessToken: 'fresh-jira-token', refreshToken: 'rotated-jira-rt', expiresInSec: 3600 });
  const jiraToken = { refresh: jiraRefreshFn } as unknown as JiraTokenService;
  const quickbooksRefreshFn = jest.fn().mockResolvedValue({ accessToken: 'fresh-qbo-token', refreshToken: 'rotated-qbo-rt', expiresInSec: 3600 });
  const quickbooksToken = { refresh: quickbooksRefreshFn } as unknown as QuickbooksTokenService;
  const zoomRefreshFn = jest.fn().mockResolvedValue({ accessToken: 'fresh-zoom-token', refreshToken: 'rotated-zoom-rt', expiresInSec: 3600 });
  const zoomToken = { refresh: zoomRefreshFn } as unknown as ZoomTokenService;
  const xeroRefreshFn = jest.fn().mockResolvedValue({ accessToken: 'fresh-xero-token', refreshToken: 'rotated-xero-rt', expiresInSec: 1800 });
  const xeroToken = { refresh: xeroRefreshFn } as unknown as XeroTokenService;
  // ZohoTokenService.mintAndCache is exercised by the zoho-crm/books/desk API_KEY arms.
  const zohoMintFn = jest.fn().mockResolvedValue({ accessToken: 'fresh-zoho-token', apiDomain: 'https://www.zohoapis.com' });
  const zohoToken = { mintAndCache: zohoMintFn } as unknown as ZohoTokenService;
  // YotpoTokenService.mintToken is exercised by the yotpo API_KEY vendor arm
  // (class-1 async-mint). Default mock returns a fresh token; the dedicated
  // yotpo.credentials.spec.ts covers the materialiser's own logic in depth.
  const yotpoMintFn = jest.fn().mockResolvedValue('fresh-yotpo-token');
  const yotpoToken = { mintToken: yotpoMintFn } as unknown as YotpoTokenService;
  const shopwareMintFn = jest.fn().mockResolvedValue({ accessToken: 'fresh-shopware-token', expiresAt: new Date('2026-12-23T10:10:00Z') });
  const shopwareToken = { mintToken: shopwareMintFn } as unknown as ShopwareTokenService;
  const clientCredentialsMintFn = jest.fn().mockResolvedValue({ accessToken: 'fresh-token', expiresAt: new Date(Date.now() + 3_600_000) });
  const clientCredentialsToken = { mintToken: clientCredentialsMintFn } as unknown as ClientCredentialsTokenService;
  // GustoTokenService.refresh / SquareTokenService.refresh are exercised by the
  // GUSTO_OAUTH2 / SQUARE_OAUTH2 refresh-writeback arms. Default mocks return a
  // fresh pair; gusto.credentials.spec.ts and square.credentials.spec.ts cover
  // those materialisers' own logic (including the expiry-aware gate) in depth.
  const gustoRefreshFn = jest.fn().mockResolvedValue({ accessToken: 'fresh-gusto-token', refreshToken: 'rotated-gusto-rt', expiresInSec: 7200 });
  const gustoToken = { refresh: gustoRefreshFn } as unknown as GustoTokenService;
  const squareRefreshFn = jest.fn().mockResolvedValue({ accessToken: 'fresh-square-token', refreshToken: 'rotated-square-rt', expiresInSec: 2_592_000 });
  const squareToken = { refresh: squareRefreshFn } as unknown as SquareTokenService;
  const oauthRefreshToken = { refresh: jest.fn().mockResolvedValue({ accessToken: 'fresh-oauth-token', refreshToken: 'rotated-oauth-rt', expiresInSec: 3600 }) } as unknown as OauthRefreshTokenService;
  const flowRunRead = {} as unknown as Repository<FlowRun>;
  // RES-SVC-12r: the bootstrap lookup now takes a primary fallback. Both stubs
  // stay empty here for the same reason flowRunRead always has — these tests
  // dispatch on authType and never reach resolveCredentialsEnvelopeForRun.
  const flowRunPrimary = {} as unknown as Repository<FlowRun>;

  // CONNSAVE-SSRF: the egress-time SSRF gate. Mocked at the service boundary so
  // tests assert the DISPATCH (which arm passes which merged shape); the guard's
  // own vendor→field switch is covered by credentialSsrfGuard.service.spec.ts.
  // Resolves by default so every pre-existing test in this file is unaffected.
  const ssrfGuardFn = jest.fn().mockResolvedValue(undefined);
  const ssrfGuard = { enforceSchemaRegisteredUrlSsrfGuard: ssrfGuardFn } as unknown as CredentialSsrfGuardService;

  // Without a renewal that failed to reach the vault it only passes on; see rotatedSecret.store.spec.ts.
  const rotatedSecrets = new RotatedSecretStore({ mget: () => Promise.resolve([null, null]), set: () => Promise.resolve('OK'), eval: () => Promise.resolve(1) } as unknown as Redis, secretRefService);

  // Single-flight lease over materialisation. Pass-through by default (run the
  // work, no Redis) so every pre-existing test in this file is unaffected; the
  // lease's own behaviour — including that the resolver actually takes it — is
  // covered in credentials/refreshLease.service.spec.ts and by the
  // concurrent-resolve tests at the bottom of this file.
  const runExclusiveFn = jest.fn(<T>(_connectorInstanceId: string, work: (stillLeased: () => Promise<boolean>, isAlone: boolean) => Promise<T>): Promise<T> => work(() => Promise.resolve(true), true));
  const refreshLease = opts.refreshLease ?? ({ runExclusive: runExclusiveFn } as unknown as ConnectorRefreshLeaseService);

  const svc = new ConnectorInstanceInternalService(
    instanceRead,
    secretRefRead,
    vault,
    secretRefService,
    registry,
    marketoToken,
    paypalToken,
    sfmcToken,
    salesforceToken,
    paylocityToken,
    cventToken,
    coupaToken,
    domoToken,
    sugarcrmToken,
    zoominfoToken,
    anaplanToken,
    oneloginToken,
    microsoftToken,
    genericHttpToken,
    googleToken,
    jiraToken,
    quickbooksToken,
    zoomToken,
    xeroToken,
    zohoToken,
    yotpoToken,
    shopwareToken,
    clientCredentialsToken,
    gustoToken,
    squareToken,
    oauthRefreshToken,
    flowRunRead,
    flowRunPrimary,
    ssrfGuard,
    rotatedSecrets,
    refreshLease,
    instanceRead,
    secretRefRead,
  );
  return {
    svc,
    ssrfGuardFn,
    runExclusiveFn,
    instanceRead,
    secretRefRead,
    vault,
    secretRefService,
    instanceFindOne,
    secretRefFindOne,
    secretRefResolveFn,
    secretRefUpdateFn,
    restartAgeFn,
    unmarked,
    vaultReadFn,
    vaultWriteFn,
    microsoftRefreshFn,
    genericHttpMintFn,
    googleRefreshFn,
    jiraRefreshFn,
    quickbooksRefreshFn,
    zoomRefreshFn,
    xeroRefreshFn,
    zohoMintFn,
    yotpoMintFn,
    shopwareMintFn,
    clientCredentialsMintFn,
    gustoRefreshFn,
    squareRefreshFn,
  };
}

describe('ConnectorInstanceInternalService', () => {
  // G2 IDOR fix: the lookup is org-scoped. Resolving an instance under a
  // DIFFERENT organizationId than it belongs to must 404 — never return the
  // credentials. This is the cross-tenant credential-exfiltration guard.
  describe('org-scoping (G2)', () => {
    it('refuses to resolve a connector instance when the caller org does not own it', async () => {
      const { svc, instanceFindOne } = build(); // instance belongs to ORG_ID
      const OTHER_ORG = '99999999-0000-0000-0000-000000000000';

      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, OTHER_ORG)).rejects.toBeInstanceOf(NotFoundException);

      // The DB query must have carried the organizationId predicate.
      expect(instanceFindOne).toHaveBeenCalledWith(expect.objectContaining({ where: { connectorInstanceId: INSTANCE_ID, organizationId: OTHER_ORG } }));
    });

    it('resolves normally when the caller org owns the instance', async () => {
      const { svc } = build();
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).resolves.toBeDefined();
    });
  });

  // CONNSAVE-SSRF: SSRF enforcement moved from save time to EGRESS time — the
  // moment credentials are handed to something that will dial the host. Every
  // resolution arm must dispatch the guard with the shape the runner will
  // actually use (metadata for the vault-less arms, metadata+vault merged for
  // the registry arms), and a rejection must abort before any materialiser runs.
  describe('CONNSAVE-SSRF: egress guard dispatch', () => {
    function buildMcpInstance(overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
      return {
        connectorInstanceId: INSTANCE_ID,
        organizationId: ORG_ID,
        connectorId: '66666666-6666-6666-6666-666666666666',
        name: 'Partner MCP',
        secretRefId: null,
        authType: ConnectorAuthTypeENUM.NONE,
        enabled: true,
        lastUsedAt: null,
        metadata: { serverUrl: 'https://mcp.example.com' },
        connector: connectorStub('mcp', ConnectorAuthTypeENUM.NONE),
        standardFields: EMPTY_STANDARD_FIELDS,
        ...overrides,
      } as ConnectorInstance;
    }

    function buildEgressOllamaInstance(overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
      return {
        connectorInstanceId: INSTANCE_ID,
        organizationId: ORG_ID,
        connectorId: '77777777-7777-7777-7777-777777777777',
        name: 'Remote Ollama',
        secretRefId: null,
        enabled: true,
        lastUsedAt: null,
        metadata: { baseUrl: 'http://ollama.example.com' },
        connector: connectorStub('ollama', ConnectorAuthTypeENUM.OLLAMA_CONNECTION),
        standardFields: EMPTY_STANDARD_FIELDS,
        ...overrides,
      } as ConnectorInstance;
    }

    function buildEgressHttpInstance(authType: ConnectorAuthTypeENUM, overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
      return {
        connectorInstanceId: INSTANCE_ID,
        organizationId: ORG_ID,
        connectorId: '88888888-8888-8888-8888-888888888888',
        name: 'HTTP target',
        secretRefId: SECRET_REF_ID,
        authType,
        enabled: true,
        lastUsedAt: null,
        metadata: {},
        connector: connectorStub('generic_http', ConnectorAuthTypeENUM.NONE),
        standardFields: EMPTY_STANDARD_FIELDS,
        ...overrides,
      } as ConnectorInstance;
    }

    it('E4: guards registry vendors with metadata+vault merged fields before materialise', async () => {
      // SFTP: `host` is non-secret metadata, `password` is the vault payload —
      // the guard must see BOTH halves, since a vendor's URL/host field can live
      // on either side of the split depending on its CredentialFieldType.
      const { svc, ssrfGuardFn } = build({
        instance: buildSftpInstance(),
        vaultValue: JSON.stringify({ password: 'hunter2' }),
      });
      await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(ssrfGuardFn).toHaveBeenCalledTimes(1);
      expect(ssrfGuardFn).toHaveBeenCalledWith('sftp', expect.objectContaining({ host: 'sftp.example.com', username: 'svc', password: 'hunter2' }));
    });

    it('E2: guards the OLLAMA_CONNECTION early-return arm (metadata only)', async () => {
      const { svc, ssrfGuardFn } = build({ instance: buildEgressOllamaInstance(), secretRef: null });
      await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(ssrfGuardFn).toHaveBeenCalledTimes(1);
      expect(ssrfGuardFn).toHaveBeenCalledWith('ollama', expect.objectContaining({ baseUrl: 'http://ollama.example.com' }));
    });

    it('E3: guards the mcp/NONE early-return arm', async () => {
      const { svc, ssrfGuardFn } = build({ instance: buildMcpInstance(), secretRef: null });
      await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(ssrfGuardFn).toHaveBeenCalledTimes(1);
      expect(ssrfGuardFn).toHaveBeenCalledWith('mcp', expect.objectContaining({ serverUrl: 'https://mcp.example.com' }));
    });

    it('E1: guards the generic_http/NONE early-return arm', async () => {
      const instance = buildEgressHttpInstance(ConnectorAuthTypeENUM.NONE, { secretRefId: null });
      const { svc, ssrfGuardFn } = build({ instance, secretRef: null });
      await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(ssrfGuardFn).toHaveBeenCalledTimes(1);
      expect(ssrfGuardFn).toHaveBeenCalledWith('generic_http', expect.any(Object));
    });

    it('E4 (vault-backed generic_http): guards with the vault payload merged in', async () => {
      const instance = buildEgressHttpInstance(ConnectorAuthTypeENUM.OAUTH2_CLIENT_CREDENTIALS, {
        metadata: { tokenUrl: 'https://auth.example.com/oauth/token', scopes: 'read:foo' },
      });
      const { svc, ssrfGuardFn } = build({ instance, vaultValue: JSON.stringify({ clientId: 'app-id', clientSecret: 'app-secret' }) });
      await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(ssrfGuardFn).toHaveBeenCalledTimes(1);
      expect(ssrfGuardFn).toHaveBeenCalledWith('generic_http', expect.objectContaining({ tokenUrl: 'https://auth.example.com/oauth/token', clientId: 'app-id' }));
    });

    it('E4: guards BOTH merge orderings when metadata and the vault payload collide on a key', async () => {
      // The E4 merge (`{...metadata, ...parsed}`) lets the vault payload win a key
      // collision, but several materialisers read `instance.metadata[field]`
      // DIRECTLY (mcp serverUrl, generic_http tokenUrl, salesforce myDomainUrl,
      // azure accountName, woocommerce storeUrl). Guarding only the vault-wins view
      // would validate a host the runner never dials while the metadata host — the
      // one it DOES dial — goes unchecked. Both orderings must be dispatched.
      const instance = buildMcpInstance({
        authType: ConnectorAuthTypeENUM.BEARER,
        secretRefId: SECRET_REF_ID,
        metadata: { serverUrl: 'https://metadata-side.example.com' },
        connector: connectorStub('mcp', ConnectorAuthTypeENUM.BEARER),
      });
      const { svc, ssrfGuardFn } = build({
        instance,
        vaultValue: JSON.stringify({ token: 'mcp-token', serverUrl: 'https://vault-side.example.com' }),
      });

      await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(ssrfGuardFn).toHaveBeenCalledTimes(2);
      // vault-wins ordering (the pre-existing dispatch)
      expect(ssrfGuardFn).toHaveBeenCalledWith('mcp', expect.objectContaining({ serverUrl: 'https://vault-side.example.com', token: 'mcp-token' }));
      // metadata-wins ordering (what the mcp materialiser actually reads)
      expect(ssrfGuardFn).toHaveBeenCalledWith('mcp', expect.objectContaining({ serverUrl: 'https://metadata-side.example.com', token: 'mcp-token' }));
    });

    it('E4: a rejection of the metadata-wins ordering alone aborts resolution', async () => {
      // The whole point of the second dispatch: the vault-side host is benign, the
      // metadata-side host is hostile, and the metadata side is what gets dialled.
      const instance = buildMcpInstance({
        authType: ConnectorAuthTypeENUM.BEARER,
        secretRefId: SECRET_REF_ID,
        metadata: { serverUrl: 'http://169.254.169.254/' },
        connector: connectorStub('mcp', ConnectorAuthTypeENUM.BEARER),
      });
      const { svc, ssrfGuardFn } = build({
        instance,
        vaultValue: JSON.stringify({ token: 'mcp-token', serverUrl: 'https://vault-side.example.com' }),
      });
      ssrfGuardFn.mockImplementation((_vendor: string, fields: Record<string, unknown>) =>
        fields.serverUrl === 'http://169.254.169.254/' ? Promise.reject(new BadRequestException({ message: 'host not allowed (resolves to private/loopback/metadata address)', code: 'CONNECTOR_HOST_NOT_ALLOWED', errors: [] })) : Promise.resolve(undefined),
      );

      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('E4: does NOT double-dispatch when metadata and the vault payload share no colliding key', async () => {
      // Cheap key-collision check only — disjoint keys (the universal case today)
      // must stay at exactly one guard round-trip so we add no DNS resolutions.
      const instance = buildEgressHttpInstance(ConnectorAuthTypeENUM.OAUTH2_CLIENT_CREDENTIALS, {
        metadata: { tokenUrl: 'https://auth.example.com/oauth/token' },
      });
      const { svc, ssrfGuardFn } = build({ instance, vaultValue: JSON.stringify({ clientId: 'app-id', clientSecret: 'app-secret' }) });

      await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(ssrfGuardFn).toHaveBeenCalledTimes(1);
    });

    it('E4: does NOT double-dispatch when a colliding key carries an identical value', async () => {
      const instance = buildEgressHttpInstance(ConnectorAuthTypeENUM.OAUTH2_CLIENT_CREDENTIALS, {
        metadata: { tokenUrl: 'https://auth.example.com/oauth/token', clientId: 'app-id' },
      });
      const { svc, ssrfGuardFn } = build({ instance, vaultValue: JSON.stringify({ clientId: 'app-id', clientSecret: 'app-secret' }) });

      await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(ssrfGuardFn).toHaveBeenCalledTimes(1);
    });

    it('guard rejection aborts resolution before any materialiser runs (E4)', async () => {
      // The OAUTH2_CC materialiser mints a token via GenericHttpTokenService —
      // an observable outbound side effect that must NOT happen once the guard
      // has rejected the target host.
      const instance = buildEgressHttpInstance(ConnectorAuthTypeENUM.OAUTH2_CLIENT_CREDENTIALS, {
        metadata: { tokenUrl: 'https://auth.example.com/oauth/token' },
      });
      const { svc, ssrfGuardFn, genericHttpMintFn } = build({ instance, vaultValue: JSON.stringify({ clientId: 'app-id', clientSecret: 'app-secret' }) });
      ssrfGuardFn.mockRejectedValueOnce(new BadRequestException({ message: 'host not allowed (resolves to private/loopback/metadata address)', code: 'CONNECTOR_HOST_NOT_ALLOWED', errors: [] }));

      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
      expect(genericHttpMintFn).not.toHaveBeenCalled();
    });

    it('guard rejection on an early-return arm never touches Vault (E2)', async () => {
      const { svc, ssrfGuardFn, secretRefResolveFn, secretRefFindOne } = build({ instance: buildEgressOllamaInstance(), secretRef: null });
      ssrfGuardFn.mockRejectedValueOnce(new BadRequestException({ message: 'host not allowed (resolves to private/loopback/metadata address)', code: 'CONNECTOR_HOST_NOT_ALLOWED', errors: [] }));

      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
      expect(secretRefFindOne).not.toHaveBeenCalled();
      expect(secretRefResolveFn).not.toHaveBeenCalled();
    });
  });

  describe('resolveCredentialsEnvelope (S3)', () => {
    it('returns an S3_ACCESS_KEY envelope with the full 4-field creds for a valid S3 instance', async () => {
      const { svc } = build();
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(result.authType).toBe('S3_ACCESS_KEY');
      expect(result.creds).toMatchObject({
        accessKeyId: 'AKIA123',
        secretAccessKey: 'secret456',
        region: 'us-east-1',
        bucket: 'my-kf-artifacts',
      });
      expect((result.creds as { endpoint?: string }).endpoint).toBeUndefined();
    });

    it('includes optional endpoint when metadata.endpoint is set', async () => {
      const instance = buildS3Instance({
        metadata: { region: 'auto', bucket: 'r2-bucket', endpoint: 'https://abc.r2.cloudflarestorage.com' },
      });
      const { svc } = build({ instance });
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(result.authType).toBe('S3_ACCESS_KEY');
      expect((result.creds as { endpoint?: string }).endpoint).toBe('https://abc.r2.cloudflarestorage.com');
    });

    it('uses the read replica for instance lookup', async () => {
      const { svc, instanceFindOne } = build();
      await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(instanceFindOne).toHaveBeenCalledWith(expect.objectContaining({ where: { connectorInstanceId: INSTANCE_ID, organizationId: ORG_ID } }));
    });

    it('uses the read replica for secretRef lookup', async () => {
      const { svc, secretRefFindOne } = build();
      await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(secretRefFindOne).toHaveBeenCalledWith(expect.objectContaining({ where: { secretRefId: SECRET_REF_ID, organizationId: ORG_ID, isActive: true } }));
    });

    it('refuses to resolve credentials for a soft-deleted / rotated-out SecretRef (H3)', async () => {
      // The instance still points at the ref, but the ref is inactive — the
      // isActive:true filter makes findOne return null, so resolve must 404
      // rather than decrypt a retired secret.
      const { svc, secretRefFindOne, secretRefResolveFn } = build({ secretRef: null });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(NotFoundException);
      expect(secretRefFindOne).toHaveBeenCalledWith(expect.objectContaining({ where: { secretRefId: SECRET_REF_ID, organizationId: ORG_ID, isActive: true } }));
      expect(secretRefResolveFn).not.toHaveBeenCalled();
    });

    it('routes cred resolution through SecretRefService.resolve (Phase-aware) — XC-secrets-F1', async () => {
      // After the fix, credential reads go through secretRefService.resolve()
      // which handles both Phase 1 (plaintext KV) and Phase 2 (AES-GCM ciphertext).
      // Calling vault.read() directly bypassed Phase 2 and returned ciphertext.
      const { svc, secretRefResolveFn } = build();
      await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(secretRefResolveFn).toHaveBeenCalledWith(ORG_ID, SECRET_REF_ID, 'runner-credential-resolver');
    });

    // --- not found / disabled ---

    it('throws NotFoundException when ConnectorInstance does not exist', async () => {
      const { svc } = build({ instance: null });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('throws BadRequestException when ConnectorInstance is disabled', async () => {
      const instance = buildS3Instance({ enabled: false });
      const { svc } = build({ instance });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws NotFoundException when SecretRef does not exist', async () => {
      const { svc } = build({ secretRef: null });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(NotFoundException);
    });

    // --- unsupported authType rejected ---

    it('throws BadRequestException when connector authType is not in the supported set', async () => {
      const instance = buildS3Instance({ connector: connectorStub('slack', ConnectorAuthTypeENUM.OAUTH2) });
      const { svc } = build({ instance });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when connector relation is missing (null authType)', async () => {
      const instance = buildS3Instance({ connector: null as unknown as Connector });
      const { svc } = build({ instance });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    // --- missing secretRefId ---

    it('throws BadRequestException when instance has no secretRefId', async () => {
      const instance = buildS3Instance({ secretRefId: null });
      const { svc } = build({ instance });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    // --- vault errors ---

    it('re-throws vault errors', async () => {
      const { svc } = build({ vaultError: new Error('vault_unavailable') });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toThrow('vault_unavailable');
    });

    it('throws BadRequestException when vault secret is not JSON', async () => {
      const { svc } = build({ vaultValue: 'not-json' });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when vault secret is missing accessKeyId', async () => {
      const { svc } = build({ vaultValue: JSON.stringify({ secretAccessKey: 'secret456' }) });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when vault secret is missing secretAccessKey', async () => {
      const { svc } = build({ vaultValue: JSON.stringify({ accessKeyId: 'AKIA123' }) });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    // --- missing metadata fields ---

    it('throws BadRequestException when metadata.region is missing', async () => {
      const instance = buildS3Instance({ metadata: { bucket: 'my-bucket' } });
      const { svc } = build({ instance });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when metadata.bucket is missing', async () => {
      const instance = buildS3Instance({ metadata: { region: 'us-east-1' } });
      const { svc } = build({ instance });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when metadata is null', async () => {
      const instance = buildS3Instance({ metadata: null });
      const { svc } = build({ instance });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    // Schema-driven-merge regression guard: after Task 3, S3 region/bucket/
    // endpoint ('text'/'url') live on `instance.metadata` and accessKeyId/
    // secretAccessKey ('password') live in vault. The resolver MUST merge
    // both sources, not read everything from one. This test fails if the
    // merge is ever collapsed back to a single source.
    it('schema-driven merge: composes the full envelope when region/bucket/endpoint come from metadata and access keys from vault', async () => {
      const instance = buildS3Instance({
        metadata: { region: 'us-west-2', bucket: 'prod-artifacts', endpoint: 'https://s3.us-west-2.amazonaws.com' },
      });
      const vaultValue = JSON.stringify({ accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'shhh-secret' });
      const { svc } = build({ instance, vaultValue });

      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);
      expect(result.authType).toBe('S3_ACCESS_KEY');
      expect(result.creds).toEqual({
        accessKeyId: 'AKIAEXAMPLE', // vault
        secretAccessKey: 'shhh-secret', // vault
        region: 'us-west-2', // metadata
        bucket: 'prod-artifacts', // metadata
        endpoint: 'https://s3.us-west-2.amazonaws.com', // metadata
      });
    });
  });

  describe('resolveCredentialsEnvelope (SFTP)', () => {
    it('returns an SFTP envelope merging metadata (host/port/username/authMode/hostKeyFingerprint) with the vault-stored password', async () => {
      const instance = buildSftpInstance({
        metadata: {
          host: 'sftp.partner.example.com',
          port: 2222,
          username: 'svc_kineticflux',
          authMode: 'password',
          hostKeyFingerprint: 'SHA256:abcdefghijklmnopqrstuvwxyz0123456789',
        },
      });
      const vaultValue = JSON.stringify({ password: 'hunter2' });
      const { svc } = build({ instance, vaultValue });

      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(result.authType).toBe('SFTP');
      expect(result.creds).toMatchObject({
        host: 'sftp.partner.example.com',
        port: 2222,
        username: 'svc_kineticflux',
        authMode: 'password',
        hostKeyFingerprint: 'SHA256:abcdefghijklmnopqrstuvwxyz0123456789',
        password: 'hunter2',
      });
    });

    it('returns an SFTP envelope with hostKeyFingerprint=null when missing from metadata', async () => {
      const instance = buildSftpInstance({
        metadata: { host: 'sftp.example.com', username: 'svc', authMode: 'password' },
      });
      const vaultValue = JSON.stringify({ password: 'pw' });
      const { svc } = build({ instance, vaultValue });

      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(result.authType).toBe('SFTP');
      expect((result.creds as { hostKeyFingerprint: string | null }).hostKeyFingerprint).toBeNull();
    });

    it('returns an SFTP envelope for an ssh_key_with_passphrase instance (privateKey + passphrase in vault)', async () => {
      const instance = buildSftpInstance({
        metadata: { host: 'sftp.example.com', username: 'svc', authMode: 'ssh_key_with_passphrase' },
      });
      const vaultValue = JSON.stringify({
        privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nfake\n-----END OPENSSH PRIVATE KEY-----',
        passphrase: 'phr',
      });
      const { svc } = build({ instance, vaultValue });

      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(result.authType).toBe('SFTP');
      expect(result.creds).toMatchObject({
        host: 'sftp.example.com',
        username: 'svc',
        authMode: 'ssh_key_with_passphrase',
        passphrase: 'phr',
      });
      expect((result.creds as { privateKey: string }).privateKey).toContain('BEGIN OPENSSH PRIVATE KEY');
    });

    it('throws BadRequestException when metadata.host is missing', async () => {
      const instance = buildSftpInstance({
        metadata: { username: 'svc', authMode: 'password' },
      });
      const vaultValue = JSON.stringify({ password: 'pw' });
      const { svc } = build({ instance, vaultValue });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when metadata.authMode is invalid', async () => {
      const instance = buildSftpInstance({
        metadata: { host: 'sftp.example.com', username: 'svc', authMode: 'kerberos' },
      });
      const vaultValue = JSON.stringify({});
      const { svc } = build({ instance, vaultValue });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when SFTP password mode is missing the vault-stored password', async () => {
      const instance = buildSftpInstance({
        metadata: { host: 'sftp.example.com', username: 'svc', authMode: 'password' },
      });
      const vaultValue = JSON.stringify({});
      const { svc } = build({ instance, vaultValue });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when SFTP ssh_key mode is missing the vault-stored privateKey', async () => {
      const instance = buildSftpInstance({
        metadata: { host: 'sftp.example.com', username: 'svc', authMode: 'ssh_key' },
      });
      const vaultValue = JSON.stringify({});
      const { svc } = build({ instance, vaultValue });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when SFTP ssh_key_with_passphrase is missing the vault-stored passphrase', async () => {
      const instance = buildSftpInstance({
        metadata: { host: 'sftp.example.com', username: 'svc', authMode: 'ssh_key_with_passphrase' },
      });
      const vaultValue = JSON.stringify({
        privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nfake\n-----END OPENSSH PRIVATE KEY-----',
      });
      const { svc } = build({ instance, vaultValue });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    // Schema-driven-merge regression guard: after Task 3, SFTP non-secret
    // fields live on `instance.metadata` and only the auth-mode-appropriate
    // secret(s) live in the vault payload. The resolver MUST merge both
    // sources, not read everything from one. If a future refactor accidentally
    // collapses the merge to a single source, this test fails — exactly the
    // bug the supplement to Task 3 fixed.
    it('schema-driven merge: composes the full envelope when host/username/authMode come from metadata and password from vault', async () => {
      const instance = buildSftpInstance({
        metadata: { host: 'sftp.example.com', port: 2200, username: 'svc', authMode: 'password' },
      });
      const vaultValue = JSON.stringify({ password: 'topsecret' });
      const { svc } = build({ instance, vaultValue });

      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);
      // Every field must reach the runner-facing envelope regardless of which
      // source object originally held it.
      expect(result.creds).toEqual({
        host: 'sftp.example.com',
        port: 2200,
        username: 'svc',
        authMode: 'password',
        hostKeyFingerprint: null,
        password: 'topsecret',
      });
    });
  });

  describe('resolveCredentialsEnvelope (Slack / BOT_TOKEN)', () => {
    it('returns a BOT_TOKEN envelope with the botToken for a valid Slack instance', async () => {
      const instance = buildSlackInstance();
      const vaultValue = JSON.stringify({ botToken: 'xoxb-1234567890-test' });
      const { svc } = build({ instance, vaultValue });

      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(result.authType).toBe('BOT_TOKEN');
      expect(result.creds).toEqual({ botToken: 'xoxb-1234567890-test' });
    });

    it('throws BadRequestException when Slack vault secret is missing botToken', async () => {
      const instance = buildSlackInstance();
      const vaultValue = JSON.stringify({});
      const { svc } = build({ instance, vaultValue });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when Slack vault secret botToken is empty', async () => {
      const instance = buildSlackInstance();
      const vaultValue = JSON.stringify({ botToken: '' });
      const { svc } = build({ instance, vaultValue });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when Slack vault secret botToken is not a string', async () => {
      const instance = buildSlackInstance();
      const vaultValue = JSON.stringify({ botToken: 12345 });
      const { svc } = build({ instance, vaultValue });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('resolveCredentialsEnvelope (Vendor API_KEY)', () => {
    it('returns an API_KEY envelope with the apiKey for a valid Stripe instance', async () => {
      const instance = buildStripeInstance();
      const vaultValue = JSON.stringify({ apiKey: 'sk_test_4eC39HqLyjWDarjtT1zdp7dc' });
      const { svc } = build({ instance, vaultValue });

      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(result.authType).toBe('API_KEY');
      expect(result.creds).toEqual({ apiKey: 'sk_test_4eC39HqLyjWDarjtT1zdp7dc' });
    });

    it('throws BadRequestException when vendor API_KEY vault secret is missing apiKey', async () => {
      const instance = buildStripeInstance();
      const vaultValue = JSON.stringify({});
      const { svc } = build({ instance, vaultValue });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when vendor API_KEY vault secret apiKey is empty', async () => {
      const instance = buildStripeInstance();
      const vaultValue = JSON.stringify({ apiKey: '' });
      const { svc } = build({ instance, vaultValue });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when vendor API_KEY vault secret apiKey is not a string', async () => {
      const instance = buildStripeInstance();
      const vaultValue = JSON.stringify({ apiKey: 12345 });
      const { svc } = build({ instance, vaultValue });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('returns ALL fields for a multi-field API_KEY vendor (datadog site+apiKey+appKey) — SVC-BUG-319', async () => {
      // Uses the REAL ConnectorRegistryService (built in `build()`), so this
      // exercises the true schema-driven merge end-to-end: non-secret `site` from
      // instance.metadata + `apiKey`/`appKey` from the Vault payload.
      const instance = buildDatadogInstance();
      const vaultValue = JSON.stringify({ apiKey: 'dd-api-key', appKey: 'dd-app-key' });
      const { svc } = build({ instance, vaultValue });

      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(result.authType).toBe('API_KEY');
      expect(result.creds).toEqual({ site: 'us5.datadoghq.com', apiKey: 'dd-api-key', appKey: 'dd-app-key' });
    });

    it('throws BadRequestException when a multi-field API_KEY vendor is missing a required secret field (datadog appKey)', async () => {
      const instance = buildDatadogInstance();
      const vaultValue = JSON.stringify({ apiKey: 'dd-api-key' });
      const { svc } = build({ instance, vaultValue });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('resolveCredentialsEnvelope (ADP / MTLS_OAUTH2) — REFUSED (SEC-ADP egress proxy)', () => {
    // SEC-ADP (2026-06-05): ADP cert/privateKey/clientSecret must NEVER leave
    // svc. MTLS_OAUTH2 was removed from SUPPORTED_AUTH_TYPES, so the
    // resolve-credentials endpoint now REFUSES ADP — no envelope can ever carry
    // the cert/key/secret. ADP API calls go through AdpProxyService (mTLS egress
    // proxy) instead. These tests are the leak-close regression guard.
    it('refuses to resolve an ADP/MTLS_OAUTH2 instance (400) — creds never materialise into an envelope', async () => {
      const instance = buildAdpInstance();
      const { svc } = build({ instance, vaultValue: ADP_VAULT_OK });

      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toThrow(/not supported for connector authType='MTLS_OAUTH2'/);
    });

    it('rejects on authType BEFORE any Vault read — the cert/key/secret are never even fetched on the resolve path', async () => {
      const instance = buildAdpInstance();
      const { svc, secretRefResolveFn } = build({ instance, vaultValue: ADP_VAULT_OK });

      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toThrow(/not supported for connector authType='MTLS_OAUTH2'/);
      // The SUPPORTED_AUTH_TYPES gate throws before the SecretRef/Vault lookup,
      // so the ADP secrets are never resolved on this path.
      expect(secretRefResolveFn).not.toHaveBeenCalled();
    });
  });

  describe('resolveCredentialsEnvelope (generic_http — Phase 4)', () => {
    function buildHttpInstance(authType: ConnectorAuthTypeENUM, overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
      return {
        connectorInstanceId: INSTANCE_ID,
        organizationId: ORG_ID,
        connectorId: '88888888-8888-8888-8888-888888888888',
        name: 'HTTP target',
        secretRefId: SECRET_REF_ID,
        authType,
        enabled: true,
        lastUsedAt: null,
        metadata: {},
        connector: connectorStub('generic_http', ConnectorAuthTypeENUM.NONE),
        standardFields: EMPTY_STANDARD_FIELDS,
        ...overrides,
      } as ConnectorInstance;
    }

    it('returns a generic_http NONE envelope WITHOUT touching Vault (secretRefId=null path)', async () => {
      const instance = buildHttpInstance(ConnectorAuthTypeENUM.NONE, { secretRefId: null });
      const { svc, secretRefResolveFn } = build({ instance, secretRef: null });
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(result).toMatchObject({
        vendor: 'generic_http',
        authType: ConnectorAuthTypeENUM.NONE,
        creds: {},
      });
      expect(secretRefResolveFn).not.toHaveBeenCalled();
    });

    it('returns a generic_http BEARER envelope with {token}', async () => {
      const instance = buildHttpInstance(ConnectorAuthTypeENUM.BEARER);
      const vaultValue = JSON.stringify({ token: 'sk_test_abc' });
      const { svc } = build({ instance, vaultValue });
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(result).toMatchObject({
        vendor: 'generic_http',
        authType: ConnectorAuthTypeENUM.BEARER,
        creds: { token: 'sk_test_abc' },
      });
    });

    it('returns a generic_http BASIC envelope with {username, password}', async () => {
      const instance = buildHttpInstance(ConnectorAuthTypeENUM.BASIC);
      const vaultValue = JSON.stringify({ username: 'svc', password: 'hunter2' });
      const { svc } = build({ instance, vaultValue });
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(result).toMatchObject({
        vendor: 'generic_http',
        authType: ConnectorAuthTypeENUM.BASIC,
        creds: { username: 'svc', password: 'hunter2' },
      });
    });

    it('returns a generic_http API_KEY envelope with {headerName, value} (headerName from metadata)', async () => {
      const instance = buildHttpInstance(ConnectorAuthTypeENUM.API_KEY, {
        metadata: { headerName: 'X-Custom-Key' },
      });
      const vaultValue = JSON.stringify({ value: 'sk_live_xyz' });
      const { svc } = build({ instance, vaultValue });
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(result).toMatchObject({
        vendor: 'generic_http',
        authType: ConnectorAuthTypeENUM.API_KEY,
        creds: { headerName: 'X-Custom-Key', value: 'sk_live_xyz' },
      });
    });

    it('mints in svc and returns ONLY the accessToken — no clientSecret/tokenUrl on the envelope', async () => {
      const instance = buildHttpInstance(ConnectorAuthTypeENUM.OAUTH2_CLIENT_CREDENTIALS, {
        metadata: {
          tokenUrl: 'https://auth.example.com/oauth/token',
          scopes: 'read:foo write:bar',
        },
      });
      const vaultValue = JSON.stringify({ clientId: 'app-id', clientSecret: 'app-secret' });
      const { svc, genericHttpMintFn } = build({ instance, vaultValue });
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      // svc mints with the Vault clientId/clientSecret + metadata tokenUrl/scopes.
      expect(genericHttpMintFn).toHaveBeenCalledWith({
        clientId: 'app-id',
        clientSecret: 'app-secret',
        tokenUrl: 'https://auth.example.com/oauth/token',
        scopes: 'read:foo write:bar',
      });
      expect(result).toMatchObject({
        vendor: 'generic_http',
        authType: ConnectorAuthTypeENUM.OAUTH2_CLIENT_CREDENTIALS,
        creds: { accessToken: 'minted-cc-token' },
        // The runner keeps it no longer (runner-166-01).
        expiresAt: '2027-01-01T00:05:00.000Z',
      });
      // The long-lived secret must NOT cross the boundary.
      const creds = (result as { creds: Record<string, unknown> }).creds;
      expect(creds.clientSecret).toBeUndefined();
      expect(creds.clientId).toBeUndefined();
      expect(creds.tokenUrl).toBeUndefined();
      expect(creds.scopes).toBeUndefined();
    });

    it('OAUTH2_CLIENT_CREDENTIALS without scopes mints with scopes undefined', async () => {
      const instance = buildHttpInstance(ConnectorAuthTypeENUM.OAUTH2_CLIENT_CREDENTIALS, {
        metadata: { tokenUrl: 'https://auth.example.com/oauth/token' },
      });
      const vaultValue = JSON.stringify({ clientId: 'app-id', clientSecret: 'app-secret' });
      const { svc, genericHttpMintFn } = build({ instance, vaultValue });
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(genericHttpMintFn).toHaveBeenCalledWith({
        clientId: 'app-id',
        clientSecret: 'app-secret',
        tokenUrl: 'https://auth.example.com/oauth/token',
        scopes: undefined,
      });
      expect(result).toMatchObject({
        vendor: 'generic_http',
        authType: ConnectorAuthTypeENUM.OAUTH2_CLIENT_CREDENTIALS,
        creds: { accessToken: 'minted-cc-token' },
      });
    });

    it('OAUTH2_CLIENT_CREDENTIALS throws when metadata.tokenUrl is missing (before minting)', async () => {
      const instance = buildHttpInstance(ConnectorAuthTypeENUM.OAUTH2_CLIENT_CREDENTIALS, {
        metadata: {},
      });
      const vaultValue = JSON.stringify({ clientId: 'app-id', clientSecret: 'app-secret' });
      const { svc, genericHttpMintFn } = build({ instance, vaultValue });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toThrow(/tokenUrl/);
      expect(genericHttpMintFn).not.toHaveBeenCalled();
    });

    it('BEARER throws when Vault secret is missing token', async () => {
      const instance = buildHttpInstance(ConnectorAuthTypeENUM.BEARER);
      const vaultValue = JSON.stringify({});
      const { svc } = build({ instance, vaultValue });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toThrow(/token/);
    });

    it('respects instance.authType when set (multi-auth dispatch); falls back to connector.authType when null', async () => {
      // Sanity check that the resolver reads instance.authType first for the multi-auth path.
      const instance = buildHttpInstance(ConnectorAuthTypeENUM.BEARER);
      const vaultValue = JSON.stringify({ token: 'abc' });
      const { svc } = build({ instance, vaultValue });
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);
      expect((result as { authType: ConnectorAuthTypeENUM }).authType).toBe(ConnectorAuthTypeENUM.BEARER);
    });
  });

  describe('every refusal tells the user in the run what to do (runner-238-01)', () => {
    const connection = (vendor: string, authType: ConnectorAuthTypeENUM, overrides: Partial<ConnectorInstance> = {}): ConnectorInstance =>
      ({
        connectorInstanceId: INSTANCE_ID,
        organizationId: ORG_ID,
        name: 'Mine',
        secretRefId: SECRET_REF_ID,
        authType,
        enabled: true,
        metadata: {},
        connector: connectorStub(vendor, authType),
        standardFields: EMPTY_STANDARD_FIELDS,
        ...overrides,
      }) as ConnectorInstance;
    const AT = ConnectorAuthTypeENUM;
    const APP = { tokenUrl: 'https://auth.example.com/token' };
    const keys = { clientId: 'app-1', clientSecret: 'secret-1' };
    const refusalOf = (svc: ReturnType<typeof build>['svc'], only?: ConnectorAuthTypeENUM): Promise<{ code?: string; userMessage?: string }> =>
      svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID, only).then(
        () => Promise.reject(new Error('it was not refused')),
        (e: BadRequestException) => {
          expect(e).toBeInstanceOf(BadRequestException);
          return e.getResponse() as object;
        },
      );
    const CREDENTIALS = /cannot be used\. Its credentials are incomplete or were not accepted\./;

    it.each<[string, ConnectorInstance, unknown, RegExp]>([
      ['HTTP without a client id', connection('generic_http', AT.OAUTH2_CLIENT_CREDENTIALS, { metadata: APP }), { clientSecret: 'secret-1' }, CREDENTIALS],
      ['HTTP without a token', connection('generic_http', AT.BEARER), {}, CREDENTIALS],
      ['MCP without a token', connection('mcp', AT.BEARER, { metadata: { serverUrl: 'https://mcp.example.com' } }), {}, CREDENTIALS],
      ['MCP without an address', connection('mcp', AT.NONE), {}, CREDENTIALS],
      ['a secret that is not JSON', connection('generic_http', AT.BEARER), 'secret-1', CREDENTIALS],
      ['no secret', connection('stripe', AT.API_KEY, { secretRefId: null }), {}, CREDENTIALS],
      ['turned off', connection('stripe', AT.API_KEY, { enabled: false }), {}, /cannot be used\. It is turned off\./],
      ['a kind that svc gives to nobody', connection('adp', AT.MTLS_OAUTH2), {}, /Connections of this kind do not work here/],
    ])('%s', async (_name, instance, vault, text) => {
      const { svc } = build({ instance, vaultValue: typeof vault === 'string' ? vault : JSON.stringify(vault) });
      const { code, userMessage } = await refusalOf(svc);
      expect(code).toBe('CONNECTION_NOT_USABLE');
      expect(userMessage).toMatch(/connection "Mine"/);
      expect(userMessage).toMatch(text);
      expect(userMessage).not.toContain('secret-1');
    });

    it('another kind than is asked for', async () => {
      const { svc } = build({ instance: connection('stripe', AT.API_KEY) });
      expect((await refusalOf(svc, AT.OLLAMA_CONNECTION)).userMessage).toMatch(/of another kind/);
    });

    it('a client secret that the token endpoint of the user refuses, without what it answered', async () => {
      const { svc, genericHttpMintFn } = build({ instance: connection('generic_http', AT.OAUTH2_CLIENT_CREDENTIALS, { metadata: APP }), vaultValue: JSON.stringify(keys) });
      genericHttpMintFn.mockRejectedValue(new BadRequestException('endpoint said: secret-1'));
      const { code, userMessage } = await refusalOf(svc);
      expect(code).toBe('CONNECTION_NOT_USABLE');
      expect(userMessage).toMatch(CREDENTIALS);
      expect(userMessage).not.toContain('secret-1');
    });

    it('a token endpoint that is down for now is a 503, which is tried again', async () => {
      const { svc, genericHttpMintFn } = build({ instance: connection('generic_http', AT.OAUTH2_CLIENT_CREDENTIALS, { metadata: APP }), vaultValue: JSON.stringify(keys) });
      genericHttpMintFn.mockRejectedValue(new TransientMintError('Unable to reach it'));
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toMatchObject({ status: 503 });
    });

    it('a setting that the guard refuses for its form; a host that is not allowed keeps its own code', async () => {
      const { svc, ssrfGuardFn } = build({ instance: connection('stripe', AT.API_KEY), vaultValue: JSON.stringify({ apiKey: 'k' }) });
      ssrfGuardFn.mockRejectedValueOnce(new BadRequestException({ code: 'INVALID_CONNECTOR_HOST_LABEL', message: 'x' }));
      expect(await refusalOf(svc)).toMatchObject({ code: 'CONNECTION_NOT_USABLE', userMessage: expect.stringContaining('One of its settings is not valid') as string });
      ssrfGuardFn.mockRejectedValueOnce(new BadRequestException({ code: 'CONNECTOR_HOST_NOT_ALLOWED', message: 'x' }));
      expect(await refusalOf(svc)).toEqual({ code: 'CONNECTOR_HOST_NOT_ALLOWED', message: 'x' });
    });
  });

  describe('resolveCredentialsEnvelope for one kind of connection only (svc-979-01)', () => {
    it('refuses another kind before it reads, refreshes or writes a secret', async () => {
      const vaultValue = JSON.stringify({ clientSecret: 's', accessToken: 'a', refreshToken: 'r' });
      const { svc, microsoftRefreshFn, secretRefUpdateFn, secretRefResolveFn, vaultReadFn } = build({ instance: buildMicrosoftInstance('m365'), vaultValue });

      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID, ConnectorAuthTypeENUM.OLLAMA_CONNECTION)).rejects.toThrow(/MICROSOFT_OAUTH2/);

      expect(secretRefResolveFn).not.toHaveBeenCalled();
      expect(vaultReadFn).not.toHaveBeenCalled();
      expect(microsoftRefreshFn).not.toHaveBeenCalled();
      expect(secretRefUpdateFn).not.toHaveBeenCalled();
    });
  });

  describe('resolveCredentialsEnvelope (Microsoft OAUTH2 — svc-refreshes-only)', () => {
    // Vault payload: the three secrets + (after a prior refresh) the cached
    // accessTokenExpiresAt. clientSecret/refreshToken must NEVER reach the runner.
    const MS_VAULT = JSON.stringify({
      clientSecret: 'ms-secret',
      accessToken: 'stale-access',
      refreshToken: 'rt-original',
    });

    it('refreshes in svc and returns ONLY accessToken + non-secret ids (no clientSecret/refreshToken)', async () => {
      const instance = buildMicrosoftInstance('m365');
      const { svc, microsoftRefreshFn, secretRefUpdateFn } = build({ instance, vaultValue: MS_VAULT });
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      // svc performed the refresh with the Graph scope (m365 vendor).
      expect(microsoftRefreshFn).toHaveBeenCalledWith({
        tenantId: 'tenant-abc',
        clientId: 'client-xyz',
        clientSecret: 'ms-secret',
        refreshToken: 'rt-original',
        scope: 'https://graph.microsoft.com/.default',
      });
      expect(result).toMatchObject({
        authType: ConnectorAuthTypeENUM.MICROSOFT_OAUTH2,
        creds: { tenantId: 'tenant-abc', clientId: 'client-xyz', accessToken: 'fresh-ms-token' },
      });
      const creds = (result as { creds: Record<string, unknown> }).creds;
      expect(creds.clientSecret).toBeUndefined();
      expect(creds.refreshToken).toBeUndefined();

      // Q2 (W0.12): write-back goes through secretRefService.update() (Phase-aware).
      expect(secretRefUpdateFn).toHaveBeenCalledTimes(1);
      const writtenPayload = JSON.parse(((secretRefUpdateFn.mock.calls[0] as unknown[])[2] as { value: string }).value) as Record<string, unknown>;
      expect(writtenPayload).toMatchObject({
        clientSecret: 'ms-secret',
        accessToken: 'fresh-ms-token',
        refreshToken: 'rotated-rt',
      });
      expect(typeof writtenPayload.accessTokenExpiresAt).toBe('number');
    });

    it('Q1 expiry-aware: reuses a still-valid cached accessToken WITHOUT refreshing or writing', async () => {
      const farFuture = Date.now() + 60 * 60 * 1000; // 1h out, well past the 10-min safety margin
      const instance = buildMicrosoftInstance('m365');
      const vaultValue = JSON.stringify({
        clientSecret: 'ms-secret',
        accessToken: 'cached-valid-access',
        accessTokenFor: JSON.stringify(['tenant-abc', 'client-xyz']),
        refreshToken: 'rt-original',
        accessTokenExpiresAt: farFuture,
      });
      const { svc, microsoftRefreshFn, secretRefUpdateFn } = build({ instance, vaultValue });
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(microsoftRefreshFn).not.toHaveBeenCalled();
      expect(secretRefUpdateFn).not.toHaveBeenCalled();
      expect((result as { creds: { accessToken: string } }).creds.accessToken).toBe('cached-valid-access');
    });

    it('dynamics365 refreshes with the Dataverse scope and forwards dataverseUrl (no secret)', async () => {
      const instance = buildMicrosoftInstance('dynamics365', {
        metadata: {
          tenantId: 'tenant-abc',
          clientId: 'client-xyz',
          dataverseUrl: 'https://contoso.crm.dynamics.com/api/data/v9.2',
        },
      });
      const { svc, microsoftRefreshFn } = build({ instance, vaultValue: MS_VAULT });
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(microsoftRefreshFn).toHaveBeenCalledWith(expect.objectContaining({ scope: 'https://contoso.crm.dynamics.com/.default' }));
      expect(result).toMatchObject({
        authType: ConnectorAuthTypeENUM.MICROSOFT_OAUTH2,
        creds: { dataverseUrl: 'https://contoso.crm.dynamics.com/api/data/v9.2', accessToken: 'fresh-ms-token' },
      });
      expect((result as { creds: Record<string, unknown> }).creds.clientSecret).toBeUndefined();
    });

    it('dynamics365 rejects a non-https dataverseUrl before refreshing (malformed-scope guard)', async () => {
      const instance = buildMicrosoftInstance('dynamics365', {
        metadata: { tenantId: 'tenant-abc', clientId: 'client-xyz', dataverseUrl: 'http://contoso.crm.dynamics.com' },
      });
      const { svc, microsoftRefreshFn } = build({ instance, vaultValue: MS_VAULT });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toThrow(/https/i);
      expect(microsoftRefreshFn).not.toHaveBeenCalled();
    });

    it.each(['https://vm1.cloud.dynamics.com', 'https://evil.invalid/x.crm.dynamics.com', 'https://contoso.crm.dynamics.com@evil.invalid'])('dynamics365 hands out no stored token, which is still valid, for %s (svc-986-01)', async (dataverseUrl) => {
      const instance = buildMicrosoftInstance('dynamics365', { metadata: { tenantId: 'tenant-abc', clientId: 'client-xyz', dataverseUrl } });
      const vaultValue = JSON.stringify({ ...(JSON.parse(MS_VAULT) as object), accessTokenExpiresAt: Date.now() + 60 * 60 * 1000 });
      const { svc, microsoftRefreshFn } = build({ instance, vaultValue });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toMatchObject({ response: { code: 'CONNECTION_NOT_USABLE', message: expect.stringContaining('must be the https URL of a Dataverse environment') as string } });
      expect(microsoftRefreshFn).not.toHaveBeenCalled();
    });

    it('power-bi refreshes with the Power BI scope', async () => {
      const instance = buildMicrosoftInstance('power-bi');
      const { svc, microsoftRefreshFn } = build({ instance, vaultValue: MS_VAULT });
      await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);
      expect(microsoftRefreshFn).toHaveBeenCalledWith(expect.objectContaining({ scope: 'https://analysis.windows.net/powerbi/api/.default' }));
    });

    it('still resolves (does not throw) when the persist-write fails — in-memory token is returned', async () => {
      const instance = buildMicrosoftInstance('m365');
      const { svc, secretRefService } = build({ instance, vaultValue: MS_VAULT });
      // W0.12: write-back now goes through secretRefService.update() not vault.write().
      (secretRefService.update as jest.Mock).mockRejectedValueOnce(new Error('vault_write_unavailable'));
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);
      expect((result as { creds: { accessToken: string } }).creds.accessToken).toBe('fresh-ms-token');
    });

    it('throws when the Vault payload is missing refreshToken (cannot refresh)', async () => {
      const instance = buildMicrosoftInstance('m365');
      const vaultValue = JSON.stringify({ clientSecret: 'ms-secret', accessToken: 'a' });
      const { svc } = build({ instance, vaultValue });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toThrow(/refreshToken/);
    });
  });

  describe('resolveCredentialsEnvelope (Google OAUTH2 — platform vs BYO)', () => {
    const SCOPES = ['https://www.googleapis.com/auth/gmail.readonly'];

    it('platform-OAuth (no clientSecret stored): forwards refreshToken unchanged, no refresh, no write', async () => {
      const instance = buildGoogleInstance(); // metadata has grantedScopes, NO clientId
      const vaultValue = JSON.stringify({ refreshToken: 'rt-platform' });
      const { svc, googleRefreshFn, secretRefUpdateFn } = build({ instance, vaultValue });
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(googleRefreshFn).not.toHaveBeenCalled();
      expect(secretRefUpdateFn).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        authType: ConnectorAuthTypeENUM.GOOGLE_OAUTH2,
        creds: { refreshToken: 'rt-platform', grantedScopes: SCOPES },
      });
      const creds = (result as { creds: Record<string, unknown> }).creds;
      expect(creds.accessToken).toBeUndefined();
      expect(creds.clientSecret).toBeUndefined();
    });

    describe('keepSignIn, for one that no run uses (D125)', () => {
      const saved = { id: process.env.GOOGLE_CLIENT_ID, secret: process.env.GOOGLE_CLIENT_SECRET };
      beforeEach(() => Object.assign(process.env, { GOOGLE_CLIENT_ID: 'platform', GOOGLE_CLIENT_SECRET: 'platform-secret' }));
      afterEach(() => {
        for (const [name, value] of [
          ['GOOGLE_CLIENT_ID', saved.id],
          ['GOOGLE_CLIENT_SECRET', saved.secret],
        ] as const) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      });

      it('with the app of the platform: uses the refresh token once, stores nothing, and its time begins again', async () => {
        const instance = buildGoogleInstance();
        const { svc, googleRefreshFn, secretRefUpdateFn, restartAgeFn, unmarked } = build({ instance, vaultValue: JSON.stringify({ refreshToken: 'rt-platform' }) });
        await svc.keepSignIn(instance);
        expect(googleRefreshFn.mock.calls).toEqual([[{ clientId: 'platform', clientSecret: 'platform-secret', refreshToken: 'rt-platform' }]]);
        expect(restartAgeFn).toHaveBeenCalledWith(ORG_ID, SECRET_REF_ID);
        expect(unmarked).toHaveLength(1);
        expect(secretRefUpdateFn).not.toHaveBeenCalled();

        googleRefreshFn.mockRejectedValue(new BadRequestException('refused'));
        await expect(svc.keepSignIn(instance)).rejects.toThrow('refused');
        expect(restartAgeFn).toHaveBeenCalledTimes(1);
      });

      it('with an app of the user it renews as a run does', async () => {
        const instance = buildGoogleInstance({ metadata: { clientId: 'byo-client', grantedScopes: SCOPES } });
        const { svc, googleRefreshFn, secretRefUpdateFn, restartAgeFn } = build({ instance, vaultValue: JSON.stringify({ refreshToken: 'rt-byo', clientSecret: 'g-secret' }) });
        await svc.keepSignIn(instance);
        expect(googleRefreshFn.mock.calls).toEqual([[{ clientId: 'byo-client', clientSecret: 'g-secret', refreshToken: 'rt-byo' }]]);
        expect(secretRefUpdateFn).toHaveBeenCalledTimes(1);
        expect(restartAgeFn).not.toHaveBeenCalled();
      });

      it('without an app here there is nothing to do', async () => {
        delete process.env.GOOGLE_CLIENT_SECRET;
        const instance = buildGoogleInstance();
        const { svc, googleRefreshFn, restartAgeFn } = build({ instance, vaultValue: JSON.stringify({ refreshToken: 'rt-platform' }) });
        await svc.keepSignIn(instance);
        expect(googleRefreshFn).not.toHaveBeenCalled();
        expect(restartAgeFn).not.toHaveBeenCalled();
      });
    });

    it('BYO: refreshes in svc and returns ONLY accessToken + clientId (no clientSecret, no refreshToken)', async () => {
      const instance = buildGoogleInstance({
        metadata: { clientId: 'byo-client', grantedScopes: SCOPES },
      });
      const vaultValue = JSON.stringify({ refreshToken: 'rt-byo', clientSecret: 'g-secret' });
      const { svc, googleRefreshFn, secretRefUpdateFn } = build({ instance, vaultValue });
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      // svc performed the refresh with the user's client_id/secret + refresh token.
      expect(googleRefreshFn).toHaveBeenCalledWith({
        clientId: 'byo-client',
        clientSecret: 'g-secret',
        refreshToken: 'rt-byo',
      });
      expect(result).toMatchObject({
        authType: ConnectorAuthTypeENUM.GOOGLE_OAUTH2,
        creds: { clientId: 'byo-client', accessToken: 'fresh-google-token', grantedScopes: SCOPES },
      });
      const creds = (result as { creds: Record<string, unknown> }).creds;
      expect(creds.clientSecret).toBeUndefined();
      expect(creds.refreshToken).toBeUndefined();

      // Persisted (W0.12): clientSecret + refreshToken preserved untouched (Google does
      // not rotate the refresh token), accessToken + expiry written via secretRefService.update().
      expect(secretRefUpdateFn).toHaveBeenCalledTimes(1);
      const writtenPayload = JSON.parse(((secretRefUpdateFn.mock.calls[0] as unknown[])[2] as { value: string }).value) as Record<string, unknown>;
      expect(writtenPayload).toMatchObject({
        clientSecret: 'g-secret',
        refreshToken: 'rt-byo',
        accessToken: 'fresh-google-token',
      });
      expect(typeof writtenPayload.accessTokenExpiresAt).toBe('number');
    });

    it('BYO expiry-aware: reuses a still-valid cached accessToken WITHOUT refreshing or writing', async () => {
      const farFuture = Date.now() + 60 * 60 * 1000; // 1h out, past the 10-min margin
      const instance = buildGoogleInstance({
        metadata: { clientId: 'byo-client', grantedScopes: SCOPES },
      });
      const vaultValue = JSON.stringify({
        refreshToken: 'rt-byo',
        clientSecret: 'g-secret',
        accessToken: 'cached-valid-google',
        accessTokenFor: 'byo-client',
        accessTokenExpiresAt: farFuture,
      });
      const { svc, googleRefreshFn, secretRefUpdateFn } = build({ instance, vaultValue });
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(googleRefreshFn).not.toHaveBeenCalled();
      expect(secretRefUpdateFn).not.toHaveBeenCalled();
      expect((result as { creds: { accessToken: string } }).creds.accessToken).toBe('cached-valid-google');
    });

    it('BYO: a stale cached accessToken (past the safety margin) triggers a fresh refresh', async () => {
      const instance = buildGoogleInstance({
        metadata: { clientId: 'byo-client', grantedScopes: SCOPES },
      });
      const vaultValue = JSON.stringify({
        refreshToken: 'rt-byo',
        clientSecret: 'g-secret',
        accessToken: 'cached-stale-google',
        accessTokenExpiresAt: Date.now() + 60 * 1000, // 1 min out — inside the margin
      });
      const { svc, googleRefreshFn } = build({ instance, vaultValue });
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);
      expect(googleRefreshFn).toHaveBeenCalledTimes(1);
      expect((result as { creds: { accessToken: string } }).creds.accessToken).toBe('fresh-google-token');
    });

    it('BYO with clientSecret but no clientId: fails fast (cannot refresh); error carries no secret', async () => {
      // Corrupt/degenerate state — the create path always stores clientId. The
      // guard avoids sending an empty client_id to Google (opaque invalid_client).
      const instance = buildGoogleInstance({ metadata: { grantedScopes: SCOPES } }); // no clientId
      const vaultValue = JSON.stringify({ refreshToken: 'rt-byo', clientSecret: 'g-secret' });
      const { svc, googleRefreshFn } = build({ instance, vaultValue });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toThrow(/missing clientId/);
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.not.toThrow(/g-secret/);
      expect(googleRefreshFn).not.toHaveBeenCalled();
    });

    it('BYO: still resolves (does not throw) when the persist-write fails — in-memory token is returned', async () => {
      const instance = buildGoogleInstance({
        metadata: { clientId: 'byo-client', grantedScopes: SCOPES },
      });
      const vaultValue = JSON.stringify({ refreshToken: 'rt-byo', clientSecret: 'g-secret' });
      const { svc, secretRefService } = build({ instance, vaultValue });
      // W0.12: write-back now goes through secretRefService.update() not vault.write().
      (secretRefService.update as jest.Mock).mockRejectedValueOnce(new Error('vault_write_unavailable'));
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);
      expect((result as { creds: { accessToken: string } }).creds.accessToken).toBe('fresh-google-token');
    });
  });

  describe('resolveCredentialsEnvelope (ollama — Phase 1 standalone-component credential migration)', () => {
    function buildOllamaInstance(overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
      return {
        connectorInstanceId: INSTANCE_ID,
        organizationId: ORG_ID,
        connectorId: '77777777-7777-7777-7777-777777777777',
        name: 'Local Ollama',
        // No Vault payload — baseUrl is non-secret cleartext on metadata.
        secretRefId: null,
        enabled: true,
        lastUsedAt: null,
        metadata: { baseUrl: 'http://localhost:11434' },
        connector: connectorStub('ollama', ConnectorAuthTypeENUM.OLLAMA_CONNECTION),
        standardFields: EMPTY_STANDARD_FIELDS,
        ...overrides,
      } as ConnectorInstance;
    }

    it('returns an OLLAMA_CONNECTION envelope WITHOUT touching Vault (secretRefId=null path)', async () => {
      const instance = buildOllamaInstance();
      const { svc, secretRefResolveFn, secretRefFindOne } = build({ instance, secretRef: null });
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(result).toMatchObject({
        authType: ConnectorAuthTypeENUM.OLLAMA_CONNECTION,
        creds: { baseUrl: 'http://localhost:11434' },
      });
      expect(secretRefResolveFn).not.toHaveBeenCalled();
      expect(secretRefFindOne).not.toHaveBeenCalled();
    });

    it('throws BadRequestException when metadata.baseUrl is missing', async () => {
      const instance = buildOllamaInstance({ metadata: {} });
      const { svc } = build({ instance, secretRef: null });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when metadata.baseUrl is not a string', async () => {
      const instance = buildOllamaInstance({ metadata: { baseUrl: 12345 } });
      const { svc } = build({ instance, secretRef: null });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('returns NotFoundException for an unknown instance id (no special-casing)', async () => {
      const { svc } = build({ instance: null });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('resolveCredentialsEnvelope (ZENDESK_OAUTH2)', () => {
    function buildZendeskOAuth2Instance(overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
      return {
        connectorInstanceId: INSTANCE_ID,
        organizationId: ORG_ID,
        connectorId: 'aaaabbbb-cccc-dddd-eeee-ffffffffffff',
        name: 'Acme Zendesk OAuth2',
        secretRefId: SECRET_REF_ID,
        authType: ConnectorAuthTypeENUM.ZENDESK_OAUTH2,
        enabled: true,
        lastUsedAt: null,
        // subdomain is type=text → metadata; accessToken is type=password → Vault
        metadata: { subdomain: 'acmedev' },
        connector: connectorStub('zendesk', ConnectorAuthTypeENUM.ZENDESK_API_TOKEN),
        standardFields: EMPTY_STANDARD_FIELDS,
        ...overrides,
      } as ConnectorInstance;
    }

    const ZENDESK_OAUTH2_VAULT = JSON.stringify({ accessToken: 'a'.repeat(20) });

    it('ZENDESK_OAUTH2 is in SUPPORTED_AUTH_TYPES (resolves without throwing BadRequest)', async () => {
      const instance = buildZendeskOAuth2Instance();
      const { svc } = build({ instance, vaultValue: ZENDESK_OAUTH2_VAULT });
      // If ZENDESK_OAUTH2 were not in SUPPORTED_AUTH_TYPES the gate throws BadRequest.
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).resolves.toBeDefined();
    });

    it('returns a ZENDESK_OAUTH2 envelope with subdomain from metadata and accessToken from Vault', async () => {
      const instance = buildZendeskOAuth2Instance();
      const { svc } = build({ instance, vaultValue: ZENDESK_OAUTH2_VAULT });
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(result).toMatchObject({
        authType: ConnectorAuthTypeENUM.ZENDESK_OAUTH2,
        creds: { subdomain: 'acmedev', accessToken: 'a'.repeat(20) },
      });
    });

    it('throws BadRequestException when subdomain is missing from metadata', async () => {
      const instance = buildZendeskOAuth2Instance({ metadata: {} });
      const { svc } = build({ instance, vaultValue: ZENDESK_OAUTH2_VAULT });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when accessToken is missing from Vault', async () => {
      const instance = buildZendeskOAuth2Instance();
      const { svc } = build({ instance, vaultValue: JSON.stringify({}) });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when accessToken is an empty string in Vault', async () => {
      const instance = buildZendeskOAuth2Instance();
      const { svc } = build({ instance, vaultValue: JSON.stringify({ accessToken: '' }) });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  // ---------------------------------------------------------------------------
  // MongoDB (MONGODB_CONNECTION_STRING) — CRITICAL fix audit ref:
  // 2026-05-29-runner-connectors-security.md
  // ---------------------------------------------------------------------------

  function buildMongoDbInstance(overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
    return {
      connectorInstanceId: INSTANCE_ID,
      organizationId: ORG_ID,
      connectorId: 'mongodb-connector-id',
      name: 'My MongoDB Atlas',
      secretRefId: SECRET_REF_ID,
      enabled: true,
      lastUsedAt: null,
      metadata: {
        database: 'production',
      },
      connector: connectorStub('mongodb', ConnectorAuthTypeENUM.MONGODB_CONNECTION_STRING),
      standardFields: EMPTY_STANDARD_FIELDS,
      ...overrides,
    } as ConnectorInstance;
  }

  describe('resolveCredentialsEnvelope (MONGODB_CONNECTION_STRING)', () => {
    it('returns a MONGODB_CONNECTION_STRING envelope with connectionString from Vault and database from metadata', async () => {
      const instance = buildMongoDbInstance();
      const vaultValue = JSON.stringify({ connectionString: 'mongodb+srv://user:pass@cluster.mongodb.net/mydb' });
      const { svc } = build({ instance, vaultValue });

      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(result.authType).toBe(ConnectorAuthTypeENUM.MONGODB_CONNECTION_STRING);
      const creds = result.creds as { connectionString: string; database?: string };
      expect(creds.connectionString).toBe('mongodb+srv://user:pass@cluster.mongodb.net/mydb');
      expect(creds.database).toBe('production');
    });

    it('returns envelope without database field when metadata.database is absent', async () => {
      const instance = buildMongoDbInstance({ metadata: {} });
      const vaultValue = JSON.stringify({ connectionString: 'mongodb://localhost:27017' });
      const { svc } = build({ instance, vaultValue });

      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(result.authType).toBe(ConnectorAuthTypeENUM.MONGODB_CONNECTION_STRING);
      const creds = result.creds as { connectionString: string; database?: string };
      expect(creds.connectionString).toBe('mongodb://localhost:27017');
      expect(creds.database).toBeUndefined();
    });

    it('throws BadRequestException when connectionString is missing from Vault — not apiKey', async () => {
      // This is the regression test: before the fix, the generic materialiseApiKey
      // arm threw "missing apiKey". After the fix it throws "missing connectionString".
      const instance = buildMongoDbInstance();
      const vaultValue = JSON.stringify({ apiKey: 'should-not-be-here' });
      const { svc } = build({ instance, vaultValue });

      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when connectionString is an empty string', async () => {
      const instance = buildMongoDbInstance();
      const vaultValue = JSON.stringify({ connectionString: '' });
      const { svc } = build({ instance, vaultValue });

      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('does not fall through to the generic API_KEY arm (regression guard)', async () => {
      // Verify that a MongoDB instance with the new authType never hits
      // materialiseApiKey, which would throw "missing apiKey".
      const instance = buildMongoDbInstance();
      const vaultValue = JSON.stringify({ connectionString: 'mongodb+srv://u:p@h/db' });
      const { svc } = build({ instance, vaultValue });

      // Should resolve without throwing (proving materialiseMongoDb was called,
      // not materialiseApiKey which would throw "missing apiKey").
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);
      expect(result.authType).toBe(ConnectorAuthTypeENUM.MONGODB_CONNECTION_STRING);
    });
  });

  // ---------------------------------------------------------------------------
  // WooCommerce (WOOCOMMERCE_API_KEY) — CRITICAL fix audit ref:
  // 2026-05-29-runner-connectors-security.md
  // ---------------------------------------------------------------------------

  function buildWoocommerceInstance(overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
    return {
      connectorInstanceId: INSTANCE_ID,
      organizationId: ORG_ID,
      connectorId: 'woocommerce-connector-id',
      name: 'My WooCommerce Store',
      secretRefId: SECRET_REF_ID,
      enabled: true,
      lastUsedAt: null,
      metadata: {
        storeUrl: 'https://mystore.example.com',
      },
      connector: connectorStub('woocommerce', ConnectorAuthTypeENUM.WOOCOMMERCE_API_KEY),
      standardFields: EMPTY_STANDARD_FIELDS,
      ...overrides,
    } as ConnectorInstance;
  }

  describe('resolveCredentialsEnvelope (WOOCOMMERCE_API_KEY)', () => {
    it('returns a WOOCOMMERCE_API_KEY envelope with storeUrl from metadata and consumerKey/consumerSecret from Vault', async () => {
      const instance = buildWoocommerceInstance();
      const vaultValue = JSON.stringify({ consumerKey: 'ck_abc123', consumerSecret: 'cs_xyz789' });
      const { svc } = build({ instance, vaultValue });

      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(result.authType).toBe(ConnectorAuthTypeENUM.WOOCOMMERCE_API_KEY);
      const creds = result.creds as { storeUrl: string; consumerKey: string; consumerSecret: string };
      expect(creds.storeUrl).toBe('https://mystore.example.com');
      expect(creds.consumerKey).toBe('ck_abc123');
      expect(creds.consumerSecret).toBe('cs_xyz789');
    });

    it('throws BadRequestException when consumerKey is missing from Vault — not apiKey', async () => {
      // Regression test: before the fix, the generic materialiseApiKey arm
      // threw "missing apiKey". After the fix it throws "missing consumerKey".
      const instance = buildWoocommerceInstance();
      const vaultValue = JSON.stringify({ apiKey: 'should-not-be-here' });
      const { svc } = build({ instance, vaultValue });

      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when consumerSecret is missing from Vault', async () => {
      const instance = buildWoocommerceInstance();
      const vaultValue = JSON.stringify({ consumerKey: 'ck_abc123' });
      const { svc } = build({ instance, vaultValue });

      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when consumerKey is an empty string', async () => {
      const instance = buildWoocommerceInstance();
      const vaultValue = JSON.stringify({ consumerKey: '', consumerSecret: 'cs_xyz789' });
      const { svc } = build({ instance, vaultValue });

      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when metadata.storeUrl is missing', async () => {
      const instance = buildWoocommerceInstance({ metadata: {} });
      const vaultValue = JSON.stringify({ consumerKey: 'ck_abc123', consumerSecret: 'cs_xyz789' });
      const { svc } = build({ instance, vaultValue });

      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('does not fall through to the generic API_KEY arm (regression guard)', async () => {
      // Verify that a WooCommerce instance with the new authType never hits
      // materialiseApiKey, which would throw "missing apiKey".
      const instance = buildWoocommerceInstance();
      const vaultValue = JSON.stringify({ consumerKey: 'ck_abc123', consumerSecret: 'cs_xyz789' });
      const { svc } = build({ instance, vaultValue });

      // Should resolve without throwing (proving materialiseWoocommerce was called).
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);
      expect(result.authType).toBe(ConnectorAuthTypeENUM.WOOCOMMERCE_API_KEY);
    });
  });

  // ─── Jira OAuth2 refresh-token rotation writeback ─────────────────────────

  describe('resolveCredentialsEnvelope (Jira OAUTH2 — refresh-token rotation writeback)', () => {
    const CLOUD_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const JIRA_VAULT = JSON.stringify({ accessToken: 'old-jira-access', refreshToken: 'old-jira-rt' });

    function buildJiraInstance(overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
      return {
        connectorInstanceId: INSTANCE_ID,
        organizationId: ORG_ID,
        connectorId: 'jira-connector-id',
        name: 'My Jira',
        secretRefId: SECRET_REF_ID,
        enabled: true,
        lastUsedAt: null,
        metadata: { cloudId: CLOUD_ID },
        connector: connectorStub('jira', ConnectorAuthTypeENUM.JIRA_OAUTH2),
        standardFields: EMPTY_STANDARD_FIELDS,
        ...overrides,
      } as ConnectorInstance;
    }

    let envBackup: Record<string, string | undefined> = {};
    let warnSpy: jest.SpyInstance;

    beforeEach(() => {
      warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      envBackup = {
        JIRA_OAUTH_CLIENT_ID: process.env['JIRA_OAUTH_CLIENT_ID'],
        JIRA_OAUTH_CLIENT_SECRET: process.env['JIRA_OAUTH_CLIENT_SECRET'],
      };
      process.env['JIRA_OAUTH_CLIENT_ID'] = 'jira-client-id';
      process.env['JIRA_OAUTH_CLIENT_SECRET'] = 'jira-client-secret';
    });

    afterEach(() => {
      jest.restoreAllMocks();
      for (const [k, v] of Object.entries(envBackup)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });

    it('refreshes and writes the rotated refreshToken back via secretRefService.update (W0.12)', async () => {
      const instance = buildJiraInstance();
      const { svc, jiraRefreshFn, secretRefUpdateFn } = build({ instance, vaultValue: JIRA_VAULT });
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(jiraRefreshFn).toHaveBeenCalledWith({
        clientId: 'jira-client-id',
        clientSecret: 'jira-client-secret',
        refreshToken: 'old-jira-rt',
      });
      // W9.6: the rotated refreshToken is persisted to Vault (asserted below) but is
      // NOT forwarded to the runner — `toEqual` pins the whole creds set.
      expect(result).toEqual({
        authType: ConnectorAuthTypeENUM.JIRA_OAUTH2,
        creds: { cloudId: CLOUD_ID, accessToken: 'fresh-jira-token' },
      });

      // Phase-aware writeback (W0.12): new tokens + expiry persisted via secretRefService.update().
      expect(secretRefUpdateFn).toHaveBeenCalledTimes(1);
      const writtenPayload = JSON.parse(((secretRefUpdateFn.mock.calls[0] as unknown[])[2] as { value: string }).value) as Record<string, unknown>;
      expect(writtenPayload).toMatchObject({ accessToken: 'fresh-jira-token', refreshToken: 'rotated-jira-rt' });
      expect(typeof writtenPayload.accessTokenExpiresAt).toBe('number');
    });

    it('still resolves when the persist-write fails (best-effort writeback)', async () => {
      const instance = buildJiraInstance();
      const { svc, secretRefService } = build({ instance, vaultValue: JIRA_VAULT });
      // W0.12: write-back now goes through secretRefService.update() not vault.write().
      (secretRefService.update as jest.Mock).mockRejectedValueOnce(new Error('vault_unavailable'));
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);
      expect((result as { creds: { accessToken: string } }).creds.accessToken).toBe('fresh-jira-token');
    });

    it('falls back to stored tokens when env vars are not configured and emits a WARN', async () => {
      delete process.env['JIRA_OAUTH_CLIENT_ID'];
      delete process.env['JIRA_OAUTH_CLIENT_SECRET'];
      const instance = buildJiraInstance();
      const { svc, jiraRefreshFn, secretRefUpdateFn } = build({ instance, vaultValue: JIRA_VAULT });
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(jiraRefreshFn).not.toHaveBeenCalled();
      expect(secretRefUpdateFn).not.toHaveBeenCalled();
      expect((result as { creds: { accessToken: string } }).creds.accessToken).toBe('old-jira-access');
      // A misconfigured deployment serving stale tokens must be visible in logs.
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(INSTANCE_ID));
    });

    it('throws BadRequestException when cloudId is missing from metadata', async () => {
      const instance = buildJiraInstance({ metadata: {} });
      const { svc } = build({ instance, vaultValue: JIRA_VAULT });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toThrow(/cloudId/);
    });

    it('throws BadRequestException when refreshToken is missing from Vault', async () => {
      const instance = buildJiraInstance();
      const { svc } = build({ instance, vaultValue: JSON.stringify({ accessToken: 'only-access' }) });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toThrow(/refreshToken/);
    });
  });

  // ─── QuickBooks OAuth2 refresh-token rotation writeback ───────────────────

  describe('resolveCredentialsEnvelope (QuickBooks OAUTH2 — refresh-token rotation writeback)', () => {
    const REALM_ID = '123456789012';
    const QBO_VAULT = JSON.stringify({ accessToken: 'old-qbo-access', refreshToken: 'old-qbo-rt' });

    function buildQboInstance(overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
      return {
        connectorInstanceId: INSTANCE_ID,
        organizationId: ORG_ID,
        connectorId: 'qbo-connector-id',
        name: 'My QuickBooks',
        secretRefId: SECRET_REF_ID,
        enabled: true,
        lastUsedAt: null,
        metadata: { realmId: REALM_ID },
        connector: connectorStub('quickbooks', ConnectorAuthTypeENUM.QUICKBOOKS_OAUTH2),
        standardFields: EMPTY_STANDARD_FIELDS,
        ...overrides,
      } as ConnectorInstance;
    }

    let envBackup: Record<string, string | undefined> = {};
    let warnSpy: jest.SpyInstance;

    beforeEach(() => {
      warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      envBackup = {
        QUICKBOOKS_OAUTH_CLIENT_ID: process.env['QUICKBOOKS_OAUTH_CLIENT_ID'],
        QUICKBOOKS_OAUTH_CLIENT_SECRET: process.env['QUICKBOOKS_OAUTH_CLIENT_SECRET'],
      };
      process.env['QUICKBOOKS_OAUTH_CLIENT_ID'] = 'qbo-client-id';
      process.env['QUICKBOOKS_OAUTH_CLIENT_SECRET'] = 'qbo-client-secret';
    });

    afterEach(() => {
      jest.restoreAllMocks();
      for (const [k, v] of Object.entries(envBackup)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });

    it('refreshes and writes the rotated refreshToken back via secretRefService.update (W0.12)', async () => {
      const instance = buildQboInstance();
      const { svc, quickbooksRefreshFn, secretRefUpdateFn } = build({ instance, vaultValue: QBO_VAULT });
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(quickbooksRefreshFn).toHaveBeenCalledWith({
        clientId: 'qbo-client-id',
        clientSecret: 'qbo-client-secret',
        refreshToken: 'old-qbo-rt',
      });
      // W9.6: the rotated refreshToken is persisted to Vault (asserted below) but is
      // NOT forwarded to the runner — `toEqual` pins the whole creds set.
      expect(result).toEqual({
        authType: ConnectorAuthTypeENUM.QUICKBOOKS_OAUTH2,
        creds: { realmId: REALM_ID, accessToken: 'fresh-qbo-token' },
      });

      expect(secretRefUpdateFn).toHaveBeenCalledTimes(1);
      const writtenPayload = JSON.parse(((secretRefUpdateFn.mock.calls[0] as unknown[])[2] as { value: string }).value) as Record<string, unknown>;
      expect(writtenPayload).toMatchObject({ accessToken: 'fresh-qbo-token', refreshToken: 'rotated-qbo-rt' });
      expect(typeof writtenPayload.accessTokenExpiresAt).toBe('number');
    });

    it('still resolves when persist-write fails', async () => {
      const instance = buildQboInstance();
      const { svc, secretRefService } = build({ instance, vaultValue: QBO_VAULT });
      // W0.12: write-back now goes through secretRefService.update() not vault.write().
      (secretRefService.update as jest.Mock).mockRejectedValueOnce(new Error('vault_unavailable'));
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);
      expect((result as { creds: { accessToken: string } }).creds.accessToken).toBe('fresh-qbo-token');
    });

    it('falls back to stored tokens when env vars are not configured and emits a WARN', async () => {
      delete process.env['QUICKBOOKS_OAUTH_CLIENT_ID'];
      delete process.env['QUICKBOOKS_OAUTH_CLIENT_SECRET'];
      const instance = buildQboInstance();
      const { svc, quickbooksRefreshFn, secretRefUpdateFn } = build({ instance, vaultValue: QBO_VAULT });
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(quickbooksRefreshFn).not.toHaveBeenCalled();
      expect(secretRefUpdateFn).not.toHaveBeenCalled();
      expect((result as { creds: { accessToken: string } }).creds.accessToken).toBe('old-qbo-access');
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(INSTANCE_ID));
    });
  });

  // ─── Zoom OAuth2 refresh-token rotation writeback ─────────────────────────

  describe('resolveCredentialsEnvelope (Zoom OAUTH2 — refresh-token rotation writeback)', () => {
    const ZOOM_USER_ID = 'KDcmVqTmQAK9e3p4d6vl3A';
    const ZOOM_ACCOUNT_ID = 'acc_abc123';
    const ZOOM_VAULT = JSON.stringify({ accessToken: 'old-zoom-access', refreshToken: 'old-zoom-rt' });

    function buildZoomInstance(overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
      return {
        connectorInstanceId: INSTANCE_ID,
        organizationId: ORG_ID,
        connectorId: 'zoom-connector-id',
        name: 'My Zoom',
        secretRefId: SECRET_REF_ID,
        enabled: true,
        lastUsedAt: null,
        metadata: { userId: ZOOM_USER_ID, accountId: ZOOM_ACCOUNT_ID },
        connector: connectorStub('zoom', ConnectorAuthTypeENUM.ZOOM_OAUTH2),
        standardFields: EMPTY_STANDARD_FIELDS,
        ...overrides,
      } as ConnectorInstance;
    }

    let envBackup: Record<string, string | undefined> = {};
    let warnSpy: jest.SpyInstance;

    beforeEach(() => {
      warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      envBackup = {
        ZOOM_OAUTH_CLIENT_ID: process.env['ZOOM_OAUTH_CLIENT_ID'],
        ZOOM_OAUTH_CLIENT_SECRET: process.env['ZOOM_OAUTH_CLIENT_SECRET'],
      };
      process.env['ZOOM_OAUTH_CLIENT_ID'] = 'zoom-client-id';
      process.env['ZOOM_OAUTH_CLIENT_SECRET'] = 'zoom-client-secret';
    });

    afterEach(() => {
      jest.restoreAllMocks();
      for (const [k, v] of Object.entries(envBackup)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });

    it('refreshes and writes the rotated refreshToken back via secretRefService.update (W0.12)', async () => {
      const instance = buildZoomInstance();
      const { svc, zoomRefreshFn, secretRefUpdateFn } = build({ instance, vaultValue: ZOOM_VAULT });
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(zoomRefreshFn).toHaveBeenCalledWith({
        clientId: 'zoom-client-id',
        clientSecret: 'zoom-client-secret',
        refreshToken: 'old-zoom-rt',
      });
      expect(result).toMatchObject({
        authType: ConnectorAuthTypeENUM.ZOOM_OAUTH2,
        creds: { userId: ZOOM_USER_ID, accountId: ZOOM_ACCOUNT_ID, accessToken: 'fresh-zoom-token' },
      });

      expect(secretRefUpdateFn).toHaveBeenCalledTimes(1);
      const writtenPayload = JSON.parse(((secretRefUpdateFn.mock.calls[0] as unknown[])[2] as { value: string }).value) as Record<string, unknown>;
      expect(writtenPayload).toMatchObject({ accessToken: 'fresh-zoom-token', refreshToken: 'rotated-zoom-rt' });
      expect(typeof writtenPayload.accessTokenExpiresAt).toBe('number');
    });

    it('still resolves when persist-write fails', async () => {
      const instance = buildZoomInstance();
      const { svc, secretRefService } = build({ instance, vaultValue: ZOOM_VAULT });
      // W0.12: write-back now goes through secretRefService.update() not vault.write().
      (secretRefService.update as jest.Mock).mockRejectedValueOnce(new Error('vault_unavailable'));
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);
      expect((result as { creds: { accessToken: string } }).creds.accessToken).toBe('fresh-zoom-token');
    });

    it('falls back to stored tokens when env vars are not configured and emits a WARN', async () => {
      delete process.env['ZOOM_OAUTH_CLIENT_ID'];
      delete process.env['ZOOM_OAUTH_CLIENT_SECRET'];
      const instance = buildZoomInstance();
      const { svc, zoomRefreshFn, secretRefUpdateFn } = build({ instance, vaultValue: ZOOM_VAULT });
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(zoomRefreshFn).not.toHaveBeenCalled();
      expect(secretRefUpdateFn).not.toHaveBeenCalled();
      expect((result as { creds: { accessToken: string } }).creds.accessToken).toBe('old-zoom-access');
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(INSTANCE_ID));
    });
  });

  // ─── Xero OAuth2 refresh-token rotation writeback ─────────────────────────

  describe('resolveCredentialsEnvelope (Xero OAUTH2 — refresh-token rotation writeback)', () => {
    const XERO_TENANT_ID = 'ffffffff-eeee-dddd-cccc-bbbbbbbbbbbb';
    const XERO_VAULT = JSON.stringify({ accessToken: 'old-xero-access', refreshToken: 'old-xero-rt' });

    function buildXeroInstance(overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
      return {
        connectorInstanceId: INSTANCE_ID,
        organizationId: ORG_ID,
        connectorId: 'xero-connector-id',
        name: 'My Xero',
        secretRefId: SECRET_REF_ID,
        enabled: true,
        lastUsedAt: null,
        metadata: { tenantId: XERO_TENANT_ID },
        connector: connectorStub('xero', ConnectorAuthTypeENUM.XERO_OAUTH2),
        standardFields: EMPTY_STANDARD_FIELDS,
        ...overrides,
      } as ConnectorInstance;
    }

    let envBackup: Record<string, string | undefined> = {};
    let warnSpy: jest.SpyInstance;

    beforeEach(() => {
      warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      envBackup = {
        XERO_OAUTH_CLIENT_ID: process.env['XERO_OAUTH_CLIENT_ID'],
        XERO_OAUTH_CLIENT_SECRET: process.env['XERO_OAUTH_CLIENT_SECRET'],
      };
      process.env['XERO_OAUTH_CLIENT_ID'] = 'xero-client-id';
      process.env['XERO_OAUTH_CLIENT_SECRET'] = 'xero-client-secret';
    });

    afterEach(() => {
      jest.restoreAllMocks();
      for (const [k, v] of Object.entries(envBackup)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });

    it('refreshes and writes the rotated refreshToken back via secretRefService.update (W0.12)', async () => {
      const instance = buildXeroInstance();
      const { svc, xeroRefreshFn, secretRefUpdateFn } = build({ instance, vaultValue: XERO_VAULT });
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(xeroRefreshFn).toHaveBeenCalledWith({
        clientId: 'xero-client-id',
        clientSecret: 'xero-client-secret',
        refreshToken: 'old-xero-rt',
      });
      expect(result).toMatchObject({
        authType: ConnectorAuthTypeENUM.XERO_OAUTH2,
        creds: { tenantId: XERO_TENANT_ID, accessToken: 'fresh-xero-token' },
      });

      expect(secretRefUpdateFn).toHaveBeenCalledTimes(1);
      const writtenPayload = JSON.parse(((secretRefUpdateFn.mock.calls[0] as unknown[])[2] as { value: string }).value) as Record<string, unknown>;
      expect(writtenPayload).toMatchObject({ accessToken: 'fresh-xero-token', refreshToken: 'rotated-xero-rt' });
      expect(typeof writtenPayload.accessTokenExpiresAt).toBe('number');
    });

    it('still resolves when persist-write fails', async () => {
      const instance = buildXeroInstance();
      const { svc, secretRefService } = build({ instance, vaultValue: XERO_VAULT });
      // W0.12: write-back now goes through secretRefService.update() not vault.write().
      (secretRefService.update as jest.Mock).mockRejectedValueOnce(new Error('vault_unavailable'));
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);
      expect((result as { creds: { accessToken: string } }).creds.accessToken).toBe('fresh-xero-token');
    });

    it('falls back to stored tokens when env vars are not configured and emits a WARN', async () => {
      delete process.env['XERO_OAUTH_CLIENT_ID'];
      delete process.env['XERO_OAUTH_CLIENT_SECRET'];
      const instance = buildXeroInstance();
      const { svc, xeroRefreshFn, secretRefUpdateFn } = build({ instance, vaultValue: XERO_VAULT });
      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(xeroRefreshFn).not.toHaveBeenCalled();
      expect(secretRefUpdateFn).not.toHaveBeenCalled();
      expect((result as { creds: { accessToken: string } }).creds.accessToken).toBe('old-xero-access');
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(INSTANCE_ID));
    });
  });

  // ─── Pattern-E fix: AWS_ACCESS_KEY queueUrl is SQS-only ──────────────────────
  // The resolve arm previously required queueUrl unconditionally, which caused
  // a BadRequestException for every non-SQS AWS vendor that shares this authType
  // (aws-dynamodb, aws-kinesis, aws-lambda, aws-comprehend, aws-redshift,
  // aws-bedrock).  Fix: queueUrl is required only when vendor === 'sqs';
  // other vendors get a 3-field {accessKeyId, secretAccessKey, region} envelope.
  describe('resolveCredentialsEnvelope (AWS_ACCESS_KEY)', () => {
    const AWS_VAULT = JSON.stringify({ secretAccessKey: 'aws-secret-key-abc' });

    function buildAwsInstance(vendor: string, metadata: Record<string, unknown>, overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
      return {
        connectorInstanceId: INSTANCE_ID,
        organizationId: ORG_ID,
        connectorId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
        name: `AWS ${vendor} instance`,
        secretRefId: SECRET_REF_ID,
        enabled: true,
        lastUsedAt: null,
        metadata,
        connector: connectorStub(vendor, ConnectorAuthTypeENUM.AWS_ACCESS_KEY),
        authType: null,
        standardFields: EMPTY_STANDARD_FIELDS,
        ...overrides,
      } as unknown as ConnectorInstance;
    }

    // ── SQS: 4-field shape (includes queueUrl) ───────────────────────────────

    it('sqs: returns a 4-field envelope including queueUrl', async () => {
      const instance = buildAwsInstance('sqs', {
        accessKeyId: 'AKIASQSEXAMPLE',
        region: 'us-east-1',
        queueUrl: 'https://sqs.us-east-1.amazonaws.com/123456789012/my-queue',
      });
      const { svc } = build({ instance, vaultValue: AWS_VAULT });

      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(result.authType).toBe('AWS_ACCESS_KEY');
      expect(result.creds).toEqual({
        accessKeyId: 'AKIASQSEXAMPLE',
        secretAccessKey: 'aws-secret-key-abc',
        region: 'us-east-1',
        queueUrl: 'https://sqs.us-east-1.amazonaws.com/123456789012/my-queue',
      });
    });

    it('sqs: throws BadRequestException when queueUrl is missing', async () => {
      const instance = buildAwsInstance('sqs', {
        accessKeyId: 'AKIASQSEXAMPLE',
        region: 'us-east-1',
        // queueUrl deliberately omitted
      });
      const { svc } = build({ instance, vaultValue: AWS_VAULT });

      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    // ── Non-SQS vendors: 3-field shape (no queueUrl) ─────────────────────────

    it.each([
      ['aws-dynamodb', 'AKIADYNAMODB'],
      ['aws-kinesis', 'AKIAKINESIS'],
      ['aws-lambda', 'AKIALAMBDA'],
      ['aws-comprehend', 'AKIACOMPREHEND'],
      ['aws-redshift', 'AKIAREDSHIFT'],
      ['aws-bedrock', 'AKIABEDROCK'],
    ])('%s: returns a 3-field envelope (no queueUrl) and does NOT throw', async (vendor, accessKeyId) => {
      const instance = buildAwsInstance(vendor, {
        accessKeyId,
        region: 'us-east-1',
        // no queueUrl
      });
      const { svc } = build({ instance, vaultValue: AWS_VAULT });

      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(result.authType).toBe('AWS_ACCESS_KEY');
      expect(result.creds).toEqual({
        accessKeyId,
        secretAccessKey: 'aws-secret-key-abc',
        region: 'us-east-1',
      });
      // queueUrl must be absent — the runner component must not receive a
      // stale undefined that could mask a missing field guard.
      expect((result.creds as Record<string, unknown>)['queueUrl']).toBeUndefined();
    });

    it('aws-dynamodb: still throws BadRequestException when a required base field (accessKeyId) is missing', async () => {
      const instance = buildAwsInstance('aws-dynamodb', {
        // accessKeyId deliberately omitted
        region: 'us-east-1',
      });
      const { svc } = build({ instance, vaultValue: AWS_VAULT });

      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('aws-kinesis: throws BadRequestException when secretAccessKey is absent', async () => {
      const instance = buildAwsInstance('aws-kinesis', {
        accessKeyId: 'AKIAKINESIS',
        region: 'us-east-1',
        // secretAccessKey deliberately omitted from vault payload
      });
      const { svc } = build({ instance, vaultValue: JSON.stringify({}) });

      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('aws-lambda: throws BadRequestException when region is absent', async () => {
      const instance = buildAwsInstance('aws-lambda', {
        accessKeyId: 'AKIALAMBDA',
        // region deliberately omitted
      });
      const { svc } = build({ instance, vaultValue: AWS_VAULT });

      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  // ─── B2: Contentful — accessToken (Vault) + spaceId (metadata), authType=API_KEY ──
  describe('resolveCredentialsEnvelope (Contentful — vendor-arm API_KEY intercept)', () => {
    function buildContentfulInstance(overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
      return {
        connectorInstanceId: INSTANCE_ID,
        organizationId: ORG_ID,
        connectorId: 'contentful-connector-id',
        name: 'My Contentful Space',
        secretRefId: SECRET_REF_ID,
        enabled: true,
        lastUsedAt: null,
        metadata: {
          spaceId: 'abc123spaceId',
        },
        connector: connectorStub('contentful', ConnectorAuthTypeENUM.API_KEY),
        standardFields: EMPTY_STANDARD_FIELDS,
        ...overrides,
      } as ConnectorInstance;
    }

    it('returns an API_KEY envelope with accessToken from Vault and spaceId from metadata', async () => {
      const instance = buildContentfulInstance();
      const vaultValue = JSON.stringify({ accessToken: 'cda-tok-abc123' });
      const { svc } = build({ instance, vaultValue });

      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(result.authType).toBe(ConnectorAuthTypeENUM.API_KEY);
      const creds = result.creds as { accessToken: string; spaceId: string };
      expect(creds.accessToken).toBe('cda-tok-abc123');
      expect(creds.spaceId).toBe('abc123spaceId');
    });

    it('does NOT fall through to the generic API_KEY arm (regression guard)', async () => {
      // Before the fix, the generic arm would throw "missing apiKey" because the vault
      // payload contains accessToken, not apiKey.
      const instance = buildContentfulInstance();
      const vaultValue = JSON.stringify({ accessToken: 'cda-tok-abc123' });
      const { svc } = build({ instance, vaultValue });

      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      // authType is API_KEY (the real enum value); spaceId is present; no apiKey field.
      expect(result.authType).toBe(ConnectorAuthTypeENUM.API_KEY);
      expect((result.creds as Record<string, unknown>)['apiKey']).toBeUndefined();
    });

    it('throws BadRequestException when accessToken is missing from Vault', async () => {
      const instance = buildContentfulInstance();
      const vaultValue = JSON.stringify({ spaceId: 'abc123spaceId' });
      const { svc } = build({ instance, vaultValue });

      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when accessToken is empty', async () => {
      const instance = buildContentfulInstance();
      const vaultValue = JSON.stringify({ accessToken: '' });
      const { svc } = build({ instance, vaultValue });

      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when spaceId is missing from metadata', async () => {
      const instance = buildContentfulInstance({ metadata: {} });
      const vaultValue = JSON.stringify({ accessToken: 'cda-tok-abc123' });
      const { svc } = build({ instance, vaultValue });

      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when spaceId is empty string', async () => {
      const instance = buildContentfulInstance({ metadata: { spaceId: '' } });
      const vaultValue = JSON.stringify({ accessToken: 'cda-tok-abc123' });
      const { svc } = build({ instance, vaultValue });

      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  // ─── D1: Trello — apiKey + token (both Vault password-typed) ────────────────
  describe('resolveCredentialsEnvelope (Trello — vendor-arm API_KEY intercept)', () => {
    function buildTrelloInstance(overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
      return {
        connectorInstanceId: INSTANCE_ID,
        organizationId: ORG_ID,
        connectorId: 'trello-connector-id',
        name: 'My Trello Workspace',
        secretRefId: SECRET_REF_ID,
        enabled: true,
        lastUsedAt: null,
        metadata: {},
        connector: connectorStub('trello', ConnectorAuthTypeENUM.API_KEY),
        standardFields: EMPTY_STANDARD_FIELDS,
        ...overrides,
      } as ConnectorInstance;
    }

    it('returns an API_KEY envelope with both apiKey and token from Vault', async () => {
      const instance = buildTrelloInstance();
      const vaultValue = JSON.stringify({ apiKey: 'trello-api-key', token: 'trello-token-abc' });
      const { svc } = build({ instance, vaultValue });

      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(result.authType).toBe('API_KEY');
      const creds = result.creds as { apiKey: string; token: string };
      expect(creds.apiKey).toBe('trello-api-key');
      expect(creds.token).toBe('trello-token-abc');
    });

    it('does NOT fall through to the generic API_KEY arm — token is present in creds', async () => {
      // Before the fix the generic arm returned only { apiKey }, dropping token.
      const instance = buildTrelloInstance();
      const vaultValue = JSON.stringify({ apiKey: 'trello-api-key', token: 'trello-token-abc' });
      const { svc } = build({ instance, vaultValue });

      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect((result.creds as Record<string, unknown>)['token']).toBe('trello-token-abc');
    });

    it('throws BadRequestException when apiKey is missing from Vault', async () => {
      const instance = buildTrelloInstance();
      const vaultValue = JSON.stringify({ token: 'trello-token-abc' });
      const { svc } = build({ instance, vaultValue });

      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when token is missing from Vault', async () => {
      const instance = buildTrelloInstance();
      const vaultValue = JSON.stringify({ apiKey: 'trello-api-key' });
      const { svc } = build({ instance, vaultValue });

      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when token is empty', async () => {
      const instance = buildTrelloInstance();
      const vaultValue = JSON.stringify({ apiKey: 'trello-api-key', token: '' });
      const { svc } = build({ instance, vaultValue });

      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  // ─── Yotpo — appKey (metadata) + JIT-minted accessToken (class-1 async-mint,
  //     connector depth campaign). P3 (secret-distribution hygiene): secretKey
  //     is read from Vault ONLY to perform the mint and no longer forwarded —
  //     this arm now matches cvent/domo/zoominfo exactly (the LEGACY-COMPAT
  //     forwarding P1 shipped is retired now that the runner's three typed
  //     components consume accessToken — P2, runner `5c990664`). Full
  //     materialiser-logic coverage lives in yotpo.credentials.spec.ts; this
  //     block covers dispatch through the real service end-to-end. ───────────
  describe('resolveCredentialsEnvelope (Yotpo — vendor-arm API_KEY intercept, class-1 async-mint)', () => {
    function buildYotpoInstance(overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
      return {
        connectorInstanceId: INSTANCE_ID,
        organizationId: ORG_ID,
        connectorId: 'yotpo-connector-id',
        name: 'My Yotpo Store',
        secretRefId: SECRET_REF_ID,
        enabled: true,
        lastUsedAt: null,
        metadata: {
          appKey: 'yotpo-app-key-123',
        },
        connector: connectorStub('yotpo', ConnectorAuthTypeENUM.API_KEY),
        standardFields: EMPTY_STANDARD_FIELDS,
        ...overrides,
      } as ConnectorInstance;
    }

    it('returns an API_KEY envelope with appKey (metadata) + minted accessToken — secretKey stops at svc (P3)', async () => {
      const instance = buildYotpoInstance();
      const vaultValue = JSON.stringify({ secretKey: 'yotpo-secret-key-xyz' });
      const { svc, yotpoMintFn } = build({ instance, vaultValue });

      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(result.authType).toBe('API_KEY');
      // Whole-set equality — an extra field (e.g. a reverted secretKey
      // forward) fails this exactly as loudly as a missing one.
      expect(result.creds).toEqual({ appKey: 'yotpo-app-key-123', accessToken: 'fresh-yotpo-token' });
      expect('secretKey' in (result.creds as object)).toBe(false);
      // secretKey is still READ (to perform the mint) — it just never rides
      // in the returned envelope.
      expect(yotpoMintFn).toHaveBeenCalledWith('yotpo-app-key-123', 'yotpo-secret-key-xyz');
    });

    // Negative control: proves the assertions above are not vacuous. If the
    // materialiser reverted to P1's LEGACY-COMPAT shape (secretKey forwarded
    // alongside accessToken), both would fail.
    it('negative control: the drop-secretKey assertions FAIL against a reverted (P1 LEGACY-COMPAT) envelope', () => {
      const legacyCompatCreds = { appKey: 'yotpo-app-key-123', secretKey: 'yotpo-secret-key-xyz', accessToken: 'fresh-yotpo-token' };
      expect(() => expect(legacyCompatCreds).toEqual({ appKey: 'yotpo-app-key-123', accessToken: 'fresh-yotpo-token' })).toThrow();
      expect('secretKey' in legacyCompatCreds).toBe(true);
    });

    it('does NOT fall through to the generic API_KEY arm — accessToken is present in creds', async () => {
      // Without the vendor-arm intercept the generic arm would forward
      // { appKey, secretKey } verbatim with no mint and no accessToken.
      const instance = buildYotpoInstance();
      const vaultValue = JSON.stringify({ secretKey: 'yotpo-secret-key-xyz' });
      const { svc } = build({ instance, vaultValue });

      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect((result.creds as Record<string, unknown>)['accessToken']).toBe('fresh-yotpo-token');
    });

    it('throws BadRequestException when appKey is missing from metadata', async () => {
      const instance = buildYotpoInstance({ metadata: {} });
      const vaultValue = JSON.stringify({ secretKey: 'yotpo-secret-key-xyz' });
      const { svc } = build({ instance, vaultValue });

      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when secretKey is missing from Vault', async () => {
      const instance = buildYotpoInstance();
      const vaultValue = JSON.stringify({});
      const { svc } = build({ instance, vaultValue });

      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    // Mint-failure / timeout-classification coverage (never a silent envelope
    // without accessToken; transient vs genuine-credential classification)
    // lives in yotpo.credentials.spec.ts, which mocks deps.yotpoToken directly —
    // this file's shared `build()` helper has no seam for overriding an
    // individual token service's return value per-test.
  });

  describe('resolveCredentialsEnvelope (Shopware, svc-984-01)', () => {
    const shopware = (metadata: Record<string, unknown>) =>
      ({
        connectorInstanceId: INSTANCE_ID,
        organizationId: ORG_ID,
        connectorId: 'shopware-connector-id',
        name: 'My store',
        secretRefId: SECRET_REF_ID,
        enabled: true,
        metadata,
        connector: connectorStub('shopware', ConnectorAuthTypeENUM.API_KEY),
        standardFields: EMPTY_STANDARD_FIELDS,
      }) as ConnectorInstance;

    it('the runner gets a token, the address, and until when it is valid, but no key', async () => {
      const { svc, shopwareMintFn, ssrfGuardFn } = build({ instance: shopware({ baseUrl: 'https://shop.example' }), vaultValue: JSON.stringify({ accessKey: 'SWIA1', secretKey: 'secret-1' }) });

      expect(await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).toEqual({
        vendor: 'shopware',
        authType: 'API_KEY',
        creds: { baseUrl: 'https://shop.example', accessToken: 'fresh-shopware-token' },
        expiresAt: '2026-12-23T10:10:00.000Z',
      });
      expect(shopwareMintFn).toHaveBeenCalledWith('https://shop.example', 'SWIA1', 'secret-1');
      expect(ssrfGuardFn.mock.invocationCallOrder[0]).toBeLessThan(shopwareMintFn.mock.invocationCallOrder[0]);
    });

    it('an old connection without a secret key says that it has to be made again', async () => {
      const { svc, shopwareMintFn } = build({ instance: shopware({ baseUrl: 'https://shop.example' }), vaultValue: JSON.stringify({ accessKey: 'SWSC1' }) });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toMatchObject({
        response: { code: 'CONNECTION_NOT_USABLE', userMessage: expect.stringMatching(/cannot be used\. Enter it again with the Access Key ID and the Secret Access Key of an integration\.$/) as string },
      });

      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toThrow(/no secretKey\. Reconnect it/);
      expect(shopwareMintFn).not.toHaveBeenCalled();
    });
  });

  describe.each([
    {
      vendor: 'helpscout',
      metadata: { appId: 'id-1' },
      secret: { appSecret: 'secret-1' },
      creds: {},
      asked: ['helpscout', 'https://api.helpscout.net', 'id-1', 'secret-1'],
      old: { apiKey: 'pasted' },
      missing: /no appId\. Reconnect it with the App ID and the App Secret/,
    },
    {
      vendor: 'zuora',
      metadata: { baseUrl: 'https://rest.zuora.com', clientId: 'id-1' },
      secret: { clientSecret: 'secret-1' },
      creds: { baseUrl: 'https://rest.zuora.com' },
      asked: ['zuora', 'https://rest.zuora.com', 'id-1', 'secret-1'],
      old: { accessToken: 'pasted' },
      missing: /no (baseUrl|clientId)\. Reconnect it with the Client ID and the Client Secret/,
    },
    {
      vendor: 'greenhouse',
      metadata: { clientId: 'id-1', userId: '77' },
      secret: { clientSecret: 'secret-1' },
      creds: {},
      asked: ['greenhouse', 'https://auth.greenhouse.io', 'id-1', 'secret-1', '77'],
      old: { apiKey: 'harvest-v1' },
      missing: /no clientId\. Reconnect it with the Client ID and the Client Secret of a Harvest V3/,
    },
  ])('resolveCredentialsEnvelope ($vendor, runner-080-02, runner-149-03, runner-076-01)', ({ vendor, metadata, secret, creds, asked, old, missing }) => {
    const HOUR = 3_600_000;
    const instance = (meta: Record<string, unknown> = metadata) =>
      ({
        connectorInstanceId: INSTANCE_ID,
        organizationId: ORG_ID,
        connectorId: 'connector-id',
        name: 'Mine',
        secretRefId: SECRET_REF_ID,
        enabled: true,
        metadata: meta,
        connector: connectorStub(vendor, ConnectorAuthTypeENUM.API_KEY),
        standardFields: EMPTY_STANDARD_FIELDS,
      }) as ConnectorInstance;

    /** What is in the vault after the first run. */
    async function storedByFirstRun(expiresAt: Date): Promise<string> {
      const first = build({ instance: instance(), vaultValue: JSON.stringify(secret) });
      first.clientCredentialsMintFn.mockResolvedValue({ accessToken: 'token-1', expiresAt });
      expect(await first.svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).toEqual({ vendor, authType: 'API_KEY', creds: { ...creds, accessToken: 'token-1' }, expiresAt: expiresAt.toISOString() });
      expect(first.clientCredentialsMintFn.mock.calls).toEqual([asked]);
      expect(first.secretRefUpdateFn).toHaveBeenCalledTimes(1);
      return (first.secretRefUpdateFn.mock.calls as unknown as [string, string, { value: string }][])[0][2].value;
    }

    it('the runner gets a token without the secret, and the next run the same one', async () => {
      const expiresAt = new Date(Date.now() + HOUR);
      const second = build({ instance: instance(), vaultValue: await storedByFirstRun(expiresAt) });
      expect(await second.svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).toEqual({ vendor, authType: 'API_KEY', creds: { ...creds, accessToken: 'token-1' }, expiresAt: expiresAt.toISOString() });
      expect(second.clientCredentialsMintFn).not.toHaveBeenCalled();
      expect(second.secretRefUpdateFn).not.toHaveBeenCalled();
    });

    it('a token that is about to end is renewed, and the secret stays in the vault', async () => {
      const stored = await storedByFirstRun(new Date(Date.now() + 19 * 60_000));
      const second = build({ instance: instance(), vaultValue: stored });
      expect(await second.svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).toMatchObject({ creds: { accessToken: 'fresh-token' } });
      const [, , { value }] = (second.secretRefUpdateFn.mock.calls as unknown as [string, string, { value: string }][])[0];
      expect(JSON.parse(value)).toMatchObject({ ...secret, accessToken: 'fresh-token' });
    });

    it.each(Object.keys(metadata))('another %s gets a token of its own', async (key) => {
      const stored = await storedByFirstRun(new Date(Date.now() + HOUR));
      const changed = { ...metadata, [key]: key === 'baseUrl' ? 'https://rest.eu.zuora.com' : 'id-2' };
      const second = build({ instance: instance(changed), vaultValue: stored });
      expect(await second.svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).toMatchObject({ creds: { accessToken: 'fresh-token' } });
      // Stored, or every run would ask for one.
      const [, , { value }] = (second.secretRefUpdateFn.mock.calls as unknown as [string, string, { value: string }][])[0];
      expect(JSON.parse(value)).toMatchObject({ accessToken: 'fresh-token' });
    });

    it('the run goes on when the token could not be stored', async () => {
      const { svc, secretRefUpdateFn } = build({ instance: instance(), vaultValue: JSON.stringify(secret) });
      secretRefUpdateFn.mockRejectedValue(new Error('vault down'));
      expect(await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).toMatchObject({ creds: { accessToken: 'fresh-token' } });
    });

    it('a connection with a pasted token says that it has to be made again', async () => {
      const { svc, clientCredentialsMintFn } = build({ instance: instance({}), vaultValue: JSON.stringify(old) });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toThrow(missing);
      expect(clientCredentialsMintFn).not.toHaveBeenCalled();
    });

    it('the user is told in the run what to do, without what the vendor answered (runner-238-01)', async () => {
      const bodyOf = (svc: ReturnType<typeof build>['svc']) =>
        svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID).then(
          () => null,
          (e: BadRequestException) => e.getResponse(),
        );
      const again = build({ instance: instance({}), vaultValue: JSON.stringify(old) });
      expect(await bodyOf(again.svc)).toMatchObject({ code: 'CONNECTION_NOT_USABLE', userMessage: expect.stringMatching(/^The \w+ connection "Mine" cannot be used\. Enter it again with the /) as string });

      const refused = build({ instance: instance(), vaultValue: JSON.stringify(secret) });
      refused.clientCredentialsMintFn.mockRejectedValue(new Error('vendor said: secret-1'));
      const body = (await bodyOf(refused.svc)) as { code: string; userMessage: string };
      expect(body.code).toBe('CONNECTION_NOT_USABLE');
      expect(body.userMessage).toMatch(/were not accepted/);
      expect(body.userMessage).not.toContain('secret-1');
    });

    it('a vendor that is not reached stays a 503, which is tried again', async () => {
      const { svc, clientCredentialsMintFn } = build({ instance: instance(), vaultValue: JSON.stringify(secret) });
      clientCredentialsMintFn.mockRejectedValue(new Error('Unable to reach it'));
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toMatchObject({ status: 503 });
    });
  });

  describe('the settings of Zuora and Greenhouse', () => {
    const instance = (vendor: string, metadata: Record<string, unknown>) =>
      ({
        connectorInstanceId: INSTANCE_ID,
        organizationId: ORG_ID,
        name: 'Mine',
        secretRefId: SECRET_REF_ID,
        enabled: true,
        metadata: { clientId: 'id-1', ...metadata },
        connector: connectorStub(vendor, ConnectorAuthTypeENUM.API_KEY),
      }) as unknown as ConnectorInstance;
    const vaultValue = JSON.stringify({ clientSecret: 'secret-1' });

    it.each(['http://rest.zuora.com', 'rest.zuora.com', 'ftp://rest.zuora.com'])('the secret does not go to Zuora at %s (runner-149-03)', async (baseUrl) => {
      const { svc, clientCredentialsMintFn } = build({ instance: instance('zuora', { baseUrl }), vaultValue });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toMatchObject({ response: { code: 'CONNECTION_NOT_USABLE', userMessage: expect.stringContaining('must begin with https://') as string } });
      expect(clientCredentialsMintFn).not.toHaveBeenCalled();
    });

    it.each([
      [4711, ['4711']],
      ['4711', ['4711']],
      ['', []],
      [null, []],
      [undefined, []],
    ])('the token of Greenhouse is for the user %j (runner-076-01)', async (userId, user) => {
      const { svc, clientCredentialsMintFn } = build({ instance: instance('greenhouse', { userId }), vaultValue });
      await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);
      expect(clientCredentialsMintFn.mock.calls).toEqual([['greenhouse', 'https://auth.greenhouse.io', 'id-1', 'secret-1', ...user]]);
    });

    it('a user of Greenhouse that is no ID is refused, not ignored', async () => {
      const { svc, clientCredentialsMintFn } = build({ instance: instance('greenhouse', { userId: { id: 4711 } }), vaultValue });
      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toMatchObject({ response: { code: 'CONNECTION_NOT_USABLE', userMessage: expect.stringContaining('User ID is not valid') as string } });
      expect(clientCredentialsMintFn).not.toHaveBeenCalled();
    });
  });

  // ─── D2: Copper — apiKey (Vault) + email (metadata) ─────────────────────────
  describe('resolveCredentialsEnvelope (Copper — vendor-arm API_KEY intercept)', () => {
    function buildCopperInstance(overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
      return {
        connectorInstanceId: INSTANCE_ID,
        organizationId: ORG_ID,
        connectorId: 'copper-connector-id',
        name: 'My Copper CRM',
        secretRefId: SECRET_REF_ID,
        enabled: true,
        lastUsedAt: null,
        metadata: {
          email: 'user@example.com',
        },
        connector: connectorStub('copper', ConnectorAuthTypeENUM.API_KEY),
        standardFields: EMPTY_STANDARD_FIELDS,
        ...overrides,
      } as ConnectorInstance;
    }

    it('returns an API_KEY envelope with apiKey from Vault and email from metadata', async () => {
      const instance = buildCopperInstance();
      const vaultValue = JSON.stringify({ apiKey: 'copper-api-key-xyz' });
      const { svc } = build({ instance, vaultValue });

      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(result.authType).toBe('API_KEY');
      const creds = result.creds as { apiKey: string; email: string };
      expect(creds.apiKey).toBe('copper-api-key-xyz');
      expect(creds.email).toBe('user@example.com');
    });

    it('does NOT fall through to the generic API_KEY arm — email is present in creds', async () => {
      // Before the fix the generic arm returned only { apiKey }, dropping email.
      const instance = buildCopperInstance();
      const vaultValue = JSON.stringify({ apiKey: 'copper-api-key-xyz' });
      const { svc } = build({ instance, vaultValue });

      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect((result.creds as Record<string, unknown>)['email']).toBe('user@example.com');
    });

    it('throws BadRequestException when apiKey is missing from Vault', async () => {
      const instance = buildCopperInstance();
      const vaultValue = JSON.stringify({});
      const { svc } = build({ instance, vaultValue });

      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when email is missing from metadata', async () => {
      const instance = buildCopperInstance({ metadata: {} });
      const vaultValue = JSON.stringify({ apiKey: 'copper-api-key-xyz' });
      const { svc } = build({ instance, vaultValue });

      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when email is empty string', async () => {
      const instance = buildCopperInstance({ metadata: { email: '' } });
      const vaultValue = JSON.stringify({ apiKey: 'copper-api-key-xyz' });
      const { svc } = build({ instance, vaultValue });

      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  // ─── D3: ConnectWise — clientId/publicKey/privateKey (Vault) + companyId/siteUrl (metadata) ──
  describe('resolveCredentialsEnvelope (ConnectWise — vendor-arm API_KEY intercept)', () => {
    function buildConnectwiseInstance(overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
      return {
        connectorInstanceId: INSTANCE_ID,
        organizationId: ORG_ID,
        connectorId: 'connectwise-connector-id',
        name: 'My ConnectWise Manage',
        secretRefId: SECRET_REF_ID,
        enabled: true,
        lastUsedAt: null,
        metadata: {
          companyId: 'mycompany',
          siteUrl: 'api-na.myconnectwise.net',
        },
        connector: connectorStub('connectwise', ConnectorAuthTypeENUM.API_KEY),
        standardFields: EMPTY_STANDARD_FIELDS,
        ...overrides,
      } as ConnectorInstance;
    }

    it('returns a full five-field envelope: clientId/publicKey/privateKey from Vault, companyId/siteUrl from metadata', async () => {
      const instance = buildConnectwiseInstance();
      const vaultValue = JSON.stringify({ clientId: 'cw-client-id', publicKey: 'cw-pub', privateKey: 'cw-priv' });
      const { svc } = build({ instance, vaultValue });

      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(result.authType).toBe('API_KEY');
      const creds = result.creds as { clientId: string; companyId: string; publicKey: string; privateKey: string; siteUrl: string };
      expect(creds.clientId).toBe('cw-client-id');
      expect(creds.companyId).toBe('mycompany');
      expect(creds.publicKey).toBe('cw-pub');
      expect(creds.privateKey).toBe('cw-priv');
      expect(creds.siteUrl).toBe('api-na.myconnectwise.net');
    });

    it('does NOT fall through to the generic API_KEY arm — all five fields present', async () => {
      // Before the fix the generic arm would throw "missing apiKey" because the vault
      // payload does NOT contain an apiKey field.
      const instance = buildConnectwiseInstance();
      const vaultValue = JSON.stringify({ clientId: 'cw-client-id', publicKey: 'cw-pub', privateKey: 'cw-priv' });
      const { svc } = build({ instance, vaultValue });

      const result = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect((result.creds as Record<string, unknown>)['companyId']).toBe('mycompany');
      expect((result.creds as Record<string, unknown>)['siteUrl']).toBe('api-na.myconnectwise.net');
    });

    it('throws BadRequestException when clientId is missing from Vault', async () => {
      const instance = buildConnectwiseInstance();
      const vaultValue = JSON.stringify({ publicKey: 'cw-pub', privateKey: 'cw-priv' });
      const { svc } = build({ instance, vaultValue });

      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when publicKey is missing from Vault', async () => {
      const instance = buildConnectwiseInstance();
      const vaultValue = JSON.stringify({ clientId: 'cw-client-id', privateKey: 'cw-priv' });
      const { svc } = build({ instance, vaultValue });

      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when privateKey is missing from Vault', async () => {
      const instance = buildConnectwiseInstance();
      const vaultValue = JSON.stringify({ clientId: 'cw-client-id', publicKey: 'cw-pub' });
      const { svc } = build({ instance, vaultValue });

      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when companyId is missing from metadata', async () => {
      const instance = buildConnectwiseInstance({ metadata: { siteUrl: 'api-na.myconnectwise.net' } });
      const vaultValue = JSON.stringify({ clientId: 'cw-client-id', publicKey: 'cw-pub', privateKey: 'cw-priv' });
      const { svc } = build({ instance, vaultValue });

      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when siteUrl is missing from metadata', async () => {
      const instance = buildConnectwiseInstance({ metadata: { companyId: 'mycompany' } });
      const vaultValue = JSON.stringify({ clientId: 'cw-client-id', publicKey: 'cw-pub', privateKey: 'cw-priv' });
      const { svc } = build({ instance, vaultValue });

      await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  // ─── Task 1.1 / W12: resolve switch handles EVERY SUPPORTED_AUTH_TYPES member ──
  // After collapsing the ~70-arm if-ladder to a switch, a newly-added authType
  // that's listed in SUPPORTED_AUTH_TYPES but NOT wired into the switch would
  // fall through to the `default` "not supported" throw — silently un-resolvable.
  // This test pins that gap shut: every supported authType must reach a real
  // dispatch arm (materialiser / early-return), never the default. We spy on the
  // whole materialise* surface so the assertion is purely about DISPATCH, not the
  // per-vendor vault shape (which is covered by the per-authType tests above).
  // ─── Zoho CRM / Books / Desk resolve arm ──────────────────────────────────
  // Dedicated per-vendor tests that close the gap the exhaustiveness test above
  // CANNOT close: `vendor='somevendor'` for API_KEY exercises the generic arm,
  // NOT the zoho intercept. These tests confirm the correct vendor-arm is hit,
  // the correct envelope shape is returned, secrets never leak, and missing
  // metadata/unknown DC throws BadRequestException.
  describe('resolveCredentialsEnvelope (Zoho CRM/Books/Desk)', () => {
    // Zoho vault payload: clientSecret + refreshToken are password-typed (Vault);
    // clientId + dataCenter are text-typed (metadata). We store all four in the
    // vault payload here because the service merges metadata + vault — it reads
    // them all from the merged map regardless of where they physically live.
    const ZOHO_VAULT = JSON.stringify({
      clientSecret: 'zoho-client-secret-vault',
      refreshToken: 'zoho-refresh-token-vault',
      clientId: 'zoho-client-id-1234',
      dataCenter: 'com',
    });

    function buildZohoCrmInstance(overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
      return {
        connectorInstanceId: INSTANCE_ID,
        organizationId: ORG_ID,
        connectorId: 'aa000000-0000-0000-0000-000000000001',
        name: 'My Zoho CRM',
        secretRefId: SECRET_REF_ID,
        enabled: true,
        lastUsedAt: null,
        metadata: { clientId: 'zoho-client-id-1234', dataCenter: 'com' },
        connector: connectorStub('zoho-crm', ConnectorAuthTypeENUM.API_KEY),
        standardFields: EMPTY_STANDARD_FIELDS,
        ...overrides,
      } as ConnectorInstance;
    }

    function buildZohoBooksInstance(overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
      return {
        connectorInstanceId: INSTANCE_ID,
        organizationId: ORG_ID,
        connectorId: 'aa000000-0000-0000-0000-000000000002',
        name: 'My Zoho Books',
        secretRefId: SECRET_REF_ID,
        enabled: true,
        lastUsedAt: null,
        metadata: { clientId: 'zoho-client-id-1234', dataCenter: 'com', organizationId: '60012345678' },
        connector: connectorStub('zoho-books', ConnectorAuthTypeENUM.API_KEY),
        standardFields: EMPTY_STANDARD_FIELDS,
        ...overrides,
      } as ConnectorInstance;
    }

    function buildZohoDeskInstance(overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
      return {
        connectorInstanceId: INSTANCE_ID,
        organizationId: ORG_ID,
        connectorId: 'aa000000-0000-0000-0000-000000000003',
        name: 'My Zoho Desk',
        secretRefId: SECRET_REF_ID,
        enabled: true,
        lastUsedAt: null,
        metadata: { clientId: 'zoho-client-id-1234', dataCenter: 'com', orgId: '700123456' },
        connector: connectorStub('zoho-desk', ConnectorAuthTypeENUM.API_KEY),
        standardFields: EMPTY_STANDARD_FIELDS,
        ...overrides,
      } as ConnectorInstance;
    }

    // (a) CRM: correct vendor arm hit, envelope shape, no secrets.
    it('zoho-crm: calls zohoToken.mintAndCache and returns { accessToken, no orgId/baseUrl }', async () => {
      const instance = buildZohoCrmInstance();
      const built = build({ instance, vaultValue: ZOHO_VAULT });
      const result = await built.svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(result.authType).toBe(ConnectorAuthTypeENUM.API_KEY);
      expect((result as { vendor?: string }).vendor).toBe('zoho-crm');
      const creds = result.creds as Record<string, unknown>;
      expect(typeof creds.accessToken).toBe('string');
      // CRM returns only accessToken (+ optional apiDomain) — no org/base fields.
      expect(creds.organizationId).toBeUndefined();
      expect(creds.orgId).toBeUndefined();
      // MUST NOT leak secrets.
      expect(JSON.stringify(creds)).not.toContain('client-secret');
      expect(JSON.stringify(creds)).not.toContain('refresh-token');
      expect(built.zohoMintFn).toHaveBeenCalledTimes(1);
    });

    it('zoho-crm: mintAndCache is called with correct args from merged metadata+vault', async () => {
      const instance = buildZohoCrmInstance();
      const built = build({ instance, vaultValue: ZOHO_VAULT });
      await built.svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(built.zohoMintFn).toHaveBeenCalledTimes(1);
      const [callInstanceId, callClientId, callClientSecret, callRefreshToken, callDc] = built.zohoMintFn.mock.calls[0] as string[];
      expect(callInstanceId).toBe(INSTANCE_ID);
      expect(callClientId).toBe('zoho-client-id-1234');
      expect(callClientSecret).toBe('zoho-client-secret-vault');
      expect(callRefreshToken).toBe('zoho-refresh-token-vault');
      expect(callDc).toBe('com');
    });

    // (a) Books: correct envelope shape.
    it('zoho-books: returns { accessToken, organizationId, baseUrl } — no authToken, no dataCenter', async () => {
      const instance = buildZohoBooksInstance();
      const built = build({ instance, vaultValue: ZOHO_VAULT });
      const result = await built.svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(result.authType).toBe(ConnectorAuthTypeENUM.API_KEY);
      expect((result as { vendor?: string }).vendor).toBe('zoho-books');
      const creds = result.creds as Record<string, unknown>;

      // Required fields.
      expect(typeof creds.accessToken).toBe('string');
      expect(creds.organizationId).toBe('60012345678');
      expect(typeof creds.baseUrl).toBe('string');
      expect(creds.baseUrl).toContain('zohoapis.com/books/v3');

      // MUST NOT contain authToken (old wrong field) or expose dataCenter.
      expect(creds.authToken).toBeUndefined();
      expect(creds.dataCenter).toBeUndefined();

      // MUST NOT leak secrets.
      expect(JSON.stringify(creds)).not.toContain('client-secret');
      expect(JSON.stringify(creds)).not.toContain('refresh-token');
    });

    it('zoho-books: baseUrl reflects the eu dataCenter', async () => {
      const instance = buildZohoBooksInstance({
        metadata: { clientId: 'zoho-client-id-1234', dataCenter: 'eu', organizationId: '60012345678' },
      });
      const vaultValue = JSON.stringify({
        clientSecret: 'zoho-client-secret-vault',
        refreshToken: 'zoho-refresh-token-vault',
        clientId: 'zoho-client-id-1234',
        dataCenter: 'eu',
      });
      const built = build({ instance, vaultValue });
      const result = await built.svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);
      const creds = result.creds as Record<string, unknown>;
      expect(creds.baseUrl).toBe('https://www.zohoapis.eu/books/v3');
    });

    // (b) Books missing organizationId → BadRequestException.
    it('zoho-books: throws BadRequestException when organizationId is absent from metadata', async () => {
      const instance = buildZohoBooksInstance({
        metadata: { clientId: 'zoho-client-id-1234', dataCenter: 'com' }, // no organizationId
      });
      const built = build({ instance, vaultValue: ZOHO_VAULT });
      await expect(built.svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it.each([
      ['com', 'desk.zoho.com'],
      ['com.au', 'desk.zoho.com.au'],
      ['ca', 'desk.zohocloud.ca'],
    ])('zoho-desk: the server of the data center %s is %s (runner-147-02)', async (dataCenter, host) => {
      const instance = buildZohoDeskInstance({ metadata: { clientId: 'zoho-client-id-1234', dataCenter, orgId: '700123456' } });
      const built = build({ instance, vaultValue: JSON.stringify({ ...(JSON.parse(ZOHO_VAULT) as object), dataCenter }) });
      const { creds } = await built.svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);
      expect((creds as { baseUrl?: string }).baseUrl).toBe(`https://${host}/api/v1`);
    });

    // (a) Desk: correct envelope shape.
    it('zoho-desk: returns { accessToken, orgId, baseUrl } — no authToken, no dataCenter', async () => {
      const instance = buildZohoDeskInstance();
      const built = build({ instance, vaultValue: ZOHO_VAULT });
      const result = await built.svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

      expect(result.authType).toBe(ConnectorAuthTypeENUM.API_KEY);
      expect((result as { vendor?: string }).vendor).toBe('zoho-desk');
      const creds = result.creds as Record<string, unknown>;

      expect(typeof creds.accessToken).toBe('string');
      expect(creds.orgId).toBe('700123456');
      expect(typeof creds.baseUrl).toBe('string');
      expect(creds.baseUrl).toContain('desk.zoho.com/api/v1');

      expect(creds.authToken).toBeUndefined();
      expect(creds.dataCenter).toBeUndefined();

      expect(JSON.stringify(creds)).not.toContain('client-secret');
      expect(JSON.stringify(creds)).not.toContain('refresh-token');
    });

    // (b) Desk missing orgId → BadRequestException.
    it('zoho-desk: throws BadRequestException when orgId is absent from metadata', async () => {
      const instance = buildZohoDeskInstance({
        metadata: { clientId: 'zoho-client-id-1234', dataCenter: 'com' }, // no orgId
      });
      const built = build({ instance, vaultValue: ZOHO_VAULT });
      await expect(built.svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    // (d) Unknown dataCenter → BadRequestException for books and desk.
    it('zoho-books: throws BadRequestException for unknown dataCenter', async () => {
      const instance = buildZohoBooksInstance({
        metadata: { clientId: 'zoho-client-id-1234', dataCenter: 'xx', organizationId: '60012345678' },
      });
      const vaultValue = JSON.stringify({
        clientSecret: 'zoho-client-secret-vault',
        refreshToken: 'zoho-refresh-token-vault',
        clientId: 'zoho-client-id-1234',
        dataCenter: 'xx',
      });
      const built = build({ instance, vaultValue });
      await expect(built.svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('zoho-desk: throws BadRequestException for unknown dataCenter', async () => {
      const instance = buildZohoDeskInstance({
        metadata: { clientId: 'zoho-client-id-1234', dataCenter: 'xx', orgId: '700123456' },
      });
      const vaultValue = JSON.stringify({
        clientSecret: 'zoho-client-secret-vault',
        refreshToken: 'zoho-refresh-token-vault',
        clientId: 'zoho-client-id-1234',
        dataCenter: 'xx',
      });
      const built = build({ instance, vaultValue });
      await expect(built.svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('resolve switch exhaustiveness over SUPPORTED_AUTH_TYPES', () => {
    // authType → vendor that carries it (most are vendor-agnostic; a few arms are
    // vendor-coupled and must be addressed with the matching vendor).
    const VENDOR_BY_AUTH: Record<string, string> = {
      [ConnectorAuthTypeENUM.NONE]: 'generic_http',
      [ConnectorAuthTypeENUM.BEARER]: 'generic_http',
      [ConnectorAuthTypeENUM.BASIC]: 'generic_http',
      [ConnectorAuthTypeENUM.OAUTH2_CLIENT_CREDENTIALS]: 'generic_http',
    };

    function spyAllMaterialisers(): void {
      for (const entry of ALL_MATERIALISER_ENTRIES) {
        jest.spyOn(entry as { materialise: (...a: unknown[]) => unknown }, 'materialise').mockReturnValue({ stub: true });
      }
    }

    // Registry entries are shared module singletons; restore between iterations so
    // the stub never leaks into another test.
    afterEach(() => jest.restoreAllMocks());

    it.each([...SUPPORTED_AUTH_TYPES])('authType %s reaches a real dispatch arm (not the default throw)', async (authType) => {
      const vendor = VENDOR_BY_AUTH[authType] ?? 'somevendor';
      const instance = buildS3Instance({
        // metadata is enough for the early-return arms (OLLAMA baseUrl, mcp serverUrl);
        // materialisers are stubbed so their own field reads never run.
        metadata: { baseUrl: 'https://x.public.example', serverUrl: 'https://x.public.example', region: 'us-east-1', bucket: 'b' },
        connector: connectorStub(vendor, authType),
        authType,
      });
      const { svc } = build({ instance, vaultValue: JSON.stringify({ token: 't', apiKey: 'k', accessToken: 'a' }) });
      spyAllMaterialisers();

      // The ONLY acceptable failure is NOT the "not supported" default arm. Any
      // other rejection (e.g. a vendor-coupled arm wanting a different vendor) is
      // still proof the authType was DISPATCHED, not defaulted.
      try {
        await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);
      } catch (err) {
        expect((err as Error).message).not.toMatch(/Credential resolution is not supported for connector authType/i);
      }
    });
  });
});

/**
 * Single-flight lease over credential materialisation (2026-08-10 plan,
 * §Security-review follow-ups, [MED, class-wide]).
 *
 * Gusto is the worst case and the fixture here: its refresh token is SINGLE-USE
 * with no reuse grace window, and its 2-hour access token puts a real flow on
 * the refresh path roughly every 100 minutes — so two runs starting together
 * used to read the SAME refresh token, both redeem it, and strand the
 * connection. Nothing below is Gusto-specific in the implementation; the lease
 * wraps the whole Vault-backed block in the resolver, so xero / quickbooks /
 * zoom / jira / square inherit it unchanged.
 */
describe('ConnectorInstanceInternalService — concurrent-resolve refresh lease', () => {
  const GUSTO_ENV = { GUSTO_CLIENT_ID: 'gusto-client', GUSTO_CLIENT_SECRET: 'gusto-secret', GUSTO_OAUTH_REDIRECT_URI: 'https://api.kineticflux.com/oauth/gusto/callback' };
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const [k, v] of Object.entries(GUSTO_ENV)) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
  });

  afterEach(() => {
    for (const k of Object.keys(GUSTO_ENV)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  function buildGustoInstance(overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
    return {
      connectorInstanceId: INSTANCE_ID,
      organizationId: ORG_ID,
      connectorId: '11111111-2222-3333-4444-555555555555',
      name: 'My Gusto',
      secretRefId: SECRET_REF_ID,
      enabled: true,
      lastUsedAt: null,
      metadata: { companyUuid: 'company-1', environment: 'demo' },
      connector: connectorStub('gusto', ConnectorAuthTypeENUM.GUSTO_OAUTH2),
      standardFields: EMPTY_STANDARD_FIELDS,
      ...overrides,
    } as ConnectorInstance;
  }

  /** An access token already past its expiry-safety margin → the refresh path. */
  function expiredGustoPayload(): string {
    return JSON.stringify({ accessToken: 'stale-access', refreshToken: 'single-use-rt-1', accessTokenExpiresAt: Date.now() - 60_000 });
  }

  /**
   * A lease built over an in-memory Redis, so both resolves contend for real.
   * Deliberately NOT the pass-through stub the rest of this file uses.
   */
  function realLease(): ConnectorRefreshLeaseService {
    const keys = new Map<string, { value: string; expiresAt: number }>();
    const live = (key: string) => {
      const entry = keys.get(key);
      if (entry && entry.expiresAt <= Date.now()) {
        keys.delete(key);
        return undefined;
      }
      return entry;
    };
    const redis = {
      get: (key: string): Promise<string | null> => Promise.resolve(live(key)?.value ?? null),
      // The script with two keys takes the lease, unless an edit waits, whose mark is the second key; the one with one key gives it back.
      eval: (_script: string, keyCount: number, key: string, ...args: (string | number)[]): Promise<number> => {
        if (keyCount === 2) {
          const [mark, token, ttlMs, markMs] = args.map(String);
          if (markMs) keys.set(mark, { value: '1', expiresAt: Date.now() + Number(markMs) });
          else if (live(mark)) return Promise.resolve(0);
          if (live(key)) return Promise.resolve(0);
          keys.set(key, { value: token, expiresAt: Date.now() + Number(ttlMs) });
          keys.delete(mark);
          return Promise.resolve(1);
        }
        if (live(key)?.value === args[0]) {
          keys.delete(key);
          return Promise.resolve(1);
        }
        return Promise.resolve(0);
      },
    };
    return new ConnectorRefreshLeaseService(redis as unknown as Redis);
  }

  it('two concurrent resolves of one instance redeem the single-use refresh token EXACTLY ONCE', async () => {
    const vaultStore = { value: expiredGustoPayload() };
    const { svc, gustoRefreshFn } = build({ instance: buildGustoInstance(), vaultStore, refreshLease: realLease() });

    const [a, b] = await Promise.all([svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID), svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)]);

    // ONE refresh: the loser waited, re-read the SecretRef the winner wrote, and
    // its expiry gate short-circuited before minting.
    expect(gustoRefreshFn).toHaveBeenCalledTimes(1);
    // Both callers still get usable credentials — the lease serialises, it never
    // fails one of them.
    expect((a as { creds: { accessToken: string } }).creds.accessToken).toBe('fresh-gusto-token');
    expect((b as { creds: { accessToken: string } }).creds.accessToken).toBe('fresh-gusto-token');
    // The rotated (not the spent) refresh token is what is persisted.
    expect((JSON.parse(vaultStore.value) as { refreshToken: string }).refreshToken).toBe('rotated-gusto-rt');
  });

  it('LOCK-FREE CONTROL: without the lease the same scenario double-spends the refresh token', async () => {
    // Proves the assertion above is not vacuous — and reproduces the reported
    // bug exactly: both resolves redeem `single-use-rt-1`.
    const vaultStore = { value: expiredGustoPayload() };
    const { svc, gustoRefreshFn } = build({ instance: buildGustoInstance(), vaultStore });

    await Promise.all([svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID), svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)]);

    expect(gustoRefreshFn).toHaveBeenCalledTimes(2);
    const spentTwice = (gustoRefreshFn.mock.calls as unknown as Array<[{ refreshToken: string }]>).map((call) => call[0].refreshToken);
    expect(spentTwice).toEqual(['single-use-rt-1', 'single-use-rt-1']);
  });

  it.each([
    ['credentials that svc does not renew', {}],
    ['a token that is still good', { instance: buildGustoInstance(), vaultValue: JSON.stringify({ accessToken: 'at', refreshToken: 'rt', accessTokenExpiresAt: Date.now() + 60 * 60_000 }) }],
  ])('%s: no run waits for another (svc-029-01, svc-030-05)', async (_name, opts) => {
    const { svc, runExclusiveFn } = build(opts);
    await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);
    expect(runExclusiveFn).not.toHaveBeenCalled();
  });

  it('Square renews a day ahead, with the lease as well', async () => {
    const saved = { id: process.env.SQUARE_CLIENT_ID, secret: process.env.SQUARE_CLIENT_SECRET };
    Object.assign(process.env, { SQUARE_CLIENT_ID: 'id', SQUARE_CLIENT_SECRET: 'secret' });
    try {
      const instance = buildGustoInstance({ metadata: { merchantId: 'M1' }, connector: connectorStub('square', ConnectorAuthTypeENUM.SQUARE_OAUTH2) });
      const { svc, runExclusiveFn, secretRefUpdateFn } = build({ instance, vaultValue: JSON.stringify({ accessToken: 'at', refreshToken: 'rt', accessTokenExpiresAt: Date.now() + 2 * 60 * 60_000 }) });
      await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);
      expect(runExclusiveFn).toHaveBeenCalledTimes(1);
      expect(secretRefUpdateFn).toHaveBeenCalledTimes(1);
    } finally {
      const restore = { SQUARE_CLIENT_ID: saved.id, SQUARE_CLIENT_SECRET: saved.secret };
      for (const [key, value] of Object.entries(restore)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it.each([
    ['google', ConnectorAuthTypeENUM.GOOGLE_OAUTH2, { clientId: 'c', grantedScopes: ['s'] }],
    ['m365', ConnectorAuthTypeENUM.MICROSOFT_OAUTH2, { clientId: 'c', tenantId: 't' }],
  ])('%s: a token that ends while a run may still hold it is renewed (svc-030-06, svc-031-02)', async (vendor, authType, metadata) => {
    const vault = { clientSecret: 'cs', accessToken: 'old', refreshToken: 'rt', accessTokenExpiresAt: Date.now() + 14 * 60_000 };
    const { svc } = build({ instance: buildGustoInstance({ metadata, connector: connectorStub(vendor, authType) }), vaultValue: JSON.stringify(vault) });
    const { creds } = (await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)) as { creds: { accessToken: string } };
    expect(creds.accessToken).toMatch(/^fresh-/);
  });

  it.each([
    ['google', ConnectorAuthTypeENUM.GOOGLE_OAUTH2, { clientId: 'c', grantedScopes: ['s'] }, { clientId: 'c2' }],
    ['m365', ConnectorAuthTypeENUM.MICROSOFT_OAUTH2, { clientId: 'c', tenantId: 't' }, { clientId: 'c2' }],
    ['m365', ConnectorAuthTypeENUM.MICROSOFT_OAUTH2, { clientId: 'c', tenantId: 't' }, { tenantId: 't2' }],
    ['dynamics365', ConnectorAuthTypeENUM.MICROSOFT_OAUTH2, { clientId: 'c', tenantId: 't', dataverseUrl: 'https://a.crm.dynamics.com' }, { dataverseUrl: 'https://b.crm.dynamics.com' }],
  ])('%s %#: a token is kept until what it was made for is changed (svc-1009-03)', async (vendor, authType, metadata, change) => {
    const vaultStore = { value: JSON.stringify({ clientSecret: 'cs', refreshToken: 'rt' }) };
    const { svc, googleRefreshFn, microsoftRefreshFn, instanceFindOne } = build({ vaultStore });
    const instanceIs = (now: object) => instanceFindOne.mockImplementation(() => Promise.resolve(buildGustoInstance({ metadata: { ...now }, connector: connectorStub(vendor, authType) })));
    const renewals = () => googleRefreshFn.mock.calls.length + microsoftRefreshFn.mock.calls.length;
    instanceIs(metadata);
    await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);
    await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);
    expect(renewals()).toBe(1);
    instanceIs({ ...metadata, ...change });
    await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);
    // The new one was stored.
    await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);
    expect(renewals()).toBe(2);
  });

  it('60 runs that wait for one renewal go on as soon as it is over (svc-1009-01)', async () => {
    const vaultStore = { value: expiredGustoPayload() };
    const { svc, gustoRefreshFn, secretRefResolveFn } = build({ instance: buildGustoInstance(), vaultStore, refreshLease: realLease() });
    // One after the other they would need 60 of these.
    secretRefResolveFn.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(vaultStore.value), 50)));
    gustoRefreshFn.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return { accessToken: 'fresh-gusto-token', refreshToken: 'rotated-gusto-rt', expiresInSec: 7200 };
    });
    const start = Date.now();
    const all = await Promise.all(Array.from({ length: 60 }, () => svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)));
    expect(all.every((e) => (e as { creds: { accessToken: string } }).creds.accessToken === 'fresh-gusto-token')).toBe(true);
    expect(gustoRefreshFn).toHaveBeenCalledTimes(1);
    expect(Date.now() - start).toBeLessThan(2_000);
  });

  describe('what can be stored again, and when all wait for it (svc-1009-08)', () => {
    const env = { ...process.env };
    afterEach(() => {
      process.env = { ...env };
    });

    it.each([
      ['docusign', ConnectorAuthTypeENUM.DOCUSIGN_OAUTH2, 'DOCUSIGN_OAUTH', { accountId: 'a', baseUrl: 'https://demo.docusign.net' }],
      ['ringcentral', ConnectorAuthTypeENUM.RINGCENTRAL_OAUTH2, 'RINGCENTRAL_OAUTH', { environment: 'production', accountId: 'a', extensionId: 'e' }],
      ['adroll', ConnectorAuthTypeENUM.ADROLL_OAUTH2, 'ADROLL', { advertisableEid: 'a' }],
      ['airtable', ConnectorAuthTypeENUM.AIRTABLE_OAUTH2, 'AIRTABLE_OAUTH', {}],
      ['linear', ConnectorAuthTypeENUM.LINEAR_OAUTH2, 'LINEAR_OAUTH', {}],
      ['outreach', ConnectorAuthTypeENUM.API_KEY, 'OUTREACH_OAUTH', {}],
    ])('%s: the refresh token that replaces the spent one reaches the vault, with the lease', async (vendor, authType, app, metadata) => {
      Object.assign(process.env, { [`${app}_CLIENT_ID`]: 'id', [`${app}_CLIENT_SECRET`]: 'secret' });
      const vaultStore = { value: JSON.stringify({ accessToken: 'at', refreshToken: 'rt', accessTokenExpiresAt: Date.now() - 1 }) };
      const { svc, runExclusiveFn } = build({ instance: buildGustoInstance({ metadata, connector: connectorStub(vendor, authType) }), vaultStore });
      await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);
      expect(JSON.parse(vaultStore.value)).toMatchObject({ accessToken: 'fresh-oauth-token', refreshToken: 'rotated-oauth-rt' });
      expect(runExclusiveFn).toHaveBeenCalledTimes(1);
    });

    it('a pasted Outreach token is used as it is (runner-104-03)', async () => {
      Object.assign(process.env, { OUTREACH_OAUTH_CLIENT_ID: 'id', OUTREACH_OAUTH_CLIENT_SECRET: 'secret' });
      const { svc, runExclusiveFn } = build({ instance: buildGustoInstance({ metadata: {}, connector: connectorStub('outreach', ConnectorAuthTypeENUM.API_KEY) }), vaultValue: JSON.stringify({ accessToken: 'pasted' }) });
      expect(await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).toEqual({ vendor: 'outreach', authType: ConnectorAuthTypeENUM.API_KEY, creds: { accessToken: 'pasted' } });
      expect(runExclusiveFn).not.toHaveBeenCalled();
    });

    it.each([
      ['20.5 minutes before the expiry the lease is taken, for the materialiser may renew a moment later', 20.5, 1],
      ['22 minutes before, it is not', 22, 0],
    ])('%s', async (_name, minutes, leases) => {
      const { svc, runExclusiveFn } = build({ instance: buildGustoInstance(), vaultValue: JSON.stringify({ accessToken: 'at', refreshToken: 'rt', accessTokenExpiresAt: Date.now() + minutes * 60_000 }) });
      await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);
      expect(runExclusiveFn).toHaveBeenCalledTimes(leases);
    });

    it.each([
      ['jira', ConnectorAuthTypeENUM.JIRA_OAUTH2, 'JIRA_OAUTH', { cloudId: 'c' }],
      ['square', ConnectorAuthTypeENUM.SQUARE_OAUTH2, 'SQUARE', { merchantId: 'M1' }],
    ])('%s: without the OAuth app of this deployment nothing is renewed, so no run waits for another (svc-1015-03)', async (vendor, authType, app, metadata) => {
      for (const [clientId, leases] of [
        ['id', 1],
        ['', 0],
      ] as const) {
        Object.assign(process.env, { [`${app}_CLIENT_ID`]: clientId, [`${app}_CLIENT_SECRET`]: 'secret' });
        const vaultValue = JSON.stringify({ accessToken: 'at', refreshToken: 'rt', accessTokenExpiresAt: Date.now() - 1 });
        const { svc, runExclusiveFn } = build({ instance: buildGustoInstance({ metadata, connector: connectorStub(vendor, authType) }), vaultValue });
        await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);
        expect(runExclusiveFn).toHaveBeenCalledTimes(leases);
      }
    });

    it.each([
      ['which it may have to renew two seconds later, does not take', 2_000, undefined],
      ['that is good for eight seconds more takes', 8_000, { creds: { accessToken: 'renewed' } }],
    ])('a run that waits for a token %s it (svc-1015-03)', async (_name, more, expected) => {
      const vaultStore = { value: expiredGustoPayload() };
      const { svc, runExclusiveFn } = build({ instance: buildGustoInstance(), vaultStore });
      let found: unknown = 'not asked';
      runExclusiveFn.mockImplementationOnce((async (_id: string, work: (...args: unknown[]) => Promise<unknown>, whileWaiting: () => Promise<unknown>) => {
        const before = vaultStore.value;
        vaultStore.value = JSON.stringify({ accessToken: 'renewed', refreshToken: 'rt-2', accessTokenExpiresAt: Date.now() + 20 * 60_000 + more });
        found = await whileWaiting();
        vaultStore.value = before;
        return work(() => Promise.resolve(true), true);
      }) as never);
      await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);
      if (expected) expect(found).toMatchObject(expected);
      else expect(found).toBeUndefined();
    });

    it('a good token in the vault is not used when a newer one is still in Redis', async () => {
      const good = (accessToken: string) => JSON.stringify({ accessToken, refreshToken: 'rt', accessTokenExpiresAt: Date.now() + 3_600_000 });
      const { svc, runExclusiveFn } = build({ instance: buildGustoInstance(), vaultValue: good('replaced') });
      const { rotatedSecrets } = svc as unknown as { rotatedSecrets: RotatedSecretStore };
      jest.spyOn(rotatedSecrets, 'newest').mockResolvedValue(good('newer'));
      jest.spyOn(rotatedSecrets, 'latest').mockResolvedValue({ value: good('newer'), stored: good('newer') });
      expect(await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).toMatchObject({ creds: { accessToken: 'newer' } });
      expect(runExclusiveFn).toHaveBeenCalledTimes(1);
    });
  });

  describe('RingCentral (svc-1009-01)', () => {
    const ENV = ['RINGCENTRAL_OAUTH_CLIENT_ID', 'RINGCENTRAL_OAUTH_CLIENT_SECRET'] as const;
    const saved = ENV.map((key) => process.env[key]);
    afterEach(() => {
      ENV.forEach((key, i) => {
        if (saved[i] === undefined) delete process.env[key];
        else process.env[key] = saved[i];
      });
    });

    it.each([
      ['ten minutes before the expiry', 10, 'id', 0],
      ['four minutes before the expiry', 4, 'id', 1],
      ['without the OAuth app of this deployment', -1, '', 0],
    ])('%s', async (_name, minutes, clientId, leases) => {
      Object.assign(process.env, { RINGCENTRAL_OAUTH_CLIENT_ID: clientId, RINGCENTRAL_OAUTH_CLIENT_SECRET: 'secret' });
      const instance = buildGustoInstance({ metadata: { environment: 'production', accountId: 'a', extensionId: 'e' }, connector: connectorStub('ringcentral', ConnectorAuthTypeENUM.RINGCENTRAL_OAUTH2) });
      const { svc, runExclusiveFn } = build({ instance, vaultValue: JSON.stringify({ accessToken: 'at', refreshToken: 'rt', accessTokenExpiresAt: Date.now() + minutes * 60_000 }) });
      expect(await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).toMatchObject({ expiresAt: expect.stringMatching(/Z$/) as string });
      expect(runExclusiveFn).toHaveBeenCalledTimes(leases);
    });
  });

  describe('a connection that is saved while a run waits for its token (svc-1009-02)', () => {
    const NEW_REF = 'cccccccc-cccc-cccc-cccc-cccccccccccc';

    /** A run that waits for another renewal, `change` during that, and the end of the renewal. */
    async function waitThrough(change: (built: ReturnType<typeof build>) => void, vaultStore = { value: expiredGustoPayload() }) {
      const refreshLease = realLease();
      const built = build({ instance: buildGustoInstance(), vaultStore, refreshLease });
      let end!: () => void;
      const other = refreshLease.runExclusive(SECRET_REF_ID, () => new Promise<void>((resolve) => (end = resolve)));
      const run = built.svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);
      await new Promise((resolve) => setTimeout(resolve, 120));
      change(built);
      end();
      await other;
      return { ...built, envelope: (await run) as { creds: { accessToken: string; companyUuid: string } } };
    }

    it('with a new secret: the run takes that one, not the old one that is gone', async () => {
      const { envelope, gustoRefreshFn } = await waitThrough(({ instanceFindOne, secretRefFindOne, secretRefResolveFn }) => {
        instanceFindOne.mockImplementation(() => Promise.resolve(buildGustoInstance({ secretRefId: NEW_REF })));
        secretRefFindOne.mockImplementation(({ where }: { where: { secretRefId: string } }) => Promise.resolve(where.secretRefId === NEW_REF ? { secretRefId: NEW_REF, organizationId: ORG_ID, isActive: true } : null));
        secretRefResolveFn.mockImplementation(() => Promise.resolve(JSON.stringify({ accessToken: 'new-sign-in', refreshToken: 'rt', accessTokenExpiresAt: Date.now() + 3_600_000 })));
      });
      expect(envelope.creds.accessToken).toBe('new-sign-in');
      expect(gustoRefreshFn).not.toHaveBeenCalled();
    });

    it('with another setting: the run has the new one', async () => {
      const { envelope } = await waitThrough(({ instanceFindOne }) => {
        instanceFindOne.mockImplementation(() => Promise.resolve(buildGustoInstance({ metadata: { companyUuid: 'company-2', environment: 'demo' } })));
      });
      expect(envelope.creds.companyUuid).toBe('company-2');
    });

    it('that was turned off: the run does not get it (svc-1015-03)', async () => {
      const run = waitThrough(({ instanceFindOne }) => {
        instanceFindOne.mockImplementation(() => Promise.resolve(buildGustoInstance({ enabled: false })));
      });
      await expect(run).rejects.toMatchObject({ message: expect.stringContaining('is disabled') as string });
    });

    it.each(['with the lease', 'without it'])('%s nothing of the connection as it was is used', async (how) => {
      const { svc, runExclusiveFn, instanceFindOne } = build({ vaultStore: { value: expiredGustoPayload() } });
      instanceFindOne.mockResolvedValueOnce(buildGustoInstance()).mockResolvedValue(buildGustoInstance({ metadata: { companyUuid: 'company-2', environment: 'demo' } }));
      if (how === 'without it') runExclusiveFn.mockImplementationOnce((async (_id: string, _work: unknown, whileWaiting: () => Promise<unknown>) => (await whileWaiting()) ?? 'still old') as never);
      expect(await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).toMatchObject({ creds: { companyUuid: 'company-2' } });
    });

    it('and the renewal ahead of time goes on with the new secret as well', async () => {
      const { svc, instanceFindOne, secretRefFindOne, gustoRefreshFn } = build({ vaultStore: { value: expiredGustoPayload() } });
      instanceFindOne.mockImplementation(() => Promise.resolve(buildGustoInstance({ secretRefId: NEW_REF })));
      secretRefFindOne.mockImplementation(({ where }: { where: { secretRefId: string } }) => Promise.resolve(where.secretRefId === NEW_REF ? { secretRefId: NEW_REF, organizationId: ORG_ID, isActive: true } : null));
      await svc.renewStoredToken(buildGustoInstance());
      expect(gustoRefreshFn).toHaveBeenCalledTimes(1);
    });

    it('and one that is gone is not found', async () => {
      await expect(waitThrough(({ instanceFindOne }) => void instanceFindOne.mockImplementation(() => Promise.resolve(null)))).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  it('while Redis is away, a refusal because another server has renewed the token is none of the connection (svc-1009-04)', async () => {
    const redis = { set: jest.fn().mockRejectedValue(new Error('ECONNREFUSED')), eval: jest.fn() } as unknown as Redis;
    const vaultStore = { value: expiredGustoPayload() };
    const { svc, gustoRefreshFn } = build({ instance: buildGustoInstance(), vaultStore, refreshLease: new ConnectorRefreshLeaseService(redis) });
    gustoRefreshFn.mockImplementation(() => {
      setTimeout(() => (vaultStore.value = JSON.stringify({ accessToken: 'of-the-other', refreshToken: 'rt-2', accessTokenExpiresAt: Date.now() + 3_600_000 })), 100);
      return Promise.reject(new BadRequestException('invalid_grant'));
    });
    const envelope = (await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)) as { creds: { accessToken: string } };
    expect(envelope.creds.accessToken).toBe('of-the-other');
    expect(gustoRefreshFn).toHaveBeenCalledTimes(1);
  });

  it('a refusal stays one when the secret is still the same', async () => {
    const { svc, gustoRefreshFn } = build({ instance: buildGustoInstance(), vaultStore: { value: expiredGustoPayload() }, refreshLease: realLease() });
    gustoRefreshFn.mockRejectedValue(new BadRequestException('invalid_grant'));
    await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toBeInstanceOf(BadRequestException);
    expect(gustoRefreshFn).toHaveBeenCalledTimes(1);
  });

  it('renewStoredToken renews as a run does, also for a connection that is switched off', async () => {
    const vaultStore = { value: expiredGustoPayload() };
    const instance = buildGustoInstance({ enabled: false });
    const { svc, gustoRefreshFn, runExclusiveFn } = build({ instance, vaultStore });
    await svc.renewStoredToken(instance);
    expect(runExclusiveFn).toHaveBeenCalledTimes(1);
    expect(gustoRefreshFn).toHaveBeenCalledTimes(1);
    expect((JSON.parse(vaultStore.value) as { refreshToken: string }).refreshToken).toBe('rotated-gusto-rt');
  });

  it('a renewed sign-in no longer shows as failed because of an earlier renewal; one that needed no renewal is left alone (svc-1030-02)', async () => {
    const vaultStore = { value: expiredGustoPayload() };
    const instance = buildGustoInstance();
    const { svc, unmarked, gustoRefreshFn } = build({ instance, vaultStore });
    gustoRefreshFn.mockRejectedValueOnce(new BadRequestException('invalid_grant'));
    await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).rejects.toThrow();
    expect(unmarked).toEqual([]);
    await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);
    await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);
    expect(gustoRefreshFn).toHaveBeenCalledTimes(2);
    expect(unmarked).toEqual([{ connectorInstanceId: INSTANCE_ID, organizationId: ORG_ID }]);
  });

  it('a mark that comes while a run renews the sign-in is no change of the connection (svc-1030-02)', async () => {
    const instance = buildGustoInstance();
    const { svc, instanceFindOne } = build({ instance, vaultStore: { value: expiredGustoPayload() } });
    instanceFindOne.mockResolvedValueOnce(instance).mockResolvedValue({ ...instance, metadata: { ...instance.metadata, signInRefusedAt: '2026-01-01T00:00:00.000Z' } });
    await expect(svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)).resolves.toBeDefined();
    expect(instanceFindOne.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it('renewStoredToken does not even read credentials that svc does not renew', async () => {
    const { svc, secretRefResolveFn } = build();
    await svc.renewStoredToken(buildS3Instance());
    expect(secretRefResolveFn).not.toHaveBeenCalled();
  });

  it('the resolver takes the lease keyed on the connector instance id', async () => {
    const { svc, runExclusiveFn } = build({ instance: buildGustoInstance(), vaultStore: { value: expiredGustoPayload() } });

    await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

    expect(runExclusiveFn).toHaveBeenCalledWith(SECRET_REF_ID, expect.any(Function), expect.any(Function));
  });

  it('a Redis outage degrades to today’s lock-free behaviour rather than failing the resolve', async () => {
    const redis = { set: jest.fn().mockRejectedValue(new Error('ECONNREFUSED')), eval: jest.fn() } as unknown as Redis;
    const { svc, gustoRefreshFn } = build({ instance: buildGustoInstance(), vaultStore: { value: expiredGustoPayload() }, refreshLease: new ConnectorRefreshLeaseService(redis) });

    const resolved = await svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID);

    expect((resolved as { creds: { accessToken: string } }).creds.accessToken).toBe('fresh-gusto-token');
    expect(gustoRefreshFn).toHaveBeenCalledTimes(1);
  });

  it('the leased region includes the SecretRef READ, so the loser cannot reuse a pre-rotation payload', async () => {
    // The load-bearing placement detail. If the lease were taken AFTER the Vault
    // read, the loser would hold the spent refresh token and mint with it.
    const vaultStore = { value: expiredGustoPayload() };
    const { svc, secretRefResolveFn, gustoRefreshFn } = build({ instance: buildGustoInstance(), vaultStore, refreshLease: realLease() });

    await Promise.all([svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID), svc.resolveCredentialsEnvelope(INSTANCE_ID, ORG_ID)]);

    // Each resolve reads once to see that the token needs renewing, and again with the
    // lease; the last read is after the write-back, so only one refresh was needed.
    expect(secretRefResolveFn).toHaveBeenCalledTimes(4);
    expect(gustoRefreshFn).toHaveBeenCalledTimes(1);
  });
});
