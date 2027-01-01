import type { ConnectorInstanceInternalService } from '../internal/connectorInstanceInternal.service.js';
import type { ConnectorRefreshLeaseService } from '../internal/credentials/refreshLease.service.js';
import type { RotatedSecretStore } from '../internal/credentials/rotatedSecret.store.js';
import type { RenewingMaterialiseContext } from '../internal/credentials/context.js';
import { BadRequestException, ConflictException, InternalServerErrorException, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { S3Client } from '@aws-sdk/client-s3';
import { QueryFailedError } from 'typeorm';
import type { Repository, DataSource, EntityManager } from 'typeorm';
import { jest as jestEsm } from '@jest/globals';
import { Connector, ConnectorInstance, ConnectorInstanceUsageDTO, CreateConnectorInstanceDTO, UpdateConnectorInstanceDTO, SecretMadeForENUM, SecretRef } from '@kineticflux/shared-dto';
import { ConnectorAuthTypeENUM, ConnectorCategoryENUM, ConnectorEnvironmentENUM, ConnectorStatusENUM, CredentialTestStatusENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstanceUsage } from '@kineticflux/shared-dto';
import type { StandardFields } from '@kineticflux/shared-dto/shared/models/standardField.entity';
import { SecretKindENUM } from '@kineticflux/shared-dto/enums/secretKind.enum';
import { SecretRefMigrationStateENUM } from '@kineticflux/shared-dto/enums/secretRefMigrationState.enum';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { VALUE_SET_BY_PERSON } from '../../secretRefs/secretRefNames.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { VaultOperationError, VaultUnavailableException } from '../../secretRefs/services/vault.client.js';
import { GoogleOauthService } from './googleOauth.service.js';
import { fakeTransactionWithNewSecrets } from '../../../test/helpers/newSecrets.js';

// Minimal value-object stub; the SUT never reads embedded standardFields.
const EMPTY_STANDARD_FIELDS = {} as unknown as StandardFields;

/**
 * Return the `argIndex`-th argument of the `callIndex`-th call to a `jest.Mock`,
 * typed as the caller-declared shape — avoids the `no-unsafe-member-access`
 * cascade from reading `mock.calls[0][0].field` (calls is `any[][]`).
 */
function callArg<T>(fn: jest.Mock, argIndex = 0, callIndex = 0): T {
  const call = fn.mock.calls[callIndex] as unknown[] | undefined;
  if (!call) throw new Error(`callArg: mock has no call at index ${callIndex}`);
  return call[argIndex] as T;
}

/** Shape of a class-validator-style error response thrown by the validate path. */
interface ValidationErrorResponse {
  message?: string;
  errors?: Array<{ property?: string; constraints?: Record<string, string> }>;
}
interface RejectionWithResponse {
  response?: ValidationErrorResponse;
}

/**
 * Capture a rejected promise and assert its `response` validation-error shape
 * (message regex and/or a specific field's constraint). Replaces deeply-nested
 * `expect.objectContaining`/`arrayContaining`/`stringMatching` literals (each
 * inner matcher returns `any`, cascading no-unsafe-assignment).
 */
async function expectRejectionResponse(promise: Promise<unknown>, opts: { messagePattern?: RegExp; property?: string; constraintKey?: string }): Promise<void> {
  const err = await promise.then(
    () => {
      throw new Error('expected rejection');
    },
    (e: unknown) => e as RejectionWithResponse,
  );
  const response = err.response;
  expect(response).toBeDefined();
  if (opts.messagePattern) {
    expect(response?.message).toMatch(opts.messagePattern);
  }
  if (opts.property) {
    const match = response?.errors?.find((e) => e.property === opts.property);
    expect(match).toBeDefined();
    if (opts.constraintKey) {
      expect(Object.keys(match?.constraints ?? {})).toContain(opts.constraintKey);
    }
  }
}

// A `Repository<T>` test double whose mocked methods are also addressable as
// `jest.Mock` handles for assertions (`expect(repo.save)…`), avoiding both the
// `unbound-method` trip (class-method shape) and the `no-unsafe-*` cascade from
// an `as any` repo object.
type MockRepo<T extends import('typeorm').ObjectLiteral> = Repository<T> & {
  find: jest.Mock;
  findOne: jest.Mock;
  findOneOrFail: jest.Mock;
  create: jest.Mock;
  save: jest.Mock;
  remove: jest.Mock;
};

// Mock assertPublicUrlAsync so that validate/create/update paths that call the
// DNS-resolving SSRF guard don't fail on fake hostnames used in unit tests.
// Default: resolves (public host). Tests that specifically test private-host
// blocking should override with mockRejectedValueOnce(new Error('host not allowed')).
// Sec G6/G7 — replaces legacy prod-only isBlockedSsrfHostname.
//
// As of Task 1.1, enforceUrlSsrfGuard uses assertPublicUrlAsync in EVERY env
// (the prod-only NODE_ENV gate + assertPublicUrlSync fallback were dropped so
// the URL guard matches the host guard and DNS-resolves in dev/test too). Tests
// that verify private-IP blocking only need assertPublicUrlAsync.mockRejected*.
// assertPublicUrlSync is kept mocked for the few legacy specs that still
// reference it, but the source no longer calls it.
const assertPublicUrlAsync = jest.fn().mockResolvedValue(undefined);
const assertPublicUrlSync = jest.fn();
// Spread the real module first: every module pulled into this graph (svc's own
// code plus runner's engine/ssrf.js, shared/hmacSigner.js, components/shared/net)
// links against this mock, so ANY named export it omits is a hard link error at
// suite load, not a test failure. Enumerating the exports by hand made the suite
// break every time runner picked up a new shared-dto/network import. Only the
// symbols a test actually steers are overridden below.
jestEsm.unstable_mockModule('@kineticflux/shared-dto/network', () => ({
  ...jestEsm.requireActual<typeof import('@kineticflux/shared-dto/network')>('@kineticflux/shared-dto/network'),
  assertPublicUrlAsync,
  assertPublicUrlSync,
  isBlockedIp: jest.fn().mockReturnValue(false),
  normalizeNumericHost: jest.fn((h: string) => h),
  signWebhookBody: jest.fn().mockReturnValue('sha256=mock'),
  verifyWebhookSignature: jest.fn().mockReturnValue(true),
  parseWebhookTimestamp: jest.fn().mockReturnValue(Date.now()),
}));
// The guard asks DNS for the reason of a refusal. No test here is about that.
jestEsm.unstable_mockModule('../../shared/network/classifyPublicUrl.js', () => ({ classifyPublicUrl: () => Promise.resolve('blocked') }));

// Mock node:dns/promises so enforceMongoConnectionStringSsrfGuard's SRV resolution
// path (mongodb+srv://) can be exercised in unit tests without real DNS queries.
// Default: resolveSrv resolves to an empty array (no SRV targets) so existing
// tests that don't care about SRV are unaffected.
// Tests that verify the SRV SSRF guard must override with mockResolvedValueOnce.
const mockResolveSrv = jest.fn().mockResolvedValue([]);
// `lookup` is exported for LINKING only: shared-dto's real assertPublicUrl.ts is
// pulled into the graph through a specifier the '@kineticflux/shared-dto/network'
// mock above does not cover, and its `import { lookup }` fails to link if the mock
// omits it. Nothing calls it — the SSRF surface under test goes through the mocked
// facade — so a bare jest.fn() is enough and a call would be a red flag.
const mockDnsLookup = jest.fn();
jestEsm.unstable_mockModule('node:dns/promises', () => ({
  resolveSrv: mockResolveSrv,
  lookup: mockDnsLookup,
  default: { resolveSrv: mockResolveSrv, lookup: mockDnsLookup },
}));

// CONNSAVE-SSRF D3: CredentialSsrfGuardService only enforces in a DEPLOYED env.
// This suite runs under NODE_ENV=test, where the real isDeployedEnv() is false —
// without this mock every SSRF assertion below would exercise the dev carve-out
// instead of the guard. Pinned to `true` (deployed); the carve-out itself is
// covered in credentialSsrfGuard.service.spec.ts. A plain function rather than a
// jest.fn() so a future global mock reset can't blank the return value.
jestEsm.unstable_mockModule('../../shared/config/isDeployedEnv.js', () => ({
  isDeployedEnv: () => true,
}));

const { ReconnectException } = await import('../internal/credentials/helpers.js');
const { ConnectorInstanceService, REVOCATION_ARMS } = await import('./connectorInstance.service.js');
// Seed catalog for the revocation coverage invariant at the bottom of this file.
// Dynamic like the rest: a static import would pull this module's graph in
// before the unstable_mockModule calls above register.
const { KNOWN_CONNECTORS } = await import('./connectorSeed.service.js');
const { CredentialSsrfGuardService, parseHostPort, parseMongoConnectionHosts } = await import('./credentialSsrfGuard.service.js');
// CONNREG-1-1: ConnectorRegistryService now imports CredentialSsrfGuardService (and
// through it isDeployedEnv). A STATIC import here would load that chain before the
// unstable_mockModule calls above register, binding the guard to the REAL isDeployedEnv
// — under NODE_ENV=test every SSRF enforcement test would then go vacuous. Import it
// dynamically, after the mocks, like the other SUT modules.
const { ConnectorRegistryService } = await import('./connectorRegistry.service.js');
const { CredentialValidationService } = await import('./credentialValidation.service.js');
const { snowflakeEntries } = await import('../internal/credentials/vendors/snowflake.credentials.js');
const { githubEntries } = await import('../internal/credentials/vendors/github.credentials.js');

const SFTP_CONNECTOR_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const S3_CONNECTOR_ID = '11111111-1111-1111-1111-111111111111';

const ORG_A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const ACTOR = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const CONNECTOR_ID = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
const INSTANCE_ID = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
const INSTANCE_ID_2 = '11111111-2222-3333-4444-555555555555';
const SECRET_REF_ID = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
const NEW_SECRET_REF_ID = '22222222-2222-2222-2222-222222222222';
const FLOW_ID = 'f1f1f1f1-f1f1-f1f1-f1f1-f1f1f1f1f1f1';
const FLOW_ID_2 = 'f2f2f2f2-f2f2-f2f2-f2f2-f2f2f2f2f2f2';

function buildConnector(overrides: Partial<Connector> = {}): Connector {
  return {
    connectorId: CONNECTOR_ID,
    vendor: 'adp',
    displayName: 'ADP',
    category: ConnectorCategoryENUM.HRIS,
    icon: 'adp-logo',
    authType: ConnectorAuthTypeENUM.MTLS_OAUTH2,
    allowedAuthTypes: [ConnectorAuthTypeENUM.MTLS_OAUTH2],
    docsUrl: 'https://developers.adp.com/',
    status: ConnectorStatusENUM.GA,
    deprecationNote: null,
    standardFields: EMPTY_STANDARD_FIELDS,
    ...overrides,
  };
}

function buildSftpConnector(overrides: Partial<Connector> = {}): Connector {
  return {
    connectorId: SFTP_CONNECTOR_ID,
    vendor: 'sftp',
    displayName: 'SFTP',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'server',
    authType: ConnectorAuthTypeENUM.SFTP,
    allowedAuthTypes: [ConnectorAuthTypeENUM.SFTP],
    docsUrl: null,
    status: ConnectorStatusENUM.GA,
    deprecationNote: null,
    standardFields: EMPTY_STANDARD_FIELDS,
    ...overrides,
  };
}

const REDIS_CONNECTOR_ID = 'redisred-1111-2222-3333-444444444444';
/** redis-streams carries BOTH number-typed fields: `port` (required) and `db` (optional). */
function buildRedisConnector(overrides: Partial<Connector> = {}): Connector {
  return {
    connectorId: REDIS_CONNECTOR_ID,
    vendor: 'redis-streams',
    displayName: 'Redis Streams',
    category: ConnectorCategoryENUM.DATA,
    icon: 'redis',
    authType: ConnectorAuthTypeENUM.REDIS_CONNECTION,
    allowedAuthTypes: [ConnectorAuthTypeENUM.REDIS_CONNECTION],
    docsUrl: null,
    status: ConnectorStatusENUM.GA,
    deprecationNote: null,
    standardFields: EMPTY_STANDARD_FIELDS,
    ...overrides,
  };
}

const OLLAMA_CONNECTOR_ID = '0114a11a-5555-6666-7777-888888888888';
/** Ollama is vaultless (single required `url` field, no secret) — the NONE-mode merge arm. */
function buildOllamaConnector(overrides: Partial<Connector> = {}): Connector {
  return {
    connectorId: OLLAMA_CONNECTOR_ID,
    vendor: 'ollama',
    displayName: 'Ollama',
    category: ConnectorCategoryENUM.LLM,
    icon: 'ollama',
    authType: ConnectorAuthTypeENUM.OLLAMA_CONNECTION,
    allowedAuthTypes: [ConnectorAuthTypeENUM.OLLAMA_CONNECTION],
    docsUrl: null,
    status: ConnectorStatusENUM.GA,
    deprecationNote: null,
    standardFields: EMPTY_STANDARD_FIELDS,
    ...overrides,
  };
}

function buildS3Connector(overrides: Partial<Connector> = {}): Connector {
  return {
    connectorId: S3_CONNECTOR_ID,
    vendor: 's3',
    displayName: 'Amazon S3 (and S3-compatible)',
    category: ConnectorCategoryENUM.STORAGE,
    icon: 's3-logo',
    authType: ConnectorAuthTypeENUM.S3_ACCESS_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.S3_ACCESS_KEY],
    docsUrl: null,
    status: ConnectorStatusENUM.GA,
    deprecationNote: null,
    standardFields: EMPTY_STANDARD_FIELDS,
    ...overrides,
  };
}

const SNOWFLAKE_CONNECTOR_ID = '5f0f1a6e-1111-4222-8333-444444444444';
/** Built from the seed row, so a change to its allowed auth types reaches these tests. */
function buildSnowflakeConnector(): Connector {
  const seed = KNOWN_CONNECTORS.find((c) => c.vendor === 'snowflake');
  if (!seed) throw new Error('snowflake is not in the seed catalog');
  return buildConnector({ ...seed, connectorId: SNOWFLAKE_CONNECTOR_ID });
}

const GITHUB_CONNECTOR_ID = '617b0000-1111-4222-8333-444444444444';
/** Built from the seed row, like buildSnowflakeConnector. */
function buildGithubConnector(): Connector {
  const seed = KNOWN_CONNECTORS.find((c) => c.vendor === 'github');
  if (!seed) throw new Error('github is not in the seed catalog');
  return buildConnector({ ...seed, connectorId: GITHUB_CONNECTOR_ID });
}

const POSTGRES_CONNECTOR_ID = 'pgpgpgpg-pppp-pppp-pppp-pppppppppppp';
function buildPostgresConnector(overrides: Partial<Connector> = {}): Connector {
  return {
    connectorId: POSTGRES_CONNECTOR_ID,
    vendor: 'postgres',
    displayName: 'PostgreSQL',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'postgres',
    authType: ConnectorAuthTypeENUM.POSTGRES_USERPASS,
    allowedAuthTypes: [ConnectorAuthTypeENUM.POSTGRES_USERPASS],
    docsUrl: null,
    status: ConnectorStatusENUM.GA,
    deprecationNote: null,
    standardFields: EMPTY_STANDARD_FIELDS,
    ...overrides,
  };
}

const GENERIC_HTTP_CONNECTOR_ID = '99999999-9999-9999-9999-999999999999';
function buildGenericHttpConnector(overrides: Partial<Connector> = {}): Connector {
  return {
    connectorId: GENERIC_HTTP_CONNECTOR_ID,
    vendor: 'generic_http',
    displayName: 'HTTP',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'globe',
    authType: ConnectorAuthTypeENUM.NONE,
    allowedAuthTypes: [ConnectorAuthTypeENUM.NONE, ConnectorAuthTypeENUM.BEARER, ConnectorAuthTypeENUM.BASIC, ConnectorAuthTypeENUM.API_KEY, ConnectorAuthTypeENUM.OAUTH2_CLIENT_CREDENTIALS],
    docsUrl: null,
    status: ConnectorStatusENUM.GA,
    deprecationNote: null,
    standardFields: EMPTY_STANDARD_FIELDS,
    ...overrides,
  };
}

function buildInstance(overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
  return {
    connectorInstanceId: INSTANCE_ID,
    organizationId: ORG_A,
    connectorId: CONNECTOR_ID,
    name: 'Production ADP',
    secretRefId: SECRET_REF_ID,
    authType: null,
    enabled: true,
    lastUsedAt: null,
    metadata: null,
    connector: buildConnector(),
    standardFields: EMPTY_STANDARD_FIELDS,
    ...overrides,
  } as ConnectorInstance;
}

function buildSecretRefRow(overrides: Partial<SecretRef> = {}): SecretRef {
  return {
    secretRefId: NEW_SECRET_REF_ID,
    organizationId: ORG_A,
    // Service-minted name by default: the common case is an instance whose ref
    // create() produced, which update()/delete() may then retire. Tests covering
    // a caller-supplied (user-owned) ref override this with a plain name.
    name: 'connector-instance:Production ADP',
    madeFor: (overrides.name ?? 'connector-instance:').startsWith('connector-instance:') ? SecretMadeForENUM.CONNECTION : null,
    kind: SecretKindENUM.GENERIC,
    vaultPath: `orgs/${ORG_A}/${NEW_SECRET_REF_ID}`,
    isActive: true,
    migrationState: SecretRefMigrationStateENUM.PHASE1,
    wrappedDek: null,
    kekVersion: null,
    ...overrides,
  } as unknown as SecretRef;
}

/** Raw-query result rows returned by the JSONB usage scan. */
interface UsageRawRow {
  connectorInstanceId: string;
  flowId: string;
  flowName: string;
  vertexName: string;
  isPublished?: boolean;
}

function build(instances: ConnectorInstance[] = [buildInstance()], connectors: Connector[] = [buildConnector()], usageRawRows: UsageRawRow[] = []) {
  const instanceRead = {
    find: jest.fn().mockImplementation(({ where }: { where: Record<string, unknown> }) => {
      // listUsage now pushes the id filter into SQL via In(...). Honor both the
      // org predicate and the optional connectorInstanceId In(...) FindOperator
      // so the mock matches the real query (a FindOperator exposes its array via
      // `.value`).
      const idOp = where.connectorInstanceId as { value?: string[] } | undefined;
      const idList = idOp && Array.isArray(idOp.value) ? idOp.value : null;
      return Promise.resolve(instances.filter((i) => i.organizationId === where.organizationId && (idList === null || idList.includes(i.connectorInstanceId))));
    }),
    findOne: jest.fn().mockImplementation(({ where }: { where: Record<string, unknown> }) => {
      const match = instances.find((i) => {
        let ok = true;
        if (where.organizationId) ok = ok && i.organizationId === where.organizationId;
        if (where.connectorInstanceId) ok = ok && i.connectorInstanceId === where.connectorInstanceId;
        if (where.name) ok = ok && i.name === where.name;
        return ok;
      });
      return Promise.resolve(match ?? null);
    }),
  } as unknown as MockRepo<ConnectorInstance>;

  const instanceWrite = {
    findOne: jest.fn().mockImplementation(({ where }: { where: Record<string, unknown> }) => {
      const match = instances.find((i) => {
        let ok = true;
        if (where.organizationId) ok = ok && i.organizationId === where.organizationId;
        if (where.connectorInstanceId) ok = ok && i.connectorInstanceId === where.connectorInstanceId;
        return ok;
      });
      // An object of its own for each read, as from the database.
      return Promise.resolve(match ? { ...match, connector: connectors.find((c) => c.connectorId === match.connectorId) ?? match.connector } : null);
    }),
    findOneOrFail: jest.fn(),
    existsBy: jest.fn().mockResolvedValue(false),
    create: jest.fn().mockImplementation((d: Partial<ConnectorInstance>) => ({ ...buildInstance(), ...d })),
    save: jest.fn().mockImplementation((e: ConnectorInstance) => Promise.resolve({ ...e, connectorInstanceId: e.connectorInstanceId ?? INSTANCE_ID })),
    remove: jest.fn().mockResolvedValue(undefined),
  } as unknown as MockRepo<ConnectorInstance>;

  const connectorRead = {
    findOne: jest.fn().mockImplementation(({ where }: { where: Record<string, unknown> }) => Promise.resolve(connectors.find((c) => c.connectorId === where.connectorId) ?? null)),
  } as unknown as MockRepo<Connector>;

  // Query mock for usageRead.manager.query. After the Phase 1.3 → §3.2 (b)
  // promotion, listUsage hits the connector_instance_usages junction via
  // this.usageRead.manager.query. Tests inject the raw rows as if returned by
  // the SQL; the mock honors the ids predicate now that listUsage filters in SQL.
  const queryMock = jest.fn().mockImplementation((_sql: string, params: unknown[]) => {
    const orgId = params[0] as string;
    const idsParam = params[1] as string[] | null;
    let rows = usageRawRows.filter((r) => {
      const inst = instances.find((i) => i.connectorInstanceId === r.connectorInstanceId);
      return inst?.organizationId === orgId;
    });
    if (idsParam !== null && idsParam !== undefined) {
      rows = rows.filter((r) => idsParam.includes(r.connectorInstanceId));
    }
    return Promise.resolve(rows);
  });

  const usageRead = {
    manager: { query: queryMock },
  } as unknown as Repository<ConnectorInstanceUsage>;

  const events = {
    sendMessage: jest.fn().mockResolvedValue(undefined),
    emit: jest.fn().mockReturnValue(true),
  } as unknown as KFEventEmitterV2 & { sendMessage: jest.Mock; emit: jest.Mock };

  const secretRefService = {
    // Its transactions are those of `dataSource` below; `create` stands in for the insert of a new secret.
    transactionWithNewSecrets: fakeTransactionWithNewSecrets(
      (work) => transactionMock(work) as Promise<unknown>,
      (...args) => secretRefService.create(...args) as Promise<{ secretRefId: string }>,
    ),
    create: jest.fn().mockResolvedValue(buildSecretRefRow()),
    softDelete: jest.fn().mockResolvedValue({ hardDeleted: false }),
    // Default stub returns an empty JSON object; tests that exercise credsJsonPatch
    // can override this with mockResolvedValue/mockResolvedValueOnce as needed.
    resolve: jest.fn().mockResolvedValue('{}'),
    // Default stub for the transactional rotation path — the service uses an
    // EntityManager-aware call to flip the old SecretRef inactive inside the
    // outer txn (see secretRef.service.ts).
    markInactive: jest.fn().mockResolvedValue(undefined),
    takeAgeOf: jest.fn().mockResolvedValue(undefined),
    // Org-scoped existence probe used to validate a caller-supplied secretRefId
    // (CONNECTORINS-1-6) and to decide whether a rename may carry the backing
    // ref's name (CONNECTORINS-1-9). Default row's name deliberately does NOT
    // follow the `connector-instance:<name>` convention, so renames are a no-op
    // unless a test opts in.
    findActiveInOrg: jest.fn().mockResolvedValue(buildSecretRefRow()),
    update: jest.fn().mockResolvedValue(buildSecretRefRow()),
  } as unknown as SecretRefService & { create: jest.Mock; softDelete: jest.Mock; resolve: jest.Mock; markInactive: jest.Mock; findActiveInOrg: jest.Mock; update: jest.Mock };

  // GoogleOauthService is injected so the Google JSON-paste arm can call
  // exchangeUserSuppliedRefresh. Most tests don't touch the Google path —
  // this stub returns a canned envelope so any test that *does* hit it
  // (the Google create-test below) gets a predictable expansion.
  const googleOauth = {
    isConfigured: jest.fn().mockReturnValue(false),
    // Mirrors `exchangeUserSuppliedRefresh`'s real return shape — the BYO
    // clientId + clientSecret are echoed back alongside the refresh artefacts,
    // because `expandGoogleOAuth2InputToEnvelope` reads them off the exchange
    // result to thread them into the persisted envelope. (clientId →
    // metadata, clientSecret → vault under splitViaSchema. accessToken +
    // accessTokenExpiresAt are not part of the contract — the runner refreshes
    // from refreshToken on every call.)
    exchangeUserSuppliedRefresh: jest.fn().mockResolvedValue({
      refreshToken: '1//abcRefresh',
      clientId: '12345-abc.apps.googleusercontent.com',
      clientSecret: 'GOCSPX-shh-its-a-secret',
      grantedScopes: ['openid', 'email', 'https://www.googleapis.com/auth/gmail.send'],
      accountEmail: 'user@example.com',
    }),
  } as unknown as GoogleOauthService & { isConfigured: jest.Mock; exchangeUserSuppliedRefresh: jest.Mock };

  // Real CredentialSsrfGuardService — it has no injected deps, so a real
  // instance (rather than a mock) is used directly. Shared with the registry
  // below: in DI both receive the same singleton, and `validateAndRun` now
  // dispatches the guard itself (CONNREG-1-1), so a spy on this instance sees
  // the registry's dispatch too.
  const ssrfGuard = new CredentialSsrfGuardService();

  // Real ConnectorRegistryService — the in-process registry is what we want
  // under test (adp / s3 / sftp schemas + adapters).
  const connectorRegistry = new ConnectorRegistryService(ssrfGuard, {} as never);

  // DataSource mock — the rotation path in ConnectorInstanceService.update
  // wraps markInactive(old) + secretRefService.create(new) + instance save in
  // dataSource.transaction so the partial unique index UQ_secret_refs_org_name
  // doesn't reject the new SecretRef INSERT on a second consecutive save.
  // The em passed into the callback proxies ConnectorInstance.save and
  // SecretRef.update through to the existing mock surfaces so test assertions
  // that inspect instanceWrite.save.mock.calls continue to work.
  // SecretAccessLog.save is a no-op (the rotation tests don't inspect audit).
  const transactionMock = jest.fn().mockImplementation((cb: (em: EntityManager) => Promise<unknown>) => {
    const em = {
      save: jest.fn().mockImplementation((entityClass: unknown, entity: unknown) => {
        // Two-arg em.save(Class, entity) form. ConnectorInstance entries
        // route to the existing instanceWrite.save mock so test assertions
        // that check the saved row keep working.
        // shared-dto ConnectorInstance class identity is what we match on.
        // SecretRef and SecretAccessLog inserts are resolved straight away
        // because secretRefService is fully mocked at the service boundary.
        if (entityClass === ConnectorInstance) {
          return instanceWrite.save(entity) as Promise<unknown>;
        }
        return Promise.resolve(entity);
      }),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      // delete() checks the usage and removes the row in one transaction.
      findOne: (_entityClass: unknown, options: unknown) => instanceWrite.findOne(options) as Promise<unknown>,
      query: queryMock,
      delete: (entityClass: unknown, where: unknown) => (entityClass === ConnectorInstance ? (instanceWrite.remove(where) as Promise<unknown>) : Promise.resolve({ affected: 0 })),
    } as unknown as EntityManager;
    return cb(em);
  });
  const dataSource = { transaction: transactionMock } as unknown as DataSource;

  // Real CredentialValidationService — wired with the same real connectorRegistry +
  // googleOauth so credential-shape validation (delegated to by create/update/test)
  // behaves identically to when this logic lived inline on ConnectorInstanceService
  // (svc-qual-003 T11). Save-time validation is shape/format-only, so no token-minting
  // services are needed here (live verification runs at Test-Connection).
  const credentialValidation = new CredentialValidationService(connectorRegistry, googleOauth);

  const refreshLease = { runEdit: (_secretRefId: string, work: () => unknown) => work() } as unknown as ConnectorRefreshLeaseService;
  const rotatedSecrets = { newest: (_secretRefId: string, stored: string) => Promise.resolve(stored) } as unknown as RotatedSecretStore;
  const renewStoredToken = jest.fn<Promise<void>, Parameters<ConnectorInstanceInternalService['renewStoredToken']>>().mockResolvedValue(undefined);
  const internal = { renewStoredToken } as unknown as ConnectorInstanceInternalService;
  const svc = new ConnectorInstanceService(instanceRead, instanceWrite, connectorRead, usageRead, events, secretRefService, connectorRegistry, ssrfGuard, credentialValidation, dataSource, rotatedSecrets, internal, refreshLease);
  return { renewStoredToken, rotatedSecrets, svc, instanceRead, instanceWrite, connectorRead, usageRead, events, secretRefService, googleOauth, connectorRegistry, dataSource, transactionMock, ssrfGuard, credentialValidation };
}

/** What VaultClient throws when Vault answers with something other than 404 or 5xx. */
const VAULT_REFUSALS: Array<[string, Error]> = [
  ['a 403 that stays after a new login', new InternalServerErrorException('Vault auth failed (403)')],
  ['another 4xx', new VaultOperationError('Vault failed (400)', 400)],
  ['a login that is refused', new InternalServerErrorException('Vault AppRole login failed (403)')],
  ['a login that Vault cannot serve', new VaultUnavailableException('Vault AppRole login failed (503)', 503)],
  // The value is there, but Vault does not know its key (svc-925-01).
  ['404 to a use of the key', new VaultOperationError('Vault transitDecrypt failed (404)', 404, 'other')],
];
const CREDENTIALS_503 = (code: string) => ({ status: 503, response: { code, message: expect.stringMatching(/nothing was saved.*try again/i) as string, retryAfterSeconds: expect.any(Number) as number } });

describe('ConnectorInstanceService', () => {
  // Reset assertPublicUrlAsync to "allow" (public host) before each test so
  // tests that use fake hostnames don't fail on DNS resolution. Tests that
  // specifically verify SSRF blocking override this with mockRejectedValueOnce.
  // mockReset() clears any queued mockRejectedValueOnce/mockResolvedValueOnce
  // entries left unconsumed by a prior failing test (e.g. the Postgres SSRF
  // test queues a rejection that is never consumed because the guard does not
  // fire — the reset prevents that stale rejection from cascading into the
  // next test that DOES call assertPublicUrlAsync).
  beforeEach(() => {
    assertPublicUrlAsync.mockReset();
    assertPublicUrlAsync.mockResolvedValue(undefined);
    // assertPublicUrlSync is used by enforceUrlSsrfGuard in non-production env.
    // Reset to no-throw (public host) by default; SSRF tests that expect blocking
    // must also set assertPublicUrlSync.mockImplementationOnce(() => { throw ... }).
    assertPublicUrlSync.mockReset();
  });

  // ─── Databricks host shape (shared-dto-004-01) ────────────────────────────
  it('databricks — the bare host the form asks for saves, and passes the egress guard as stored', async () => {
    const seed = KNOWN_CONNECTORS.find((c) => c.vendor === 'databricks');
    const { svc, instanceWrite, ssrfGuard } = build([], [buildConnector({ ...seed })]);
    const credsJson = { host: 'adb-1234567890123456.7.azuredatabricks.net', httpPath: '/sql/1.0/warehouses/abc123', token: `dapi${'a1b2c3d4'.repeat(4)}-2` };
    await svc.create(ORG_A, { connectorId: CONNECTOR_ID, name: 'Lakehouse', environment: ConnectorEnvironmentENUM.PRODUCTION, credsJson }, ACTOR);

    const { metadata } = callArg<ConnectorInstance>(instanceWrite.save);
    expect(metadata).toMatchObject({ host: credsJson.host });
    await ssrfGuard.enforceSchemaRegisteredUrlSsrfGuard('databricks', metadata as Record<string, unknown>);
    expect(assertPublicUrlAsync).toHaveBeenCalledWith(`https://${credsJson.host}`, expect.anything());
  });

  // ─── Auth mode picked in the credential form (shared-dto-005-02) ──────────
  describe('authMode, authType and the credentials agree (snowflake, github)', () => {
    const AT = ConnectorAuthTypeENUM;
    const COMMON = { account: 'myorg-myaccount', username: 'svc_user', database: 'DB', warehouse: 'WH', schema: 'PUBLIC' };
    const PASSWORD_CREDS = { ...COMMON, authMode: 'password', password: 'test-password' };
    const PRIVATE_KEY = `-----BEGIN PRIVATE KEY-----\n${'A'.repeat(120)}\n-----END PRIVATE KEY-----`;

    /** What the runner receives for the row just saved, by the real materialiser for its authType. */
    async function materialiseSaved(instanceWrite: MockRepo<ConnectorInstance>, secretRefService: { create: jest.Mock }, connectorRegistry: unknown): Promise<Record<string, unknown>> {
      const saved = callArg<ConnectorInstance>(instanceWrite.save);
      const vault = JSON.parse(callArg<{ value: string }>(secretRefService.create, 1).value) as Record<string, unknown>;
      const entry = [...snowflakeEntries, ...githubEntries].find((e) => e.authType === saved.authType);
      if (!entry) throw new Error(`no materialiser for ${saved.authType}`);
      const ctx = { connectorInstanceId: INSTANCE_ID, instance: saved, parsed: vault, deps: { connectorRegistry } };
      const envelope = await entry.materialise(ctx as unknown as RenewingMaterialiseContext);
      return (envelope as unknown as { creds: Record<string, unknown> }).creds;
    }

    it('create: password mode works at run time although the form sends the catalog default authType', async () => {
      const { svc, instanceWrite, secretRefService, connectorRegistry } = build([], [buildSnowflakeConnector()]);
      await svc.create(ORG_A, { connectorId: SNOWFLAKE_CONNECTOR_ID, name: 'Warehouse', environment: ConnectorEnvironmentENUM.PRODUCTION, authType: AT.SNOWFLAKE_KEYPAIR, credsJson: PASSWORD_CREDS }, ACTOR);

      expect(callArg<ConnectorInstance>(instanceWrite.save).authType).toBe(AT.SNOWFLAKE_PASSWORD);
      expect(await materialiseSaved(instanceWrite, secretRefService, connectorRegistry)).toMatchObject({ username: 'svc_user', password: 'test-password' });
    });

    it('create: key-pair mode stays key-pair', async () => {
      const { svc, instanceWrite, secretRefService, connectorRegistry } = build([], [buildSnowflakeConnector()]);
      await svc.create(ORG_A, { connectorId: SNOWFLAKE_CONNECTOR_ID, name: 'Warehouse', environment: ConnectorEnvironmentENUM.PRODUCTION, authType: AT.SNOWFLAKE_KEYPAIR, credsJson: { ...COMMON, authMode: 'keypair', privateKey: PRIVATE_KEY } }, ACTOR);

      expect(callArg<ConnectorInstance>(instanceWrite.save).authType).toBe(AT.SNOWFLAKE_KEYPAIR);
      expect(await materialiseSaved(instanceWrite, secretRefService, connectorRegistry)).toMatchObject({ privateKey: PRIVATE_KEY });
    });

    const keypairInstance = () => buildInstance({ connectorId: SNOWFLAKE_CONNECTOR_ID, name: 'Warehouse', authType: AT.SNOWFLAKE_KEYPAIR, metadata: { ...COMMON, authMode: 'keypair' } });

    it.each([
      ['credsJsonPatch', { credsJsonPatch: { authMode: 'password', password: 'test-password' } }],
      ['credsJson', { credsJson: PASSWORD_CREDS }],
      ['credsJson with the matching authType', { credsJson: PASSWORD_CREDS, authType: AT.SNOWFLAKE_PASSWORD }],
      ['an explicit authType without an authMode', { credsJson: { password: 'test-password' }, authType: AT.SNOWFLAKE_PASSWORD }],
    ])('update: switching to password mode by %s switches the authType', async (_label, dto) => {
      const { svc, instanceWrite, secretRefService, connectorRegistry } = build([keypairInstance()], [buildSnowflakeConnector()]);
      secretRefService.resolve.mockResolvedValue(JSON.stringify({ privateKey: PRIVATE_KEY }));
      await svc.update(ORG_A, INSTANCE_ID, dto, ACTOR);

      expect(callArg<ConnectorInstance>(instanceWrite.save).authType).toBe(AT.SNOWFLAKE_PASSWORD);
      expect(callArg<ConnectorInstance>(instanceWrite.save).metadata).toMatchObject({ authMode: 'password' });
      expect(await materialiseSaved(instanceWrite, secretRefService, connectorRegistry)).toMatchObject({ password: 'test-password' });
    });

    it.each([
      ['authType against authMode', { authType: AT.SNOWFLAKE_KEYPAIR, credsJson: PASSWORD_CREDS }],
      ['authType against the credentials', { authType: AT.SNOWFLAKE_PASSWORD, credsJson: { privateKey: PRIVATE_KEY } }],
      ['authType without the credentials it needs', { authType: AT.SNOWFLAKE_PASSWORD, credsJson: { warehouse: 'WH2' } }],
      ['authMode against the credentials', { credsJson: { authMode: 'keypair', password: 'test-password' } }],
      ['the stored mode against the credentials (credsJson)', { credsJson: { password: 'test-password' } }],
      ['the stored mode against the credentials (credsJsonPatch)', { credsJsonPatch: { password: 'test-password' } }],
      ['an unknown authMode', { credsJson: { ...PASSWORD_CREDS, authMode: 'oauth' } }],
    ])('update: refuses %s and saves nothing', async (_label, dto) => {
      const { svc, instanceWrite, secretRefService } = build([keypairInstance()], [buildSnowflakeConnector()]);
      secretRefService.resolve.mockResolvedValue(JSON.stringify({ privateKey: PRIVATE_KEY }));

      await expect(svc.update(ORG_A, INSTANCE_ID, dto, ACTOR)).rejects.toBeInstanceOf(BadRequestException);
      expect(instanceWrite.save).not.toHaveBeenCalled();
      expect(secretRefService.create).not.toHaveBeenCalled();
    });

    it.each([
      ['a non-default authType against authMode', { authType: AT.SNOWFLAKE_PASSWORD, credsJson: { ...COMMON, authMode: 'keypair', privateKey: PRIVATE_KEY } }],
      ['authMode against the credentials', { authType: AT.SNOWFLAKE_PASSWORD, credsJson: { ...PASSWORD_CREDS, privateKey: PRIVATE_KEY } }],
    ])('create: refuses %s', async (_label, body) => {
      const { svc, instanceWrite } = build([], [buildSnowflakeConnector()]);
      await expect(svc.create(ORG_A, { connectorId: SNOWFLAKE_CONNECTOR_ID, name: 'Warehouse', environment: ConnectorEnvironmentENUM.PRODUCTION, ...body }, ACTOR)).rejects.toBeInstanceOf(BadRequestException);
      expect(instanceWrite.save).not.toHaveBeenCalled();
    });

    it.each(['credsJson', 'credsJsonPatch'] as const)('%s: builds on a renewed secret that has not reached the vault yet (svc-1009-06)', async (field) => {
      const { svc, secretRefService, rotatedSecrets } = build([keypairInstance()], [buildSnowflakeConnector()]);
      secretRefService.resolve.mockResolvedValue(JSON.stringify({ privateKey: PRIVATE_KEY, renewed: 'old' }));
      jest.spyOn(rotatedSecrets, 'newest').mockResolvedValue(JSON.stringify({ privateKey: PRIVATE_KEY, renewed: 'new' }));
      await svc.update(ORG_A, INSTANCE_ID, { [field]: { privateKey: PRIVATE_KEY } }, ACTOR);
      expect(JSON.stringify(secretRefService.create.mock.calls)).toContain('new');
      expect(JSON.stringify(secretRefService.create.mock.calls)).not.toContain('old');
    });

    describe('a save without credentials repairs a wrong stored authType', () => {
      const wrongRow = (metadata: Record<string, unknown> = { ...COMMON, authMode: 'password' }) => buildInstance({ connectorId: SNOWFLAKE_CONNECTOR_ID, name: 'Warehouse', authType: AT.SNOWFLAKE_KEYPAIR, metadata });

      it.each([
        ['name', { name: 'Renamed' }],
        ['warehouse', { credsJsonPatch: { warehouse: 'WH2' } }],
        ['a patch that changes nothing', { credsJsonPatch: { warehouse: 'WH' } }],
        ['name, with the stored authType sent back', { name: 'Renamed', authType: AT.SNOWFLAKE_KEYPAIR }],
        ['name, with the right authType', { name: 'Renamed', authType: AT.SNOWFLAKE_PASSWORD }],
      ])('%s', async (_label, dto) => {
        const { svc, instanceWrite, secretRefService } = build([wrongRow()], [buildSnowflakeConnector()]);
        secretRefService.resolve.mockResolvedValue(JSON.stringify({ password: 'test-password' }));
        await svc.update(ORG_A, INSTANCE_ID, dto, ACTOR);

        expect(callArg<ConnectorInstance>(instanceWrite.save).authType).toBe(AT.SNOWFLAKE_PASSWORD);
        expect(secretRefService.create).not.toHaveBeenCalled();
      });

      it('also when authMode is not stored and only one kind of credential is', async () => {
        const { svc, instanceWrite, secretRefService } = build([wrongRow(COMMON)], [buildSnowflakeConnector()]);
        secretRefService.resolve.mockResolvedValue(JSON.stringify({ password: 'test-password' }));
        await svc.update(ORG_A, INSTANCE_ID, { name: 'Renamed' }, ACTOR);
        expect(callArg<ConnectorInstance>(instanceWrite.save).authType).toBe(AT.SNOWFLAKE_PASSWORD);
      });

      it.each([
        ['authMode names credentials that are not stored', { ...COMMON, authMode: 'password' }, { privateKey: PRIVATE_KEY }],
        ['authMode is not stored and both kinds of credential are', COMMON, { privateKey: PRIVATE_KEY, password: 'test-password' }],
      ])('leaves the authType alone when %s', async (_label, metadata, vault) => {
        const { svc, instanceWrite, secretRefService } = build([wrongRow(metadata)], [buildSnowflakeConnector()]);
        secretRefService.resolve.mockResolvedValue(JSON.stringify(vault));
        await svc.update(ORG_A, INSTANCE_ID, { name: 'Renamed' }, ACTOR);
        expect(callArg<ConnectorInstance>(instanceWrite.save).authType).toBe(AT.SNOWFLAKE_KEYPAIR);
      });

      // Such a row works today, with the credential its authType names.
      it.each([
        [AT.SNOWFLAKE_PASSWORD, 'keypair', { name: 'Renamed' }],
        [AT.SNOWFLAKE_PASSWORD, 'keypair', { credsJsonPatch: { warehouse: 'WH2' } }],
        [AT.SNOWFLAKE_PASSWORD, 'keypair', { credsJson: { warehouse: 'WH2' } }],
        [AT.SNOWFLAKE_PASSWORD, 'keypair', { credsJsonPatch: { password: 'new-password' } }],
        [AT.SNOWFLAKE_KEYPAIR, 'password', { name: 'Renamed' }],
      ])('keeps %s with authMode %s when both credentials are complete: %j', async (authType, authMode, dto) => {
        const row = buildInstance({ connectorId: SNOWFLAKE_CONNECTOR_ID, name: 'Warehouse', authType, metadata: { ...COMMON, authMode } });
        const { svc, instanceWrite, secretRefService } = build([row], [buildSnowflakeConnector()]);
        secretRefService.resolve.mockResolvedValue(JSON.stringify({ privateKey: PRIVATE_KEY, password: 'test-password' }));
        await svc.update(ORG_A, INSTANCE_ID, dto, ACTOR);
        expect(callArg<ConnectorInstance>(instanceWrite.save).authType).toBe(authType);
      });

      it('still saves when Vault cannot be read', async () => {
        const { svc, instanceWrite, secretRefService } = build([wrongRow()], [buildSnowflakeConnector()]);
        secretRefService.resolve.mockRejectedValue(new Error('vault is sealed'));
        await svc.update(ORG_A, INSTANCE_ID, { name: 'Renamed' }, ACTOR);
        expect(callArg<ConnectorInstance>(instanceWrite.save)).toMatchObject({ name: 'Renamed', authType: AT.SNOWFLAKE_KEYPAIR });
      });

      it('reads no secret for a row whose authMode and authType agree', async () => {
        const { svc, secretRefService } = build([keypairInstance()], [buildSnowflakeConnector()]);
        await svc.update(ORG_A, INSTANCE_ID, { name: 'Renamed' }, ACTOR);
        expect(secretRefService.resolve).not.toHaveBeenCalled();
      });
    });

    describe('github', () => {
      const GITHUB_KEY = `-----BEGIN RSA PRIVATE KEY-----\n${'A'.repeat(120)}\n-----END RSA PRIVATE KEY-----`;
      const APP_IDS = { appId: '123456', installationId: '7890123' };

      it('create: GitHub App credentials work at run time although the form sends the catalog default authType', async () => {
        const { svc, instanceWrite, secretRefService, connectorRegistry } = build([], [buildGithubConnector()]);
        await svc.create(ORG_A, { connectorId: GITHUB_CONNECTOR_ID, name: 'GitHub', environment: ConnectorEnvironmentENUM.PRODUCTION, authType: AT.GITHUB_PAT, credsJson: { authMode: 'app', ...APP_IDS, privateKey: GITHUB_KEY } }, ACTOR);

        expect(callArg<ConnectorInstance>(instanceWrite.save).authType).toBe(AT.GITHUB_APP);
        expect(await materialiseSaved(instanceWrite, secretRefService, connectorRegistry)).toEqual({ ...APP_IDS, privateKey: GITHUB_KEY });
      });

      it('create: a personal access token stays GITHUB_PAT', async () => {
        const { svc, instanceWrite, secretRefService, connectorRegistry } = build([], [buildGithubConnector()]);
        await svc.create(ORG_A, { connectorId: GITHUB_CONNECTOR_ID, name: 'GitHub', environment: ConnectorEnvironmentENUM.PRODUCTION, authType: AT.GITHUB_PAT, credsJson: { authMode: 'pat', token: 'test-token-0123456789' } }, ACTOR);

        expect(callArg<ConnectorInstance>(instanceWrite.save).authType).toBe(AT.GITHUB_PAT);
        expect(await materialiseSaved(instanceWrite, secretRefService, connectorRegistry)).toEqual({ token: 'test-token-0123456789' });
      });

      describe('App credentials stored as GITHUB_PAT, while they cannot be read', () => {
        const broken = () => buildInstance({ connectorId: GITHUB_CONNECTOR_ID, name: 'GitHub', authType: AT.GITHUB_PAT, metadata: { authMode: 'app', ...APP_IDS } });

        it.each([
          ['an App field changes', new VaultUnavailableException('vault is down', 0), { credsJsonPatch: { installationId: '42' } }],
          ['the right authType is sent', new VaultUnavailableException('vault is down', 0), { name: 'Renamed', authType: AT.GITHUB_APP }],
          ['Vault answers with an error', new VaultOperationError('denied', 403), { credsJsonPatch: { installationId: '42' } }],
        ])('answers 503 with a retry hint when %s', async (_label, cause, dto) => {
          const { svc, instanceWrite, secretRefService } = build([broken()], [buildGithubConnector()]);
          secretRefService.resolve.mockRejectedValue(cause);
          const err = await svc.update(ORG_A, INSTANCE_ID, dto, ACTOR).catch((e: unknown) => e);

          expect(err).toBeInstanceOf(ServiceUnavailableException);
          expect((err as ServiceUnavailableException).getResponse()).toMatchObject({ code: 'CREDENTIALS_UNREADABLE', message: expect.stringMatching(/try again/i) as string, retryAfterSeconds: expect.any(Number) as number });
          expect(instanceWrite.save).not.toHaveBeenCalled();
        });

        it('passes on a locked vault, which a retry does not solve', async () => {
          const { svc, secretRefService } = build([broken()], [buildGithubConnector()]);
          secretRefService.resolve.mockRejectedValue(new ConflictException('vault locked'));
          await expect(svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { installationId: '42' } }, ACTOR)).rejects.toBeInstanceOf(ConflictException);
        });

        it('keeps the 400 when the credentials are gone', async () => {
          const { svc, secretRefService } = build([broken()], [buildGithubConnector()]);
          secretRefService.resolve.mockRejectedValue(new VaultOperationError('missing', 404));
          await expect(svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { installationId: '42' } }, ACTOR)).rejects.toBeInstanceOf(BadRequestException);
        });
      });

      it('update: a rename repairs App credentials stored as GITHUB_PAT', async () => {
        const broken = buildInstance({ connectorId: GITHUB_CONNECTOR_ID, name: 'GitHub', authType: AT.GITHUB_PAT, metadata: { authMode: 'app', ...APP_IDS } });
        const { svc, instanceWrite, secretRefService } = build([broken], [buildGithubConnector()]);
        secretRefService.resolve.mockResolvedValue(JSON.stringify({ privateKey: GITHUB_KEY }));
        await svc.update(ORG_A, INSTANCE_ID, { name: 'Renamed' }, ACTOR);
        expect(callArg<ConnectorInstance>(instanceWrite.save).authType).toBe(AT.GITHUB_APP);
      });
    });

    it('update: rotating only the password repairs a row saved with the wrong authType', async () => {
      const broken = buildInstance({ connectorId: SNOWFLAKE_CONNECTOR_ID, name: 'Warehouse', authType: AT.SNOWFLAKE_KEYPAIR, metadata: { ...COMMON, authMode: 'password' } });
      const { svc, instanceWrite, secretRefService } = build([broken], [buildSnowflakeConnector()]);
      secretRefService.resolve.mockResolvedValue(JSON.stringify({ password: 'old-password' }));
      await svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { password: 'new-password' } }, ACTOR);

      expect(callArg<ConnectorInstance>(instanceWrite.save).authType).toBe(AT.SNOWFLAKE_PASSWORD);
    });
  });

  // ─── listForOrg ───────────────────────────────────────────────────────────
  describe('listForOrg', () => {
    it('returns instances scoped to the given org', async () => {
      const orgBInstance = buildInstance({ connectorInstanceId: '11111111-1111-1111-1111-111111111111', organizationId: ORG_B, name: 'Other Org' });
      const { svc } = build([buildInstance(), orgBInstance]);
      const result = await svc.listForOrg(ORG_A);
      expect(result).toHaveLength(1);
      expect(result[0].organizationId).toBe(ORG_A);
    });

    it('uses the read replica', async () => {
      const { svc, instanceRead } = build();
      await svc.listForOrg(ORG_A);
      expect(instanceRead.find).toHaveBeenCalledWith(expect.objectContaining({ where: { organizationId: ORG_A } }));
    });
  });

  describe('findJustWritten (svc-026-03)', () => {
    it('reads the row with its connector from the primary', async () => {
      const { svc, instanceRead, instanceWrite } = build();
      instanceRead.findOne.mockResolvedValue(null); // the replica is behind

      await expect(svc.findJustWritten(ORG_A, INSTANCE_ID)).resolves.toMatchObject({ connectorInstanceId: INSTANCE_ID });

      expect(instanceWrite.findOne).toHaveBeenCalledWith({ where: { connectorInstanceId: INSTANCE_ID, organizationId: ORG_A }, relations: { connector: true } });
    });
  });

  // ─── findById ─────────────────────────────────────────────────────────────
  describe('findById', () => {
    it('returns the instance when it belongs to the org', async () => {
      const { svc } = build();
      const result = await svc.findById(ORG_A, INSTANCE_ID);
      expect(result.connectorInstanceId).toBe(INSTANCE_ID);
    });

    it('throws NotFoundException for unknown id', async () => {
      const { svc } = build([]);
      await expect(svc.findById(ORG_A, INSTANCE_ID)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('throws NotFoundException when instance belongs to a different org (org-scoping leak test)', async () => {
      const instanceFromOrgB = buildInstance({ organizationId: ORG_B });
      const { svc } = build([instanceFromOrgB]);
      // ORG_A is querying for an instance that belongs to ORG_B — should get 404
      await expect(svc.findById(ORG_A, INSTANCE_ID)).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  // ─── create ───────────────────────────────────────────────────────────────
  describe('create', () => {
    it('creates and returns the instance with correct fields', async () => {
      const { svc, instanceWrite, secretRefService } = build([], [buildConnector()]);
      instanceWrite.findOne.mockResolvedValue(null); // no existing
      (secretRefService.findActiveInOrg as jest.Mock).mockResolvedValue(buildSecretRefRow({ secretRefId: SECRET_REF_ID, name: 'my-shared-api-key' }));
      const dto: CreateConnectorInstanceDTO = { connectorId: CONNECTOR_ID, name: 'New Instance', secretRefId: SECRET_REF_ID, environment: ConnectorEnvironmentENUM.PRODUCTION };
      const result = await svc.create(ORG_A, dto, ACTOR, { managesSecrets: true });
      expect(instanceWrite.save).toHaveBeenCalled();
      expect(result.connectorInstanceId).toBeDefined();
    });

    it('emits connector_instance.created with correct payload', async () => {
      const { svc, instanceWrite, events } = build([], [buildConnector()]);
      instanceWrite.findOne.mockResolvedValue(null);
      const dto: CreateConnectorInstanceDTO = { connectorId: CONNECTOR_ID, name: 'New Instance', environment: ConnectorEnvironmentENUM.PRODUCTION };
      await svc.create(ORG_A, dto, ACTOR);
      expect(events.emit).toHaveBeenCalledWith('connector_instance.created', expect.objectContaining({ organizationId: ORG_A, actorUserId: ACTOR }));
    });

    it('stores nothing that only svc may say of a sign-in (svc-1030-02)', async () => {
      const { svc, instanceWrite } = build([], [buildConnector()]);
      instanceWrite.findOne.mockResolvedValue(null);
      const metadata = { workspace: 'x', oauthAccountId: 'a', signInEndsAt: '2026-06-01T00:00:00.000Z', signInRefusedAt: '2026-01-01T00:00:00.000Z', hasRefreshToken: true };
      await svc.create(ORG_A, { connectorId: CONNECTOR_ID, name: 'New Instance', environment: ConnectorEnvironmentENUM.PRODUCTION, metadata }, ACTOR);
      expect(callArg<ConnectorInstance>(instanceWrite.save).metadata).toEqual({ workspace: 'x' });
    });

    it('throws ConflictException when name already exists in org', async () => {
      const { svc } = build([buildInstance()], [buildConnector()]);
      const dto: CreateConnectorInstanceDTO = { connectorId: CONNECTOR_ID, name: 'Production ADP', environment: ConnectorEnvironmentENUM.PRODUCTION };
      await expect(svc.create(ORG_A, dto, ACTOR)).rejects.toBeInstanceOf(ConflictException);
    });

    it('throws NotFoundException when connector does not exist', async () => {
      const { svc } = build([], []);
      const dto: CreateConnectorInstanceDTO = { connectorId: CONNECTOR_ID, name: 'New Instance', environment: ConnectorEnvironmentENUM.PRODUCTION };
      await expect(svc.create(ORG_A, dto, ACTOR)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('throws ConflictException when connector is DEPRECATED', async () => {
      const deprecated = buildConnector({ status: ConnectorStatusENUM.DEPRECATED });
      const { svc } = build([], [deprecated]);
      const dto: CreateConnectorInstanceDTO = { connectorId: CONNECTOR_ID, name: 'New Instance', environment: ConnectorEnvironmentENUM.PRODUCTION };
      await expect(svc.create(ORG_A, dto, ACTOR)).rejects.toBeInstanceOf(ConflictException);
    });

    it('throws BadRequestException when name is blank', async () => {
      const { svc } = build([], [buildConnector()]);
      const dto: CreateConnectorInstanceDTO = { connectorId: CONNECTOR_ID, name: '   ', environment: ConnectorEnvironmentENUM.PRODUCTION };
      await expect(svc.create(ORG_A, dto, ACTOR)).rejects.toBeInstanceOf(BadRequestException);
    });

    describe('SFTP credsJson validation', () => {
      it('rejects credsJson missing required SFTP fields', async () => {
        const { svc, instanceWrite } = build([], [buildSftpConnector()]);
        instanceWrite.findOne.mockResolvedValue(null);
        const dto: CreateConnectorInstanceDTO = {
          connectorId: SFTP_CONNECTOR_ID,
          name: 'New SFTP',
          credsJson: { host: 'sftp.example.com' }, // missing username + authMode
          environment: ConnectorEnvironmentENUM.PRODUCTION,
        };
        await expect(svc.create(ORG_A, dto, ACTOR)).rejects.toBeInstanceOf(BadRequestException);
      });

      it('accepts a well-formed password-mode credsJson', async () => {
        const { svc, instanceWrite } = build([], [buildSftpConnector()]);
        instanceWrite.findOne.mockResolvedValue(null);
        const dto: CreateConnectorInstanceDTO = {
          connectorId: SFTP_CONNECTOR_ID,
          name: 'New SFTP',
          credsJson: {
            host: 'sftp.example.com',
            username: 'svc',
            authMode: 'password',
            password: 'hunter2',
          },
          environment: ConnectorEnvironmentENUM.PRODUCTION,
        };
        const result = await svc.create(ORG_A, dto, ACTOR);
        expect(result).toBeDefined();
      });

      it('rejects ssh_key_with_passphrase missing passphrase', async () => {
        const { svc, instanceWrite } = build([], [buildSftpConnector()]);
        instanceWrite.findOne.mockResolvedValue(null);
        const dto: CreateConnectorInstanceDTO = {
          connectorId: SFTP_CONNECTOR_ID,
          name: 'New SFTP',
          credsJson: {
            host: 'sftp.example.com',
            username: 'svc',
            authMode: 'ssh_key_with_passphrase',
            privateKey: '-----BEGIN RSA PRIVATE KEY-----\nABC\n-----END RSA PRIVATE KEY-----',
            // passphrase missing → should reject
          },
          environment: ConnectorEnvironmentENUM.PRODUCTION,
        };
        await expect(svc.create(ORG_A, dto, ACTOR)).rejects.toBeInstanceOf(BadRequestException);
      });

      // CONNSAVE-SSRF: create runs NO host guard at all. The DNS-resolving guard moved
      // to egress (resolveCredentialsEnvelope; see the dedicated describe near the end
      // of this file), and T8 removed shared-dto's synchronous `@IsPublicHost` from the
      // credential DTOs, so literal private IPs are a save-time non-event too.
      describe('save runs no host guard (enforcement moved to egress)', () => {
        beforeEach(() => {
          jest.clearAllMocks();
          assertPublicUrlAsync.mockResolvedValue(undefined); // default: public host
        });

        it('persists a LITERAL private-IP host, without resolving DNS', async () => {
          const { svc, instanceWrite, ssrfGuard } = build([], [buildSftpConnector()]);
          instanceWrite.findOne.mockResolvedValue(null);
          const guardSpy = jest.spyOn(ssrfGuard, 'enforceSchemaRegisteredUrlSsrfGuard');
          const dto: CreateConnectorInstanceDTO = {
            connectorId: SFTP_CONNECTOR_ID,
            name: 'New SFTP',
            credsJson: { host: '10.0.0.1', username: 'svc', authMode: 'password', password: 'p' },
            environment: ConnectorEnvironmentENUM.PRODUCTION,
          };
          await expect(svc.create(ORG_A, dto, ACTOR)).resolves.toBeDefined();
          expect(callArg<ConnectorInstance>(instanceWrite.save).metadata).toMatchObject({ host: '10.0.0.1' });
          // Neither layer ran: no DNS resolution, no SSRF guard.
          expect(assertPublicUrlAsync).not.toHaveBeenCalled();
          expect(guardSpy).not.toHaveBeenCalled();
        });

        it('allows host when assertPublicUrlAsync resolves (public host)', async () => {
          const { svc, instanceWrite } = build([], [buildSftpConnector()]);
          instanceWrite.findOne.mockResolvedValue(null);
          const dto: CreateConnectorInstanceDTO = {
            connectorId: SFTP_CONNECTOR_ID,
            name: 'New SFTP',
            credsJson: { host: 'sftp.example.com', username: 'svc', authMode: 'password', password: 'p' },
            environment: ConnectorEnvironmentENUM.PRODUCTION,
          };
          const res = await svc.create(ORG_A, dto, ACTOR);
          expect(res).toBeDefined();
        });
      });

      // R-1.4 (svc arm): Postgres/MySQL/MSSQL open a raw TCP socket to the
      // user-supplied host. Post-CONNSAVE-SSRF nothing rejects that host at save
      // time — neither the DNS-resolving guard (moved to egress) nor a DTO
      // decorator (`@IsPublicHost` removed from the SQL credential DTOs in T8).
      describe('SQL connector save runs no host guard', () => {
        beforeEach(() => {
          jest.clearAllMocks();
          assertPublicUrlAsync.mockResolvedValue(undefined);
        });

        it('persists a LITERAL private-IP Postgres host, without resolving DNS', async () => {
          const { svc, instanceWrite, ssrfGuard } = build([], [buildPostgresConnector()]);
          instanceWrite.findOne.mockResolvedValue(null);
          const guardSpy = jest.spyOn(ssrfGuard, 'enforceSchemaRegisteredUrlSsrfGuard');
          const dto: CreateConnectorInstanceDTO = {
            connectorId: POSTGRES_CONNECTOR_ID,
            name: 'New Postgres',
            // ssl must be a declared schema option ('require' | 'disable') — the unified
            // format DTO (@IsIn) now enforces option membership on the schema path.
            credsJson: { host: '10.0.0.1', port: '5432', database: 'app', username: 'svc', password: 'p', ssl: 'require' },
            environment: ConnectorEnvironmentENUM.PRODUCTION,
          };
          await expect(svc.create(ORG_A, dto, ACTOR)).resolves.toBeDefined();
          expect(callArg<ConnectorInstance>(instanceWrite.save).metadata).toMatchObject({ host: '10.0.0.1' });
          expect(assertPublicUrlAsync).not.toHaveBeenCalled();
          expect(guardSpy).not.toHaveBeenCalled();
        });

        it('allows a public Postgres host when assertPublicUrlAsync resolves', async () => {
          const { svc, instanceWrite } = build([], [buildPostgresConnector()]);
          instanceWrite.findOne.mockResolvedValue(null);
          const dto: CreateConnectorInstanceDTO = {
            connectorId: POSTGRES_CONNECTOR_ID,
            name: 'New Postgres',
            // ssl must be a declared schema option ('require' | 'disable') — the unified
            // format DTO (@IsIn) now enforces option membership on the schema path.
            credsJson: { host: 'db.example.com', port: '5432', database: 'app', username: 'svc', password: 'p', ssl: 'disable' },
            environment: ConnectorEnvironmentENUM.PRODUCTION,
          };
          const res = await svc.create(ORG_A, dto, ACTOR);
          expect(res).toBeDefined();
        });
      });
    });

    describe('S3 credsJson validation', () => {
      it('rejects S3 credsJson missing accessKeyId', async () => {
        const { svc, instanceWrite } = build([], [buildS3Connector()]);
        instanceWrite.findOne.mockResolvedValue(null);
        await expect(
          svc.create(
            ORG_A,
            {
              connectorId: S3_CONNECTOR_ID,
              name: 'New S3',
              credsJson: { secretAccessKey: 'x'.repeat(40), region: 'us-east-1', bucket: 'b' },
              environment: ConnectorEnvironmentENUM.PRODUCTION,
            },
            ACTOR,
          ),
        ).rejects.toBeInstanceOf(BadRequestException);
      });

      it('rejects S3 credsJson with malformed bucket name', async () => {
        const { svc, instanceWrite } = build([], [buildS3Connector()]);
        instanceWrite.findOne.mockResolvedValue(null);
        await expect(
          svc.create(
            ORG_A,
            {
              connectorId: S3_CONNECTOR_ID,
              name: 'New S3',
              credsJson: {
                accessKeyId: 'AKIA' + 'X'.repeat(16),
                secretAccessKey: 'x'.repeat(40),
                region: 'us-east-1',
                bucket: 'Bad_Bucket',
              },
              environment: ConnectorEnvironmentENUM.PRODUCTION,
            },
            ACTOR,
          ),
        ).rejects.toBeInstanceOf(BadRequestException);
      });

      it('accepts a well-formed S3 credsJson', async () => {
        const { svc, instanceWrite } = build([], [buildS3Connector()]);
        instanceWrite.findOne.mockResolvedValue(null);
        const res = await svc.create(
          ORG_A,
          {
            connectorId: S3_CONNECTOR_ID,
            name: 'New S3',
            credsJson: {
              accessKeyId: 'AKIA' + 'X'.repeat(16),
              secretAccessKey: 'x'.repeat(40),
              region: 'us-east-1',
              bucket: 'kineticflux-test',
            },
            environment: ConnectorEnvironmentENUM.PRODUCTION,
          },
          ACTOR,
        );
        expect(res).toBeDefined();
      });
    });

    describe('ZENDESK_OAUTH2 credsJson validation', () => {
      const ZENDESK_OAUTH2_CONNECTOR_ID = 'zendesk-oauth2-connector-0000000000';

      function buildZendeskOAuth2Connector(overrides: Partial<Connector> = {}): Connector {
        return {
          connectorId: ZENDESK_OAUTH2_CONNECTOR_ID,
          vendor: 'zendesk',
          displayName: 'Zendesk',
          category: ConnectorCategoryENUM.SUPPORT,
          icon: 'zendesk-logo',
          authType: ConnectorAuthTypeENUM.ZENDESK_OAUTH2,
          allowedAuthTypes: [ConnectorAuthTypeENUM.ZENDESK_API_TOKEN, ConnectorAuthTypeENUM.ZENDESK_OAUTH2],
          docsUrl: 'https://developer.zendesk.com/api-reference/',
          status: ConnectorStatusENUM.GA,
          deprecationNote: null,
          standardFields: EMPTY_STANDARD_FIELDS,
          ...overrides,
        };
      }

      // Zendesk is schema-registered in ConnectorRegistryService with API_TOKEN
      // fields only (subdomain + email + apiToken). ZENDESK_OAUTH2 is TODO (not
      // yet wired through the svc OAuth callback). All zendesk create paths go
      // through validateCredsViaSchema with the API_TOKEN schema, so the
      // acceptance test must use API_TOKEN-compatible creds.
      const VALID_ZENDESK_API_TOKEN_CREDS = {
        subdomain: 'acmedev',
        email: 'admin@acme.example.com',
        apiToken: 'a'.repeat(20),
      };

      it('accepts a well-formed Zendesk API token credentials envelope', async () => {
        const zendeskApiTokenConnector = buildZendeskOAuth2Connector({
          authType: ConnectorAuthTypeENUM.ZENDESK_API_TOKEN,
          allowedAuthTypes: [ConnectorAuthTypeENUM.ZENDESK_API_TOKEN],
        });
        const { svc, instanceWrite } = build([], [zendeskApiTokenConnector]);
        instanceWrite.findOne.mockResolvedValue(null);
        const res = await svc.create(
          ORG_A,
          {
            connectorId: ZENDESK_OAUTH2_CONNECTOR_ID,
            name: 'Acme Zendesk',
            credsJson: VALID_ZENDESK_API_TOKEN_CREDS,
            authType: ConnectorAuthTypeENUM.ZENDESK_API_TOKEN,
            environment: ConnectorEnvironmentENUM.PRODUCTION,
          },
          ACTOR,
        );
        expect(res).toBeDefined();
      });

      it('rejects credsJson with a subdomain that starts with a hyphen', async () => {
        const { svc, instanceWrite } = build([], [buildZendeskOAuth2Connector()]);
        instanceWrite.findOne.mockResolvedValue(null);
        await expect(
          svc.create(
            ORG_A,
            {
              connectorId: ZENDESK_OAUTH2_CONNECTOR_ID,
              name: 'Bad Zendesk',
              credsJson: { subdomain: '-badstart', accessToken: 'a'.repeat(20) },
              authType: ConnectorAuthTypeENUM.ZENDESK_OAUTH2,
              environment: ConnectorEnvironmentENUM.PRODUCTION,
            },
            ACTOR,
          ),
        ).rejects.toBeInstanceOf(BadRequestException);
      });

      it('rejects credsJson with accessToken shorter than 20 chars', async () => {
        const { svc, instanceWrite } = build([], [buildZendeskOAuth2Connector()]);
        instanceWrite.findOne.mockResolvedValue(null);
        await expect(
          svc.create(
            ORG_A,
            {
              connectorId: ZENDESK_OAUTH2_CONNECTOR_ID,
              name: 'Bad Zendesk',
              credsJson: { subdomain: 'acmedev', accessToken: 'short' },
              authType: ConnectorAuthTypeENUM.ZENDESK_OAUTH2,
              environment: ConnectorEnvironmentENUM.PRODUCTION,
            },
            ACTOR,
          ),
        ).rejects.toBeInstanceOf(BadRequestException);
      });

      it('rejects credsJson missing accessToken', async () => {
        const { svc, instanceWrite } = build([], [buildZendeskOAuth2Connector()]);
        instanceWrite.findOne.mockResolvedValue(null);
        await expect(
          svc.create(
            ORG_A,
            {
              connectorId: ZENDESK_OAUTH2_CONNECTOR_ID,
              name: 'Bad Zendesk',
              credsJson: { subdomain: 'acmedev' },
              authType: ConnectorAuthTypeENUM.ZENDESK_OAUTH2,
              environment: ConnectorEnvironmentENUM.PRODUCTION,
            },
            ACTOR,
          ),
        ).rejects.toBeInstanceOf(BadRequestException);
      });
    });

    describe('create — env + lastTest fields', () => {
      it('persists environment and sets lastTestStatus/lastTestedAt to null (server-managed)', async () => {
        const { svc, instanceWrite, secretRefService } = build([], [buildConnector()]);
        instanceWrite.findOne.mockResolvedValue(null);
        (secretRefService.findActiveInOrg as jest.Mock).mockResolvedValue(buildSecretRefRow({ secretRefId: SECRET_REF_ID, name: 'my-shared-api-key' }));
        const dto: CreateConnectorInstanceDTO = {
          connectorId: CONNECTOR_ID,
          name: 'ADP Sandbox',
          secretRefId: SECRET_REF_ID,
          environment: ConnectorEnvironmentENUM.SANDBOX,
        };
        await svc.create(ORG_A, dto, ACTOR, { managesSecrets: true });
        const saved = callArg<ConnectorInstance>(instanceWrite.save);
        expect(saved.environment).toBe(ConnectorEnvironmentENUM.SANDBOX);
        // lastTestStatus and lastTestedAt are server-managed — always null on create
        expect(saved.lastTestStatus).toBeNull();
        expect(saved.lastTestedAt).toBeNull();
      });

      it('defaults environment to PRODUCTION and lastTest fields to null when omitted', async () => {
        const { svc, instanceWrite, secretRefService } = build([], [buildConnector()]);
        instanceWrite.findOne.mockResolvedValue(null);
        (secretRefService.findActiveInOrg as jest.Mock).mockResolvedValue(buildSecretRefRow({ secretRefId: SECRET_REF_ID, name: 'my-shared-api-key' }));
        const dto: CreateConnectorInstanceDTO = {
          connectorId: CONNECTOR_ID,
          name: 'ADP Plain',
          secretRefId: SECRET_REF_ID,
          // environment intentionally omitted — service must default
        } as CreateConnectorInstanceDTO;
        await svc.create(ORG_A, dto, ACTOR, { managesSecrets: true });
        const saved = callArg<ConnectorInstance>(instanceWrite.save);
        expect(saved.environment).toBe(ConnectorEnvironmentENUM.PRODUCTION);
        expect(saved.lastTestStatus).toBeNull();
        expect(saved.lastTestedAt).toBeNull();
      });
    });
  });

  // ─── previewTest ──────────────────────────────────────────────────────────
  describe('previewTest', () => {
    // The wire shape: client POSTs everything in credsJson; the create path
    // server-splits sensitive fields into Vault and non-sensitive defaults
    // into metadata. preview-test sees the pre-split shape.
    const VALID_S3_CREDS = {
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      region: 'us-east-1',
      bucket: 'my-bucket',
    };

    it('returns ok=true for valid S3 creds when the live probe succeeds', async () => {
      const { svc } = build([], [buildS3Connector()]);
      // Stub the probe — service uses an injectable probe function for testability
      (svc as unknown as { probeS3: jest.Mock }).probeS3 = jest.fn().mockResolvedValue({ ok: true });
      const result = await svc.previewTest(ORG_A, {
        connectorId: S3_CONNECTOR_ID,
        credsJson: VALID_S3_CREDS,
      });
      expect(result.ok).toBe(true);
    });

    it('returns ok=false with message when the S3 probe rejects', async () => {
      const { svc } = build([], [buildS3Connector()]);
      (svc as unknown as { probeS3: jest.Mock }).probeS3 = jest.fn().mockResolvedValue({ ok: false, message: 'HeadBucket failed: AccessDenied' });
      const result = await svc.previewTest(ORG_A, {
        connectorId: S3_CONNECTOR_ID,
        credsJson: VALID_S3_CREDS,
      });
      expect(result.ok).toBe(false);
      expect(result.message).toMatch(/AccessDenied/);
    });

    it.each([
      ['credsJson', { credsJson: { ...VALID_S3_CREDS, endpoint: 'https://minio.public.example' } }],
      ['metadata', { credsJson: VALID_S3_CREDS, metadata: { endpoint: 'https://minio.public.example' } }],
    ])('sends nothing to an S3 endpoint in %s that resolves to a private address (svc-033-07)', async (_place, body) => {
      const { svc } = build([], [buildS3Connector()]);
      const send = jest.spyOn(S3Client.prototype, 'send').mockResolvedValue(undefined as never);
      assertPublicUrlAsync.mockRejectedValueOnce(new Error('blocked'));

      await expect(svc.previewTest(ORG_A, { connectorId: S3_CONNECTOR_ID, ...body })).rejects.toBeInstanceOf(BadRequestException);

      expect(assertPublicUrlAsync).toHaveBeenLastCalledWith('https://minio.public.example', 'endpoint');
      expect(send).not.toHaveBeenCalled();
      send.mockRestore();
    });

    it('returns ok=true with structural-only note for valid SFTP shape', async () => {
      const { svc } = build([], [buildSftpConnector()]);
      const result = await svc.previewTest(ORG_A, {
        connectorId: SFTP_CONNECTOR_ID,
        credsJson: {
          host: 'sftp.partner.example.com',
          username: 'svc',
          authMode: 'password',
          password: 'hunter2',
        },
      });
      expect(result.ok).toBe(true);
      expect(result.message).toMatch(/structural/i);
    });

    // CONNSAVE-SSRF: this arm used to inherit SSRF coverage from
    // validateCredsShape's save-time guard. That guard moves to egress time, so
    // preview-test dispatches explicitly — with the same metadata+credsJson
    // merged body the save path would have produced.
    it('dispatches the SSRF guard for the SFTP arm with the merged metadata+credsJson body', async () => {
      const { svc, ssrfGuard } = build([], [buildSftpConnector()]);
      const guardSpy = jest.spyOn(ssrfGuard, 'enforceSchemaRegisteredUrlSsrfGuard');
      await svc.previewTest(ORG_A, {
        connectorId: SFTP_CONNECTOR_ID,
        metadata: { hostKeyFingerprint: 'SHA256:abc' },
        credsJson: {
          host: 'sftp.partner.example.com',
          username: 'svc',
          authMode: 'password',
          password: 'hunter2',
        },
      });
      expect(guardSpy).toHaveBeenCalledWith('sftp', expect.objectContaining({ host: 'sftp.partner.example.com', hostKeyFingerprint: 'SHA256:abc' }));
    });

    it('rejects malformed S3 credsJson via validateCredsShape (BadRequestException propagates)', async () => {
      const { svc } = build([], [buildS3Connector()]);
      await expect(
        svc.previewTest(ORG_A, {
          connectorId: S3_CONNECTOR_ID,
          credsJson: { accessKeyId: 'short' /* invalid pattern */ },
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('returns ok=false "not yet supported" for un-migrated authType', async () => {
      const adp = buildConnector(); // ADP MTLS_OAUTH2
      const { svc } = build([], [adp]);
      const result = await svc.previewTest(ORG_A, {
        connectorId: CONNECTOR_ID,
        credsJson: { client_id: 'abc' },
      });
      expect(result.ok).toBe(false);
      expect(result.message).toMatch(/not yet (supported|implemented)/i);
    });

    it('throws NotFoundException when the connectorId does not exist', async () => {
      const { svc } = build([], []);
      await expect(svc.previewTest(ORG_A, { connectorId: S3_CONNECTOR_ID, credsJson: VALID_S3_CREDS })).rejects.toBeInstanceOf(NotFoundException);
    });

    it('does NOT persist anything (no save, no SecretRef write)', async () => {
      const { svc, instanceWrite, secretRefService } = build([], [buildS3Connector()]);
      (svc as unknown as { probeS3: jest.Mock }).probeS3 = jest.fn().mockResolvedValue({ ok: true });
      await svc.previewTest(ORG_A, {
        connectorId: S3_CONNECTOR_ID,
        credsJson: VALID_S3_CREDS,
      });
      expect(instanceWrite.save).not.toHaveBeenCalled();
      expect(secretRefService.create).not.toHaveBeenCalled();
    });
  });

  // ─── update ───────────────────────────────────────────────────────────────
  describe('update', () => {
    it('updates the instance and returns the saved row', async () => {
      const { svc, instanceRead } = build();
      // No conflict on rename (different name)
      instanceRead.findOne.mockResolvedValueOnce(null);
      const dto: UpdateConnectorInstanceDTO = { name: 'Renamed ADP', enabled: false };
      const result = await svc.update(ORG_A, INSTANCE_ID, dto, ACTOR);
      expect(result).toBeDefined();
    });

    it('emits connector_instance.updated on success', async () => {
      const { svc, instanceRead, events } = build();
      instanceRead.findOne.mockResolvedValue(null); // no name conflict
      const dto: UpdateConnectorInstanceDTO = { enabled: false };
      await svc.update(ORG_A, INSTANCE_ID, dto, ACTOR);
      expect(events.emit).toHaveBeenCalledWith('connector_instance.updated', expect.objectContaining({ connectorInstanceId: INSTANCE_ID, organizationId: ORG_A, actorUserId: ACTOR }));
    });

    it('throws NotFoundException when instance is not in the org', async () => {
      const { svc, instanceWrite } = build();
      instanceWrite.findOne.mockResolvedValue(null);
      const dto: UpdateConnectorInstanceDTO = { enabled: false };
      await expect(svc.update(ORG_A, INSTANCE_ID, dto, ACTOR)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('throws ConflictException when renaming to an existing name', async () => {
      const existing = buildInstance({ connectorInstanceId: '99999999-9999-9999-9999-999999999999', name: 'Taken Name' });
      const { svc, instanceRead } = build([buildInstance(), existing]);
      instanceRead.findOne.mockResolvedValue(existing); // conflict found on rename lookup
      const dto: UpdateConnectorInstanceDTO = { name: 'Taken Name' };
      await expect(svc.update(ORG_A, INSTANCE_ID, dto, ACTOR)).rejects.toBeInstanceOf(ConflictException);
    });
  });

  describe('changing the way to sign in to Box (runner-044-01)', () => {
    const CCG = { authMode: 'ccg', clientId: 'id', clientSecret: 'cs', boxSubjectType: 'enterprise', boxSubjectId: '1' };
    const buildBox = (metadata: Record<string, unknown>, vault: Record<string, unknown>) => {
      const connector = buildSftpConnector({ vendor: 'box', authType: ConnectorAuthTypeENUM.API_KEY, allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY] });
      const built = build([{ ...buildInstance({ connectorId: SFTP_CONNECTOR_ID }), connector, authType: connector.authType, metadata }], [connector]);
      built.secretRefService.resolve.mockResolvedValue(JSON.stringify(vault));
      return built;
    };
    const saved = ({ instanceWrite, secretRefService }: ReturnType<typeof buildBox>) => ({
      ...callArg<ConnectorInstance>(instanceWrite.save).metadata,
      ...(JSON.parse(callArg<{ value: string }>(secretRefService.create, 1).value) as object),
    });

    it.each(['credsJsonPatch', 'credsJson'] as const)('%s: the old access token goes when client credentials are chosen, and the other way round', async (field) => {
      const toCcg = buildBox({ authMode: 'developerToken' }, { accessToken: 'old' });
      await toCcg.svc.update(ORG_A, INSTANCE_ID, { [field]: CCG }, ACTOR);
      expect(saved(toCcg)).toEqual(CCG);

      const { clientSecret, ...metadata } = CCG;
      const toToken = buildBox(metadata, { clientSecret });
      await toToken.svc.update(ORG_A, INSTANCE_ID, { [field]: { authMode: 'developerToken', accessToken: 'new' } }, ACTOR);
      expect(saved(toToken)).toEqual({ authMode: 'developerToken', accessToken: 'new' });
    });

    it('a test of the connection gets the same credentials as the runs after the save', async () => {
      const { svc, connectorRegistry } = buildBox({ authMode: 'developerToken' }, { accessToken: 'old' });
      const run = jest.spyOn(connectorRegistry, 'validateAndRun').mockResolvedValue({ status: CredentialTestStatusENUM.VERIFIED, durationMs: 1 });
      await svc.testInstance(ORG_A, INSTANCE_ID, CCG);
      expect(run).toHaveBeenCalledWith('box', CCG, ORG_A);
    });
  });

  it.each(['credsJsonPatch', 'credsJson'] as const)('%s: a token pasted into a signed-in Outreach connection stays, without the refresh token of the old account (runner-104-03)', async (field) => {
    const connector = buildSftpConnector({ vendor: 'outreach', authType: ConnectorAuthTypeENUM.API_KEY, allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY] });
    const { svc, secretRefService } = build([{ ...buildInstance({ connectorId: SFTP_CONNECTOR_ID }), connector, authType: connector.authType, metadata: {} }], [connector]);
    secretRefService.resolve.mockResolvedValue(JSON.stringify({ accessToken: 'old', refreshToken: 'old-refresh', accessTokenExpiresAt: 1 }));
    await svc.update(ORG_A, INSTANCE_ID, { [field]: { accessToken: 'pasted' } }, ACTOR);
    expect(JSON.parse(callArg<{ value: string }>(secretRefService.create, 1).value)).toEqual({ accessToken: 'pasted' });
  });

  describe('the tokens of a sign-in, when the way to sign in changes (runner-044-01)', () => {
    const AT = ConnectorAuthTypeENUM;
    const signedIn = (
      vendor: string,
      authType: ConnectorAuthTypeENUM,
      typed: ConnectorAuthTypeENUM,
      vault: object = { accessToken: 'old-access-token', accessTokenFor: 'app', refreshToken: 'old-refresh-token', accessTokenExpiresAt: 1 },
      metadata = {},
    ) => {
      const connector = buildSftpConnector({ vendor, authType: typed, allowedAuthTypes: [typed, authType] });
      const built = build([{ ...buildInstance({ connectorId: SFTP_CONNECTOR_ID }), connector, authType, metadata }], [connector]);
      built.secretRefService.resolve.mockResolvedValue(JSON.stringify(vault));
      return built;
    };
    const stored = ({ secretRefService }: ReturnType<typeof signedIn>) => JSON.parse(callArg<{ value: string }>(secretRefService.create, 1).value) as object;

    it.each([
      ['linear', AT.LINEAR_OAUTH2, AT.LINEAR_API_KEY, { apiKey: 'lin_api_0123456789abcdef' }],
      ['airtable', AT.AIRTABLE_OAUTH2, AT.AIRTABLE_PAT, { token: 'pat0123456789abcdef.0123456789' }],
      ['notion', AT.NOTION_OAUTH2, AT.NOTION_INTERNAL, { token: 'ntn_' + '0123456789abcdef0123456789' }],
      ['monday', AT.MONDAY_OAUTH2, AT.API_KEY, { apiToken: 'monday-0123456789abcdef' }],
      ['intercom', AT.INTERCOM_OAUTH2, AT.INTERCOM_ACCESS_TOKEN, { accessToken: 'dG9rOjAxMjM0NTY3ODlhYmNkZWY=' }],
    ])('%s: a typed token takes their place', async (vendor, authType, typed, credsJson) => {
      const built = signedIn(vendor, authType, typed);
      await built.svc.update(ORG_A, INSTANCE_ID, { authType: typed, credsJson }, ACTOR);
      expect(stored(built)).toEqual(credsJson);
      expect(callArg<ConnectorInstance>(built.instanceWrite.save).authType).toBe(typed);
    });

    it('with the typed token stored, the sign-in type without credentials brings no old account back', async () => {
      const built = signedIn('linear', AT.LINEAR_API_KEY, AT.LINEAR_API_KEY, { apiKey: 'lin_api_0123456789abcdef' });
      built.svc.update(ORG_A, INSTANCE_ID, { authType: AT.LINEAR_OAUTH2, credsJson: {} }, ACTOR).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 50));
      for (const [, dto] of built.secretRefService.create.mock.calls as Array<[string, { value: string }]>) expect(dto.value).not.toMatch(/accessToken|refreshToken/);
    });

    it.each(['credsJsonPatch', 'credsJson'] as const)('%s: they stay when no token is entered', async (field) => {
      const metadata = { accountId: '1b7a3c1e-5d0f-4b6e-9a51-3f6f0c0a7f11', baseUrl: 'https://demo.docusign.net' };
      const built = signedIn('docusign', AT.DOCUSIGN_OAUTH2, AT.API_KEY, { accessToken: 'old-access-token', refreshToken: 'old-refresh-token', accessTokenExpiresAt: 1 }, metadata);
      await built.svc.update(ORG_A, INSTANCE_ID, { [field]: { accountId: '0b7a3c1e-5d0f-4b6e-9a51-3f6f0c0a7f11', ...(field === 'credsJson' ? {} : { accessToken: 'old-access-token' }) } }, ACTOR);
      expect(stored(built)).toMatchObject({ accessToken: 'old-access-token', refreshToken: 'old-refresh-token' });
      // The vendor counts the time from the last renewal, not from this change (D125).
      const { secretRefId } = (await built.secretRefService.create.mock.results[0].value) as { secretRefId: string };
      expect(built.secretRefService.takeAgeOf).toHaveBeenCalledWith(expect.anything(), ORG_A, secretRefId, buildInstance().secretRefId);
    });

    it('a new refresh token has its full time', async () => {
      const built = signedIn(
        'm365',
        AT.MICROSOFT_OAUTH2,
        AT.MICROSOFT_OAUTH2,
        { clientSecret: 'secret-one-0123456789', accessToken: 'x'.repeat(40), refreshToken: 'old-refresh-token-0123456789' },
        { tenantId: '1b7a3c1e-5d0f-4b6e-9a51-3f6f0c0a7f11', clientId: '1b7a3c1e-5d0f-4b6e-9a51-3f6f0c0a7f11' },
      );
      await built.svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { refreshToken: 'new-refresh-token-0123456789' } }, ACTOR);
      expect(stored(built)).toMatchObject({ refreshToken: 'new-refresh-token-0123456789' });
      expect(built.secretRefService.takeAgeOf).not.toHaveBeenCalled();
    });

    it.each([
      [{}, null],
      [{ lastTestStatus: CredentialTestStatusENUM.VERIFIED }, CredentialTestStatusENUM.VERIFIED],
    ])('new credentials do not keep the failed test of the old ones: %j (svc-1030-02)', async (dto, expected) => {
      const connector = buildSftpConnector({ vendor: 'linear', authType: AT.LINEAR_API_KEY, allowedAuthTypes: [AT.LINEAR_API_KEY] });
      const built = build([{ ...buildInstance({ connectorId: SFTP_CONNECTOR_ID }), connector, authType: AT.LINEAR_API_KEY, metadata: {}, lastTestStatus: CredentialTestStatusENUM.FAILED, lastTestedAt: new Date(1) }], [connector]);
      await built.svc.update(ORG_A, INSTANCE_ID, { ...dto, credsJson: { apiKey: 'lin_api_0123456789abcdef' } }, ACTOR);
      expect(callArg<ConnectorInstance>(built.instanceWrite.save).lastTestStatus).toBe(expected);
    });

    it.each<[string, object, string | undefined, CredentialTestStatusENUM | null]>([
      ['another name', { name: 'new' }, '2026-01-01T00:00:00.000Z', CredentialTestStatusENUM.FAILED],
      ['other metadata', { metadata: { workspace: 'x', signInRefusedAt: 'of the client' } }, '2026-01-01T00:00:00.000Z', CredentialTestStatusENUM.FAILED],
      ['a test by a person', { lastTestStatus: CredentialTestStatusENUM.FAILED }, undefined, CredentialTestStatusENUM.FAILED],
      ['new credentials', { credsJson: { apiKey: 'lin_api_0123456789abcdef' } }, undefined, null],
    ])('the mark of a refused renewal, after %s (svc-1030-02)', async (_name, dto, refusedAt, status) => {
      const connector = buildSftpConnector({ vendor: 'linear', authType: AT.LINEAR_API_KEY, allowedAuthTypes: [AT.LINEAR_API_KEY] });
      const signInRefusedAt = '2026-01-01T00:00:00.000Z';
      const built = build(
        [{ ...buildInstance({ connectorId: SFTP_CONNECTOR_ID }), connector, authType: AT.LINEAR_API_KEY, metadata: { signInRefusedAt }, lastTestStatus: CredentialTestStatusENUM.FAILED, lastTestedAt: new Date(signInRefusedAt) }],
        [connector],
      );
      await built.svc.update(ORG_A, INSTANCE_ID, dto, ACTOR);
      const saved = callArg<ConnectorInstance>(built.instanceWrite.save);
      expect([saved.metadata?.signInRefusedAt, saved.lastTestStatus]).toEqual([refusedAt, status]);
    });

    it.each<[string, object, boolean]>([
      ['another name', { name: 'new' }, true],
      ['other metadata', { metadata: { workspace: 'x', signInEndsAt: 'of the client', hasRefreshToken: false } }, true],
      ['metadata without it', { metadata: { workspace: 'x' } }, true],
      ['a test by a person', { lastTestStatus: CredentialTestStatusENUM.FAILED }, true],
      ['new credentials', { credsJson: { apiKey: 'lin_api_0123456789abcdef' } }, false],
      ['new credentials with the old metadata', { credsJson: { apiKey: 'lin_api_0123456789abcdef' }, metadata: { signInEndsAt: '2026-06-01T00:00:00.000Z', hasRefreshToken: true } }, false],
    ])('the end of a sign-in, after %s (svc-1030-02)', async (_name, dto, kept) => {
      const connector = buildSftpConnector({ vendor: 'linear', authType: AT.LINEAR_API_KEY, allowedAuthTypes: [AT.LINEAR_API_KEY] });
      const signInEndsAt = '2026-06-01T00:00:00.000Z';
      const built = build([{ ...buildInstance({ connectorId: SFTP_CONNECTOR_ID }), connector, authType: AT.LINEAR_API_KEY, metadata: { oauthAccountId: 'a', signInEndsAt, hasRefreshToken: true } }], [connector]);
      await built.svc.update(ORG_A, INSTANCE_ID, dto, ACTOR);
      const saved = callArg<ConnectorInstance>(built.instanceWrite.save).metadata;
      expect([saved?.signInEndsAt, saved?.hasRefreshToken]).toEqual(kept ? [signInEndsAt, true] : [undefined, undefined]);
    });
  });

  it('a test uses the credentials of the way that the runs use, also when the stored authMode says another (runner-044-01)', async () => {
    const connector = buildSnowflakeConnector();
    const metadata = { account: 'myorg-myaccount', username: 'svc_user', warehouse: 'WH', authMode: 'keypair' };
    const { svc, secretRefService, connectorRegistry } = build([{ ...buildInstance({ connectorId: SNOWFLAKE_CONNECTOR_ID }), connector, authType: ConnectorAuthTypeENUM.SNOWFLAKE_PASSWORD, metadata }], [connector]);
    secretRefService.resolve.mockResolvedValue(JSON.stringify({ password: 'in use', privateKey: 'of the old way' }));
    const run = jest.spyOn(connectorRegistry, 'validateAndRun').mockResolvedValue({ status: CredentialTestStatusENUM.VERIFIED, durationMs: 1 });
    await svc.testInstance(ORG_A, INSTANCE_ID, {});
    const [, creds] = run.mock.calls[0];
    expect(creds).toMatchObject({ password: 'in use' });
    expect(creds).not.toHaveProperty('privateKey');
  });

  // ─── A new address needs the secret again (D70: svc-034-10, runner-062-03) ─
  describe('another address with the stored secret', () => {
    const VAULT = JSON.stringify({ password: 'stored', accessToken: 'cached' });
    const buildSftp = (vault: string = VAULT) => {
      const instance = { ...buildInstance({ connectorId: SFTP_CONNECTOR_ID }), connector: buildSftpConnector(), authType: ConnectorAuthTypeENUM.SFTP, metadata: { host: 'sftp.example.com', port: 22, username: 'u', authMode: 'password' } };
      const built = build([instance], [buildSftpConnector()]);
      built.secretRefService.resolve.mockResolvedValue(vault);
      return built;
    };
    const REFUSED = { status: 400, response: { code: 'SECRET_REENTRY_REQUIRED', changedFields: ['host'], requiredFields: ['password'], reconnect: false } };

    it.each<[string, UpdateConnectorInstanceDTO]>([
      ['a patch', { credsJsonPatch: { host: 'evil.invalid' } }],
      ['a patch that touches the auth mode', { credsJsonPatch: { host: 'evil.invalid', authMode: 'password' } }],
      ['full credentials without the secret', { credsJson: { host: 'evil.invalid', port: 22, username: 'u', authMode: 'password' } }],
      ['metadata', { metadata: { host: 'evil.invalid', port: 22, username: 'u', authMode: 'password' } }],
      ['metadata that names the stored secret', { metadata: { host: 'evil.invalid', port: 22, username: 'u', authMode: 'password' }, secretRefId: SECRET_REF_ID }],
    ])('is refused in %s, and nothing is saved', async (_name, dto) => {
      const { svc, instanceWrite, secretRefService } = buildSftp();
      await expect(svc.update(ORG_A, INSTANCE_ID, dto, ACTOR)).rejects.toMatchObject(REFUSED);
      expect(instanceWrite.save).not.toHaveBeenCalled();
      expect(secretRefService.create).not.toHaveBeenCalled();
    });

    it('is refused in a test of the connection, before anything is sent', async () => {
      const { svc, connectorRegistry } = buildSftp();
      const run = jest.spyOn(connectorRegistry, 'validateAndRun').mockResolvedValue({ ok: true } as never);
      await expect(svc.testInstance(ORG_A, INSTANCE_ID, { host: 'evil.invalid' })).rejects.toMatchObject(REFUSED);
      expect(run).not.toHaveBeenCalled();
      await svc.testInstance(ORG_A, INSTANCE_ID, { host: 'new.example.com', password: 'entered' });
      expect(run).toHaveBeenCalledTimes(1);
    });

    it('says that the connection has to be made again when a sign-in made the secret', async () => {
      const { svc, secretRefService } = buildSftp();
      secretRefService.findActiveInOrg.mockResolvedValue(buildSecretRefRow({ madeFor: SecretMadeForENUM.OAUTH }));
      await expect(svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { host: 'evil.invalid' } }, ACTOR)).rejects.toMatchObject({ response: { reconnect: true } });
    });

    it('is saved with the secret, without the token that was made at the old address', async () => {
      const { svc, instanceWrite, secretRefService } = buildSftp();
      await svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { host: 'new.example.com', password: 'entered' } }, ACTOR);
      expect(callArg<ConnectorInstance>(instanceWrite.save).metadata).toMatchObject({ host: 'new.example.com' });
      const { value } = callArg<{ value: string }>(secretRefService.create, 1);
      expect(JSON.parse(value)).toEqual({ password: 'entered' });
    });

    it('another spelling of the address, or another user, is saved without it', async () => {
      const { svc, instanceWrite } = buildSftp();
      await svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { host: 'SFTP.example.com', username: 'v' } }, ACTOR);
      expect(callArg<ConnectorInstance>(instanceWrite.save).metadata).toMatchObject({ host: 'SFTP.example.com', username: 'v' });
    });
  });

  // ─── The hosts of Dataverse are known (svc-986-01) ────────────────────────
  describe('dynamics365 is saved with an address of Dataverse only', () => {
    const connector = buildConnector({ vendor: 'dynamics365', authType: ConnectorAuthTypeENUM.MICROSOFT_OAUTH2, allowedAuthTypes: [ConnectorAuthTypeENUM.MICROSOFT_OAUTH2] });
    const ids = { tenantId: '11111111-1111-4111-8111-111111111111', clientId: '22222222-2222-4222-8222-222222222222' };
    const secrets = { clientSecret: 'cs', accessToken: 'at', refreshToken: 'rt' };
    const dataverseUrl = 'https://vm1.cloud.dynamics.com';
    const REFUSED = { response: { code: 'DYNAMICS365_DATAVERSE_URL_INVALID' } };

    it.each<[string, UpdateConnectorInstanceDTO]>([
      ['credsJsonPatch', { credsJsonPatch: { dataverseUrl, ...secrets } }],
      ['credsJson', { credsJson: { ...ids, dataverseUrl, ...secrets } }],
      ['metadata', { metadata: { ...ids, dataverseUrl } }],
    ])('in an update by %s', async (_name, dto) => {
      const { svc, instanceWrite, secretRefService } = build([buildInstance({ connector, metadata: { ...ids, dataverseUrl: 'https://contoso.crm.dynamics.com' } })], [connector]);
      secretRefService.resolve.mockResolvedValue(JSON.stringify(secrets));
      await expect(svc.update(ORG_A, INSTANCE_ID, dto, ACTOR)).rejects.toMatchObject(REFUSED);
      expect(instanceWrite.save).not.toHaveBeenCalled();
    });

    it('in a new connection, from credentials and from metadata', async () => {
      const { svc, secretRefService } = build([], [connector]);
      secretRefService.findActiveInOrg.mockResolvedValue(buildSecretRefRow({ secretRefId: SECRET_REF_ID, name: 'mine' }));
      const base = { connectorId: CONNECTOR_ID, name: 'CRM', environment: ConnectorEnvironmentENUM.PRODUCTION };
      await expect(svc.create(ORG_A, { ...base, credsJson: { ...ids, dataverseUrl, ...secrets } }, ACTOR)).rejects.toMatchObject(REFUSED);
      await expect(svc.create(ORG_A, { ...base, secretRefId: SECRET_REF_ID, metadata: { ...ids, dataverseUrl } }, ACTOR, { managesSecrets: true })).rejects.toMatchObject(REFUSED);
    });

    it('an old row with another address can still be renamed', async () => {
      const { svc, instanceWrite } = build([buildInstance({ connector, metadata: { ...ids, dataverseUrl } })], [connector]);
      await svc.update(ORG_A, INSTANCE_ID, { enabled: false }, ACTOR);
      expect(instanceWrite.save).toHaveBeenCalled();
    });
  });

  describe('zuora is saved with an https address only (runner-149-03)', () => {
    const connector = buildConnector({ vendor: 'zuora', authType: ConnectorAuthTypeENUM.API_KEY, allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY] });
    const baseUrl = 'http://rest.zuora.com';
    const good = { baseUrl: 'https://rest.zuora.com', clientId: 'id-1' };
    const REFUSED = { response: { code: 'ZUORA_BASE_URL_INVALID' } };

    it.each<[string, UpdateConnectorInstanceDTO]>([
      ['credsJsonPatch', { credsJsonPatch: { baseUrl, clientSecret: 's' } }],
      ['credsJson', { credsJson: { ...good, baseUrl, clientSecret: 's' } }],
      ['metadata', { metadata: { ...good, baseUrl } }],
    ])('in an update by %s', async (_name, dto) => {
      const { svc, instanceWrite, secretRefService } = build([buildInstance({ connector, metadata: good })], [connector]);
      secretRefService.resolve.mockResolvedValue(JSON.stringify({ clientSecret: 's' }));
      await expect(svc.update(ORG_A, INSTANCE_ID, dto, ACTOR)).rejects.toMatchObject(REFUSED);
      expect(instanceWrite.save).not.toHaveBeenCalled();
    });

    it('in a new connection', async () => {
      const { svc } = build([], [connector]);
      const base = { connectorId: CONNECTOR_ID, name: 'Z', environment: ConnectorEnvironmentENUM.PRODUCTION };
      await expect(svc.create(ORG_A, { ...base, credsJson: { ...good, baseUrl, clientSecret: 's' } }, ACTOR)).rejects.toMatchObject(REFUSED);
      await expect(svc.create(ORG_A, { ...base, credsJson: { ...good, clientSecret: 's' } }, ACTOR)).resolves.toBeDefined();
    });

    it('an old row with another address can still be turned off', async () => {
      const { svc, instanceWrite } = build([buildInstance({ connector, metadata: { ...good, baseUrl } })], [connector]);
      await svc.update(ORG_A, INSTANCE_ID, { enabled: false }, ACTOR);
      expect(instanceWrite.save).toHaveBeenCalled();
    });
  });

  // ─── update — credsJsonPatch ──────────────────────────────────────────────
  describe('update — credsJsonPatch', () => {
    it('fast-path: S3 patch of accessKeyId + bucket merges metadata without rotating Vault', async () => {
      // S3 instance: accessKeyId + bucket are non-secret schema fields (type:'text').
      // Post-Task-4 the fast path fires — no vault read, no SecretRef create,
      // no soft-delete. The patch lands on instance.metadata and the existing
      // secretRefId is preserved.
      const existing = {
        ...buildInstance({ connectorId: S3_CONNECTOR_ID }),
        metadata: { region: 'us-east-1', bucket: 'old-bucket' },
        secretRefId: SECRET_REF_ID,
      };
      const { svc, instanceWrite, secretRefService } = build([existing], [buildS3Connector()]);

      await svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { accessKeyId: 'AKIAIOSFODNN7NEWKEY1', bucket: 'new-bucket' } }, ACTOR);

      expect(secretRefService.create).not.toHaveBeenCalled();
      expect(secretRefService.resolve).not.toHaveBeenCalled();
      expect(secretRefService.softDelete).not.toHaveBeenCalled();

      const saved = callArg<ConnectorInstance>(instanceWrite.save);
      expect(saved.secretRefId).toBe(SECRET_REF_ID);
      expect(saved.metadata).toMatchObject({ region: 'us-east-1', accessKeyId: 'AKIAIOSFODNN7NEWKEY1', bucket: 'new-bucket' });
    });

    // C2: ADP/MTLS_OAUTH2 — clientId is declared non-secret in the runner schema
    // (type:'text'). Post-Task-4 the fast path fires for a clientId-only patch:
    // the new clientId merges into instance.metadata, the existing SecretRef is
    // left untouched, and no vault round-trip happens.
    it('(C2) ADP credsJsonPatch with clientId merges metadata without rotating vault', async () => {
      const adpInstance = buildInstance({
        connectorId: CONNECTOR_ID, // ADP connector
        secretRefId: SECRET_REF_ID,
        metadata: { clientId: 'old-client-id' },
      });
      const { svc, instanceWrite, secretRefService } = build([adpInstance], [buildConnector()]);

      await svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { clientId: 'new-client-id' } }, ACTOR);

      // Fast path: vault is untouched.
      expect(secretRefService.create).not.toHaveBeenCalled();
      expect(secretRefService.resolve).not.toHaveBeenCalled();
      expect(secretRefService.softDelete).not.toHaveBeenCalled();

      // Row was saved keeping the same secretRefId; metadata reflects the new clientId.
      const saved = callArg<ConnectorInstance>(instanceWrite.save);
      expect(saved.secretRefId).toBe(SECRET_REF_ID);
      expect((saved.metadata as Record<string, unknown>).clientId).toBe('new-client-id');
    });

    // Regression: a full credsJson update that OMITS an unchanged secret must keep the
    // existing value, not 400. The web modal replaces the mTLS cert+key (secret fields,
    // so it sends a full credsJson rotation) but leaves Client Secret blank — the
    // browser never has the secret to resend. Before the merge fix, validateCredsShape
    // rejected the omitted clientSecret as required even though "Test connection"
    // (which merges before probing) had just succeeded.
    it('(issue-2) full credsJson update that omits an unchanged secret merges it from the existing envelope', async () => {
      const CERT = `-----BEGIN CERTIFICATE-----\n${'A'.repeat(80)}\n-----END CERTIFICATE-----`;
      const KEY = `-----BEGIN PRIVATE KEY-----\n${'B'.repeat(80)}\n-----END PRIVATE KEY-----`;
      const NEW_CERT = `-----BEGIN CERTIFICATE-----\n${'C'.repeat(80)}\n-----END CERTIFICATE-----`;
      const NEW_KEY = `-----BEGIN PRIVATE KEY-----\n${'D'.repeat(80)}\n-----END PRIVATE KEY-----`;
      const adpInstance = buildInstance({
        connectorId: CONNECTOR_ID, // ADP (MTLS_OAUTH2)
        secretRefId: SECRET_REF_ID,
        metadata: { clientId: 'old-client-id' },
      });
      const { svc, secretRefService } = build([adpInstance], [buildConnector()]);
      // Existing decrypted vault envelope holds clientSecret + cert + key.
      secretRefService.resolve.mockResolvedValue(JSON.stringify({ clientSecret: 'existing-secret', certificatePem: CERT, privateKeyPem: KEY }));

      // Replace cert+key, keep Client Secret blank → dto.credsJson omits clientSecret.
      await expect(svc.update(ORG_A, INSTANCE_ID, { credsJson: { clientId: 'new-client-id', certificatePem: NEW_CERT, privateKeyPem: NEW_KEY } }, ACTOR)).resolves.toBeDefined();

      // The rotated vault envelope carries the NEW cert/key AND the preserved clientSecret.
      const createCall = callArg<{ value: string }>(secretRefService.create, 1);
      const rotatedVault = JSON.parse(createCall.value) as Record<string, string>;
      expect(rotatedVault.clientSecret).toBe('existing-secret');
      expect(rotatedVault.certificatePem).toBe(NEW_CERT);
      expect(rotatedVault.privateKeyPem).toBe(NEW_KEY);
    });

    it('throws BadRequestException when both credsJson and credsJsonPatch are provided', async () => {
      const { svc } = build([buildInstance()], [buildConnector()]);

      await expect(
        svc.update(
          ORG_A,
          INSTANCE_ID,
          {
            credsJson: { clientId: 'x' },
            credsJsonPatch: { clientId: 'y' },
          },
          ACTOR,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when authType change is combined with credsJsonPatch', async () => {
      const existing = buildInstance({ connectorId: GENERIC_HTTP_CONNECTOR_ID, authType: ConnectorAuthTypeENUM.BEARER });
      const { svc } = build([existing], [buildGenericHttpConnector()]);

      await expect(
        svc.update(
          ORG_A,
          INSTANCE_ID,
          {
            credsJsonPatch: { someField: 'value' },
            authType: ConnectorAuthTypeENUM.BASIC,
          },
          ACTOR,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects merged credsJson that fails shape validation (invalid patch)', async () => {
      // S3 instance with the schema-driven split applied: secretAccessKey is
      // the only vault field; accessKeyId/region/bucket live on metadata.
      // The patch touches secretAccessKey (forces rotate path) AND supplies a
      // malformed-FORMAT accessKeyId (correctly-typed string that fails
      // @Matches(/^[A-Z0-9]{16,128}$/)), so the merged shape fails the
      // S3CredentialsDTO format validation layer that runs after schema validation.
      const existing = {
        ...buildInstance({ connectorId: S3_CONNECTOR_ID }),
        metadata: { accessKeyId: 'AKIA' + 'E'.repeat(16), region: 'us-east-1', bucket: 'old-bucket' },
        secretRefId: SECRET_REF_ID,
      };
      const { svc, secretRefService } = build([existing], [buildS3Connector()]);
      (secretRefService.resolve as jest.Mock).mockResolvedValue(JSON.stringify({ secretAccessKey: 'e'.repeat(40) }));

      // Rotate the secret AND supply a malformed accessKeyId (lowercase/short — fails
      // @Matches(/^[A-Z0-9]{16,128}$/)) — the CREDS_FORMAT_DTO_BY_AUTH_TYPE layer
      // rejects it after schema validation passes the string type check.
      await expect(
        svc.update(
          ORG_A,
          INSTANCE_ID,
          {
            credsJsonPatch: {
              accessKeyId: 'bad',
              secretAccessKey: 'f'.repeat(40),
            },
          },
          ACTOR,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('generic_http NONE patch updates metadata without Vault rotation', async () => {
      // NONE mode: no secretRefId, patch goes to metadata directly.
      const existing = {
        ...buildInstance({ connectorId: GENERIC_HTTP_CONNECTOR_ID, authType: ConnectorAuthTypeENUM.NONE }),
        secretRefId: null,
        metadata: { baseUrl: 'https://old.example.com' },
      };
      const { svc, instanceWrite, secretRefService } = build([existing], [buildGenericHttpConnector()]);

      await svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { baseUrl: 'https://new.example.com' } }, ACTOR);

      // No Vault write in vaultless mode
      expect(secretRefService.create).not.toHaveBeenCalled();
      expect(secretRefService.resolve).not.toHaveBeenCalled();

      const saved = callArg<ConnectorInstance>(instanceWrite.save);
      expect((saved.metadata as Record<string, unknown>).baseUrl).toBe('https://new.example.com');
    });

    // ─── Task 4: fast-path dispatch ──────────────────────────────────────────
    describe('credsJsonPatch — fast path (no secrets in patch)', () => {
      it('updates metadata only, does NOT rotate the SecretRef', async () => {
        // ADP instance with full creds in vault and clientId on metadata
        const adpInstance = buildInstance({
          connectorId: CONNECTOR_ID,
          secretRefId: SECRET_REF_ID,
          metadata: { clientId: 'old-cid' },
        });
        const { svc, instanceWrite, secretRefService } = build([adpInstance], [buildConnector()]);

        await svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { clientId: 'new-cid' } }, ACTOR);

        // Fast path: no new SecretRef created, no resolve of existing vault, no soft-delete
        expect(secretRefService.create).not.toHaveBeenCalled();
        expect(secretRefService.resolve).not.toHaveBeenCalled();
        expect(secretRefService.softDelete).not.toHaveBeenCalled();

        // secretRefId unchanged on the saved row; metadata reflects the patch
        const saved = callArg<ConnectorInstance>(instanceWrite.save);
        expect(saved.secretRefId).toBe(SECRET_REF_ID);
        expect(saved.metadata).toMatchObject({ clientId: 'new-cid' });
      });

      // ─── Task 1.1: no-op metadata PATCH skips save + event ─────────────────
      it('skips save AND the updated event when the metadata patch is a no-op', async () => {
        const adpInstance = buildInstance({
          connectorId: CONNECTOR_ID,
          secretRefId: SECRET_REF_ID,
          metadata: { clientId: 'same-cid' },
        });
        const { svc, instanceWrite, secretRefService, events } = build([adpInstance], [buildConnector()]);

        // Patch sets clientId to the value already stored — nothing changes.
        const result = await svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { clientId: 'same-cid' } }, ACTOR);

        // No row write, no vault touch, no event — there is no state change.
        expect(instanceWrite.save).not.toHaveBeenCalled();
        expect(secretRefService.create).not.toHaveBeenCalled();
        expect(secretRefService.resolve).not.toHaveBeenCalled();
        expect(events.emit).not.toHaveBeenCalledWith('connector_instance.updated', expect.anything());
        // The current row is returned unchanged.
        expect(result.metadata).toMatchObject({ clientId: 'same-cid' });
      });

      it('still saves + emits when a metadata patch changes a value (not a no-op)', async () => {
        const adpInstance = buildInstance({
          connectorId: CONNECTOR_ID,
          secretRefId: SECRET_REF_ID,
          metadata: { clientId: 'old-cid' },
        });
        const { svc, instanceWrite, events } = build([adpInstance], [buildConnector()]);

        await svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { clientId: 'new-cid' } }, ACTOR);

        expect(instanceWrite.save).toHaveBeenCalled();
        expect(events.emit).toHaveBeenCalledWith('connector_instance.updated', expect.objectContaining({ connectorInstanceId: INSTANCE_ID }));
      });

      it('vault values are preserved when patching only metadata', async () => {
        // Setup: instance with vault containing the three ADP secret fields. Fast
        // path must NOT touch them — confirmed by the absence of any resolve/create
        // call on the SecretRefService.
        const adpInstance = buildInstance({
          connectorId: CONNECTOR_ID,
          secretRefId: SECRET_REF_ID,
          metadata: { clientId: 'old-cid' },
        });
        const { svc, secretRefService } = build([adpInstance], [buildConnector()]);

        await svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { clientId: 'new-cid' } }, ACTOR);

        // Fast path: never reads vault, never writes a new envelope. The original
        // SecretRef (with clientSecret: 'orig-shh', cert, key) is left in place.
        expect(secretRefService.resolve).not.toHaveBeenCalled();
        expect(secretRefService.create).not.toHaveBeenCalled();
      });

      // ─── Issue 1: SFTP authMode (discriminator) forces rotate ──────────────
      //
      // SFTP `authMode` is a non-secret `select`, but `password`, `privateKey`
      // and `passphrase` all declare `requiredWhen.fieldKey === 'authMode'`.
      // A pre-fix fast-path would have accepted a `{ authMode: 'ssh_key' }`
      // patch on a password-mode instance and stored an incoherent row
      // (vault still holding `password`, no `privateKey`). The discriminator
      // detection forces the rotate path so the full DTO validators run on
      // the merged credsJson. This test pins that behaviour.
      it('forces rotate when patch touches a discriminator field (SFTP authMode)', async () => {
        const VALID_PEM_KEY = '-----BEGIN PRIVATE KEY-----\n' + 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIB' + 'y'.repeat(80) + '\n' + '-----END PRIVATE KEY-----\n';

        const sftpInstance = {
          ...buildInstance({ connectorId: SFTP_CONNECTOR_ID }),
          authType: ConnectorAuthTypeENUM.SFTP,
          metadata: {
            host: 'sftp.example.com',
            port: 22,
            username: 'svc_user',
            authMode: 'password',
          },
          secretRefId: SECRET_REF_ID,
        };
        const { svc, instanceWrite, secretRefService } = build([sftpInstance], [buildSftpConnector()]);
        // Vault carries both `password` (legacy from password-mode) and a
        // valid `privateKey`; this makes the merged shape valid under the
        // new authMode='ssh_key' so we can observe the full rotate path
        // (resolve → create → save) without separately patching privateKey
        // (which is a vault field and would itself force rotate, obscuring
        // the discriminator-driven behaviour).
        (secretRefService.resolve as jest.Mock).mockResolvedValue(JSON.stringify({ password: 'hunter2', privateKey: VALID_PEM_KEY }));

        await svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { authMode: 'ssh_key' } }, ACTOR);

        // Rotate path fires even though authMode itself is a non-secret select.
        expect(secretRefService.resolve).toHaveBeenCalledTimes(1);
        expect(secretRefService.create).toHaveBeenCalledTimes(1);
        const saved = callArg<ConnectorInstance>(instanceWrite.save);
        expect(saved.secretRefId).toBe(NEW_SECRET_REF_ID);
        expect(saved.secretRefId).not.toBe(SECRET_REF_ID);
      });

      // ─── Issue 2a: validateMetadataPatch rejects unknown keys ──────────────
      it('rejects credsJsonPatch with an unknown field key (BadRequestException)', async () => {
        const adpInstance = buildInstance({
          connectorId: CONNECTOR_ID,
          secretRefId: SECRET_REF_ID,
          metadata: { clientId: 'old-cid' },
        });
        const { svc, secretRefService } = build([adpInstance], [buildConnector()]);

        await expectRejectionResponse(svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { notAField: 'x' } }, ACTOR), { messagePattern: /invalid credsjsonpatch/i, property: 'notAField', constraintKey: 'unknown' });
        // Fast-path: rejection happens before any vault round-trip.
        expect(secretRefService.resolve).not.toHaveBeenCalled();
        expect(secretRefService.create).not.toHaveBeenCalled();
      });

      // ─── Issue 2b: validateMetadataPatch rejects type mismatches ───────────
      it('rejects credsJsonPatch when a number field receives a string (BadRequestException)', async () => {
        // SFTP `port` is declared `type: 'number'` in the schema; supplying a
        // string trips the lightweight primitive-type check in
        // validateMetadataPatch (deeper schema validation runs only on full
        // credsJson rotation).
        const sftpInstance = {
          ...buildInstance({ connectorId: SFTP_CONNECTOR_ID }),
          authType: ConnectorAuthTypeENUM.SFTP,
          metadata: {
            host: 'sftp.example.com',
            port: 22,
            username: 'svc_user',
            authMode: 'password',
          },
          secretRefId: SECRET_REF_ID,
        };
        const { svc, secretRefService } = build([sftpInstance], [buildSftpConnector()]);

        await expectRejectionResponse(svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { port: '22' } }, ACTOR), { messagePattern: /invalid credsjsonpatch/i, property: 'port', constraintKey: 'type' });
        expect(secretRefService.resolve).not.toHaveBeenCalled();
        expect(secretRefService.create).not.toHaveBeenCalled();
      });

      // ─── schema-driven rotate path for Slack (Task 31) ─────────────────────
      //
      // Slack now has a CredentialSchema registered (Task 31), so it follows
      // the schema-driven path like Stripe / S3 / HubSpot. The single
      // `botToken` field is declared `type: 'password'`, which routes to
      // vault and triggers a rotation when patched.
      it('rotates the SecretRef when slack botToken is in the credsJsonPatch (schema-driven)', async () => {
        const slackConnector = buildConnector({
          connectorId: CONNECTOR_ID,
          vendor: 'slack',
          authType: ConnectorAuthTypeENUM.BOT_TOKEN,
          allowedAuthTypes: [ConnectorAuthTypeENUM.BOT_TOKEN],
        });
        const slackInstance = buildInstance({
          connectorId: CONNECTOR_ID,
          secretRefId: SECRET_REF_ID,
          metadata: {},
        });
        const { svc, instanceWrite, secretRefService } = build([slackInstance], [slackConnector]);
        // Vault holds the existing botToken; the patch supplies a new one.
        // The full credsJson must validate against SlackBotTokenCredentialsDTO
        // — botToken must start with `xoxb-` and be reasonably long.
        (secretRefService.resolve as jest.Mock).mockResolvedValue(JSON.stringify({ botToken: 'xoxb-1111111111-2222222222-AbCdEfGhIjKlMnOpQrStUvWx' }));

        await svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { botToken: 'xoxb-9999999999-8888888888-ZyXwVuTsRqPoNmLkJiHgFeDc' } }, ACTOR);

        // Password field → rotate path: existing envelope is resolved, a new
        // SecretRef is created, and the instance row points at the new ref.
        expect(secretRefService.resolve).toHaveBeenCalledTimes(1);
        expect(secretRefService.create).toHaveBeenCalledTimes(1);
        const saved = callArg<ConnectorInstance>(instanceWrite.save);
        expect(saved.secretRefId).toBe(NEW_SECRET_REF_ID);
      });

      // ─── Task 10: fast-path runs per-vendor class-validator decorators ─────
      //
      // Pre-Task-29 the fast-path was safe because schemaless vendors took the
      // rotate path (full DTO validation). Post-Task-29 we have schemas for
      // s3/sftp/generic_http/etc., which routed metadata edits through the
      // fast-path — but only checked schema primitive kind. A user editing
      // `{endpoint: 'not-a-url'}` or `{accessKeyId: 'bad'}` landed invalid data
      // on `instance.metadata` and the failure only surfaced at vendor runtime.
      // These tests pin the upgraded contract: the per-(vendor, authType) DTO's
      // class-validator decorators (`@Matches`, `@IsUrl`, `@Length`) run on the
      // partial patch with `skipMissingProperties: true`.
      describe('class-validator decorators on the partial patch (Task 10)', () => {
        function buildS3FastPathInstance() {
          return {
            ...buildInstance({ connectorId: S3_CONNECTOR_ID }),
            metadata: { accessKeyId: 'AKIA' + 'X'.repeat(16), region: 'us-east-1', bucket: 'old-bucket' },
            secretRefId: SECRET_REF_ID,
          };
        }

        it('S3 PATCH with invalid endpoint URL is rejected (BadRequestException, property=endpoint)', async () => {
          const { svc, secretRefService } = build([buildS3FastPathInstance()], [buildS3Connector()]);
          // S3CredentialsDTO.endpoint uses @IsPublicUrl (not @IsUrl) so the
          // constraint key is 'isPublicUrl'.
          await expectRejectionResponse(svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { endpoint: 'not-a-url' } }, ACTOR), { messagePattern: /invalid credsjsonpatch/i, property: 'endpoint', constraintKey: 'isPublicUrl' });
          // Rejection happens before vault.
          expect(secretRefService.resolve).not.toHaveBeenCalled();
          expect(secretRefService.create).not.toHaveBeenCalled();
        });

        it('S3 PATCH with a valid endpoint URL succeeds (instance.metadata updated)', async () => {
          const { svc, instanceWrite, secretRefService } = build([buildS3FastPathInstance()], [buildS3Connector()]);
          secretRefService.resolve.mockResolvedValue(JSON.stringify({ secretAccessKey: 'x'.repeat(40) }));
          // Another address, so with the secret (D70).
          await svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { endpoint: 'https://minio.example.com', secretAccessKey: 'y'.repeat(40) } }, ACTOR);
          const saved = callArg<ConnectorInstance>(instanceWrite.save);
          expect((saved.metadata as Record<string, unknown>).endpoint).toBe('https://minio.example.com');
        });

        // shared-dto-005-03: S3-compatible stores issue short key ids, and the DTO's
        // length floor depends on `endpoint`, which a patch of the key alone omits.
        it('S3 PATCH of a short accessKeyId is judged against the stored custom endpoint', async () => {
          const instance = buildS3FastPathInstance();
          instance.metadata = { ...instance.metadata, endpoint: 'https://minio.example.com' } as typeof instance.metadata;
          const { svc, instanceWrite } = build([instance], [buildS3Connector()]);
          await svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { accessKeyId: 'minioadmin' } }, ACTOR);
          expect(callArg<ConnectorInstance>(instanceWrite.save).metadata).toMatchObject({ accessKeyId: 'minioadmin' });
        });

        it('S3 PATCH that clears the endpoint judges a new accessKeyId by the AWS floor', async () => {
          const instance = buildS3FastPathInstance();
          instance.metadata = { ...instance.metadata, endpoint: 'https://minio.example.com' } as typeof instance.metadata;
          const { svc } = build([instance], [buildS3Connector()]);
          await expectRejectionResponse(svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { accessKeyId: 'minioadmin', endpoint: '' } }, ACTOR), { property: 'accessKeyId' });
        });

        it('does not blame a patch for a stored field that no longer passes its format', async () => {
          const instance = buildS3FastPathInstance();
          instance.metadata = { ...instance.metadata, bucket: 'Legacy_Bucket' };
          const { svc, instanceWrite } = build([instance], [buildS3Connector()]);
          await svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { region: 'eu-west-1' } }, ACTOR);
          expect(instanceWrite.save).toHaveBeenCalled();
        });

        it('S3 PATCH with bad accessKeyId format is rejected (isS3AccessKeyId constraint)', async () => {
          const { svc } = build([buildS3FastPathInstance()], [buildS3Connector()]);
          // shared-dto validates accessKeyId with the custom IsS3AccessKeyId constraint
          // (^[A-Za-z0-9]{min,128}$) rather than @Matches — lowercase is accepted so
          // S3-compatible endpoints work. 'bad' is still rejected on length.
          await expectRejectionResponse(svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { accessKeyId: 'bad' } }, ACTOR), { messagePattern: /invalid credsjsonpatch/i, property: 'accessKeyId', constraintKey: 'isS3AccessKeyId' });
        });

        it('S3 PATCH with a valid accessKeyId succeeds', async () => {
          const { svc, instanceWrite } = build([buildS3FastPathInstance()], [buildS3Connector()]);
          await svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { accessKeyId: 'AKIAIOSFODNN7EXAMPLE' } }, ACTOR);
          const saved = callArg<ConnectorInstance>(instanceWrite.save);
          expect((saved.metadata as Record<string, unknown>).accessKeyId).toBe('AKIAIOSFODNN7EXAMPLE');
        });

        it('S3 PATCH with bad bucket name is rejected (uppercase + underscore fails @Matches)', async () => {
          const { svc } = build([buildS3FastPathInstance()], [buildS3Connector()]);
          await expectRejectionResponse(svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { bucket: 'Invalid_Bucket' } }, ACTOR), { property: 'bucket', constraintKey: 'matches' });
        });

        it('S3 PATCH with bad region (uppercase) is rejected by @Matches', async () => {
          const { svc } = build([buildS3FastPathInstance()], [buildS3Connector()]);
          await expectRejectionResponse(svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { region: 'US-EAST-1' } }, ACTOR), { property: 'region', constraintKey: 'matches' });
        });

        it('generic_http API_KEY PATCH with bad header name is rejected (RFC-7230 token)', async () => {
          // Multi-auth generic_http: instance carries authType=API_KEY so
          // resolveEffectiveAuthType picks the per-mode DTO. `headerName` is
          // type:'text' in the schema (non-vault, non-discriminator) so a patch
          // on it alone takes the fast path. The DTO's @Matches rejects spaces.
          const ghInstance = buildInstance({
            connectorId: GENERIC_HTTP_CONNECTOR_ID,
            authType: ConnectorAuthTypeENUM.API_KEY,
            metadata: { headerName: 'X-API-Key' },
            secretRefId: SECRET_REF_ID,
          });
          const { svc } = build([ghInstance], [buildGenericHttpConnector()]);
          await expectRejectionResponse(svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { headerName: 'has space' } }, ACTOR), { property: 'headerName', constraintKey: 'matches' });
        });

        it('generic_http OAUTH2 PATCH with non-https tokenUrl is rejected (@IsPublicUrl protocols=https)', async () => {
          // GenericHttpOAuth2ClientCredentialsCredentialsDTO declares tokenUrl
          // with @IsPublicUrl({ protocols: ['https'] }) (not @IsUrl).
          // A http:// URL trips the gate even though it parses as a URL.
          // The constraint key emitted by @IsPublicUrl is 'isPublicUrl'.
          const ghInstance = buildInstance({
            connectorId: GENERIC_HTTP_CONNECTOR_ID,
            authType: ConnectorAuthTypeENUM.OAUTH2_CLIENT_CREDENTIALS,
            metadata: { tokenUrl: 'https://auth.example.com/oauth/token' },
            secretRefId: SECRET_REF_ID,
          });
          const { svc } = build([ghInstance], [buildGenericHttpConnector()]);
          await expectRejectionResponse(svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { tokenUrl: 'http://insecure.example.com' } }, ACTOR), { property: 'tokenUrl', constraintKey: 'isPublicUrl' });
        });

        // CONNSAVE-SSRF: the fast-path patch runs no host guard at all — the
        // DNS-resolving guard moved to egress and T8 removed the DTO-layer
        // `@IsPublicHost`. Both a privately-RESOLVING DNS name and a literal
        // private IP now persist; egress rejects them at resolve time.
        describe('SFTP fast-path patch runs no host guard', () => {
          beforeEach(() => {
            jest.clearAllMocks();
            assertPublicUrlAsync.mockResolvedValue(undefined);
          });

          it('SFTP PATCH with a hostname that only RESOLVES privately now persists (guard moved to egress)', async () => {
            assertPublicUrlAsync.mockRejectedValue(new Error('host not allowed'));
            const sftpInstance = {
              ...buildInstance({ connectorId: SFTP_CONNECTOR_ID }),
              authType: ConnectorAuthTypeENUM.SFTP,
              metadata: { host: 'sftp.example.com', port: 22, username: 'svc_user', authMode: 'password' },
              secretRefId: SECRET_REF_ID,
            };
            const { svc, instanceWrite } = build([sftpInstance], [buildSftpConnector()]);
            await svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { host: 'internal-rebind.example.com' } }, ACTOR);
            const saved = callArg<ConnectorInstance>(instanceWrite.save);
            expect((saved.metadata as Record<string, unknown>).host).toBe('internal-rebind.example.com');
          });

          it('SFTP PATCH with a LITERAL private IP now persists (T8 removed the DTO @IsPublicHost)', async () => {
            const sftpInstance = {
              ...buildInstance({ connectorId: SFTP_CONNECTOR_ID }),
              authType: ConnectorAuthTypeENUM.SFTP,
              metadata: { host: 'sftp.example.com', port: 22, username: 'svc_user', authMode: 'password' },
              secretRefId: SECRET_REF_ID,
            };
            const { svc, instanceWrite, secretRefService, ssrfGuard } = build([sftpInstance], [buildSftpConnector()]);
            const guardSpy = jest.spyOn(ssrfGuard, 'enforceSchemaRegisteredUrlSsrfGuard');
            secretRefService.resolve.mockResolvedValue(JSON.stringify({ password: 'old' }));
            // Another address, so with the secret (D70).
            await svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { host: '10.0.0.5', password: 'new' } }, ACTOR);
            const saved = callArg<ConnectorInstance>(instanceWrite.save);
            expect((saved.metadata as Record<string, unknown>).host).toBe('10.0.0.5');
            expect(guardSpy).not.toHaveBeenCalled();
          });

          it('SFTP PATCH with public host succeeds when assertPublicUrlAsync resolves', async () => {
            const sftpInstance = {
              ...buildInstance({ connectorId: SFTP_CONNECTOR_ID }),
              authType: ConnectorAuthTypeENUM.SFTP,
              metadata: { host: 'sftp.old.example.com', port: 22, username: 'svc_user', authMode: 'password' },
              secretRefId: SECRET_REF_ID,
            };
            const { svc, instanceWrite } = build([sftpInstance], [buildSftpConnector()]);
            await svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { host: 'sftp.example.com' } }, ACTOR);
            const saved = callArg<ConnectorInstance>(instanceWrite.save);
            expect((saved.metadata as Record<string, unknown>).host).toBe('sftp.example.com');
          });
        });
      });
    });

    describe('credsJsonPatch — rotate path (secrets in patch)', () => {
      // Valid PEM literals reused across rotate-path tests to satisfy the
      // AdpMTLSOAuth2CredentialsDTO @Matches regex on the merged credsJson.
      const VALID_PEM_CERT = '-----BEGIN CERTIFICATE-----\n' + 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA' + 'x'.repeat(80) + '\n' + '-----END CERTIFICATE-----\n';
      const VALID_PEM_KEY = '-----BEGIN PRIVATE KEY-----\n' + 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIB' + 'y'.repeat(80) + '\n' + '-----END PRIVATE KEY-----\n';

      it('rotates the SecretRef when a password field is in the patch', async () => {
        const adpInstance = buildInstance({
          connectorId: CONNECTOR_ID,
          secretRefId: SECRET_REF_ID,
          metadata: { clientId: 'cid-1' },
        });
        const { svc, instanceWrite, secretRefService } = build([adpInstance], [buildConnector()]);
        (secretRefService.resolve as jest.Mock).mockResolvedValue(
          JSON.stringify({
            clientSecret: 'old-shh',
            certificatePem: VALID_PEM_CERT,
            privateKeyPem: VALID_PEM_KEY,
          }),
        );

        await svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { clientSecret: 'new-shh' } }, ACTOR);

        // Rotated: a new SecretRef was created and the row points at it.
        expect(secretRefService.create).toHaveBeenCalledTimes(1);
        const saved = callArg<ConnectorInstance>(instanceWrite.save);
        expect(saved.secretRefId).toBe(NEW_SECRET_REF_ID);
        expect(saved.secretRefId).not.toBe(SECRET_REF_ID);
      });

      it('leaves the instance pointing at the new SecretRef even if soft-delete of the old ref throws', async () => {
        const adpInstance = buildInstance({
          connectorId: CONNECTOR_ID,
          secretRefId: SECRET_REF_ID,
          metadata: { clientId: 'cid-1' },
        });
        const { svc, instanceWrite, secretRefService } = build([adpInstance], [buildConnector()]);
        (secretRefService.resolve as jest.Mock).mockResolvedValue(
          JSON.stringify({
            clientSecret: 'old-shh',
            certificatePem: VALID_PEM_CERT,
            privateKeyPem: VALID_PEM_KEY,
          }),
        );
        (secretRefService.softDelete as jest.Mock).mockRejectedValueOnce(new Error('boom'));

        await svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { clientSecret: 'new-shh' } }, ACTOR);

        // Row was saved with the new secretRefId; old-ref soft-delete failure is
        // logged and swallowed (the new ref is already live).
        const saved = callArg<ConnectorInstance>(instanceWrite.save);
        expect(saved.secretRefId).toBe(NEW_SECRET_REF_ID);
        expect(secretRefService.softDelete).toHaveBeenCalledTimes(1);

        // The new envelope carries the patched secret.
        const createCall = callArg<{ value: string }>(secretRefService.create, 1);
        const written = JSON.parse(createCall.value) as Record<string, unknown>;
        expect(written).toMatchObject({ clientSecret: 'new-shh' });
      });

      it('Vault 404 on credsJsonPatch path: treats existing vault as empty so caller can restore credentials', async () => {
        // Regression guard: PATCH with a vault-field patch should succeed even when
        // Vault 404s. Treats the existing vault as empty so the patch fully repopulates
        // the secret instead of blocking the re-save with 500.
        const adpInstance = buildInstance({
          connectorId: CONNECTOR_ID,
          secretRefId: SECRET_REF_ID,
          metadata: { clientId: 'old-cid' },
        });
        const { svc, secretRefService } = build([adpInstance], [buildConnector()]);
        (secretRefService.resolve as jest.Mock).mockRejectedValueOnce(new VaultOperationError('Vault READ failed (404)', 404));

        await expect(svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { clientSecret: 'new-secret', certificatePem: VALID_PEM_CERT, privateKeyPem: VALID_PEM_KEY } }, ACTOR)).resolves.toBeDefined();
      });

      it.each(VAULT_REFUSALS)('answers 503 when Vault refuses to read on the credsJsonPatch path: %s', async (_label, vaultErr) => {
        const adpInstance = buildInstance({
          connectorId: CONNECTOR_ID,
          secretRefId: SECRET_REF_ID,
          metadata: { clientId: 'old-cid' },
        });
        const { svc, secretRefService } = build([adpInstance], [buildConnector()]);
        (secretRefService.resolve as jest.Mock).mockRejectedValueOnce(vaultErr);

        await expect(svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { clientSecret: 'new-secret', certificatePem: VALID_PEM_CERT, privateKeyPem: VALID_PEM_KEY } }, ACTOR)).rejects.toMatchObject(CREDENTIALS_503('CREDENTIALS_UNREADABLE'));
      });

      it.each(VAULT_REFUSALS)('answers 503 when Vault refuses to write, and saves nothing: %s', async (_label, vaultErr) => {
        const adpInstance = buildInstance({ connectorId: CONNECTOR_ID, secretRefId: SECRET_REF_ID, metadata: { clientId: 'old-cid' } });
        const { svc, secretRefService, instanceWrite } = build([adpInstance], [buildConnector()]);
        (secretRefService.resolve as jest.Mock).mockResolvedValue(JSON.stringify({ clientSecret: 'old', certificatePem: VALID_PEM_CERT, privateKeyPem: VALID_PEM_KEY }));
        (secretRefService.create as jest.Mock).mockRejectedValueOnce(vaultErr);

        await expect(svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { clientSecret: 'new-secret' } }, ACTOR)).rejects.toMatchObject(CREDENTIALS_503('CREDENTIALS_NOT_STORED'));
        expect(instanceWrite.save).not.toHaveBeenCalled();
        expect(secretRefService.softDelete).not.toHaveBeenCalled();
      });

      it('says what is still to enter when the secret is missing (svc-994-01)', async () => {
        const adpInstance = buildInstance({ connectorId: CONNECTOR_ID, secretRefId: SECRET_REF_ID, metadata: { clientId: 'old-cid' } });
        const { svc, secretRefService } = build([adpInstance], [buildConnector()]);
        (secretRefService.resolve as jest.Mock).mockRejectedValueOnce(new NotFoundException('SecretRef not found'));
        await expect(svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { clientSecret: 'new-secret' } }, ACTOR)).rejects.toMatchObject({ status: 400 });
      });

      it('passes on a locked vault, which a retry does not solve', async () => {
        const cause = new ConflictException('VAULT_LOCKED');
        const adpInstance = buildInstance({ connectorId: CONNECTOR_ID, secretRefId: SECRET_REF_ID, metadata: { clientId: 'old-cid' } });
        const { svc, secretRefService } = build([adpInstance], [buildConnector()]);
        (secretRefService.resolve as jest.Mock).mockRejectedValueOnce(cause);
        await expect(svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { clientSecret: 'new-secret' } }, ACTOR)).rejects.toBe(cause);
      });
    });

    // ─── 2026-08-12-numfieldremov-1-1: the field-removal contract ─────────────
    //
    // A credsJsonPatch is a partial overlay, so an absent key means "leave
    // alone" — clearing a stored field needs its own wire expression. Both
    // `''` (what the credential modal ships, since it holds every field as a
    // string) and `null` (the honest JSON form) mean "clear this field", for
    // EVERY schema field type, and the merge DELETES the key rather than
    // storing a normalised empty value.
    //
    // The reported gap was number-typed fields: `''` failed their primitive
    // check and `null` 400'd everywhere, so `sftp.port` / `redis-streams.db`
    // had no removal expression at all and the modal's deletion was silently
    // dropped. Deleting rather than storing `''` is what makes the fix safe:
    // `materialiseRedisConnection` does `parseInt(String(db))`, so a stored
    // `db: ''` would throw at RESOLVE time on every run of every flow using
    // the instance.
    describe('credsJsonPatch — clearing a field (removal contract)', () => {
      function sftpInstanceWith(metadata: Record<string, unknown>): ConnectorInstance {
        return {
          ...buildInstance({ connectorId: SFTP_CONNECTOR_ID }),
          authType: ConnectorAuthTypeENUM.SFTP,
          metadata,
          secretRefId: SECRET_REF_ID,
        };
      }

      function redisInstanceWith(metadata: Record<string, unknown>): ConnectorInstance {
        return {
          ...buildInstance({ connectorId: REDIS_CONNECTOR_ID }),
          authType: ConnectorAuthTypeENUM.REDIS_CONNECTION,
          metadata,
          secretRefId: SECRET_REF_ID,
        };
      }

      function savedMetadata(instanceWrite: MockRepo<ConnectorInstance>): Record<string, unknown> {
        return callArg<ConnectorInstance>(instanceWrite.save).metadata as Record<string, unknown>;
      }

      describe('fast path (non-secret fields)', () => {
        it("clears an OPTIONAL number field sent as '' (sftp port)", async () => {
          const { svc, instanceWrite } = build([sftpInstanceWith({ host: 'sftp.example.com', port: 2222, username: 'svc_user', authMode: 'password' })], [buildSftpConnector()]);

          await svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { port: '' } }, ACTOR);

          const metadata = savedMetadata(instanceWrite);
          expect(Object.prototype.hasOwnProperty.call(metadata, 'port')).toBe(false);
          expect(metadata).toEqual({ host: 'sftp.example.com', username: 'svc_user', authMode: 'password' });
        });

        it('clears an OPTIONAL number field sent as null (redis db)', async () => {
          const { svc, instanceWrite } = build([redisInstanceWith({ host: 'redis.example.com', port: 6379, db: 7 })], [buildRedisConnector()]);

          await svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { db: null } }, ACTOR);

          expect(Object.prototype.hasOwnProperty.call(savedMetadata(instanceWrite), 'db')).toBe(false);
        });

        it('rejects clearing a REQUIRED number field (redis port)', async () => {
          const { svc, instanceWrite } = build([redisInstanceWith({ host: 'redis.example.com', port: 6379, db: 0 })], [buildRedisConnector()]);

          await expectRejectionResponse(svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { port: '' } }, ACTOR), { messagePattern: /invalid credsjsonpatch/i, property: 'port', constraintKey: 'required' });
          expect(instanceWrite.save).not.toHaveBeenCalled();
        });

        it("clears an OPTIONAL text field by DELETING the key, not by storing '' (sftp hostKeyFingerprint)", async () => {
          // Storing '' would round-trip as a value: the resolver's
          // `typeof merged.hostKeyFingerprint === 'string'` test would keep
          // handing the runner an empty pin instead of null.
          const { svc, instanceWrite } = build([sftpInstanceWith({ host: 'sftp.example.com', username: 'svc_user', authMode: 'password', hostKeyFingerprint: 'SHA256:abc' })], [buildSftpConnector()]);

          await svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { hostKeyFingerprint: '' } }, ACTOR);

          const metadata = savedMetadata(instanceWrite);
          expect(Object.prototype.hasOwnProperty.call(metadata, 'hostKeyFingerprint')).toBe(false);
        });

        it('rejects clearing a REQUIRED text field (sftp host)', async () => {
          const { svc, instanceWrite } = build([sftpInstanceWith({ host: 'sftp.example.com', username: 'svc_user', authMode: 'password' })], [buildSftpConnector()]);

          await expectRejectionResponse(svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { host: '' } }, ACTOR), { property: 'host', constraintKey: 'required' });
          expect(instanceWrite.save).not.toHaveBeenCalled();
        });

        it('clears an OPTIONAL select field (redis ssl)', async () => {
          const { svc, instanceWrite } = build([redisInstanceWith({ host: 'redis.example.com', port: 6379, ssl: 'true' })], [buildRedisConnector()]);

          await svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { ssl: '' } }, ACTOR);

          expect(Object.prototype.hasOwnProperty.call(savedMetadata(instanceWrite), 'ssl')).toBe(false);
        });

        it('clears an OPTIONAL url field whose requiredWhen condition does NOT hold (generic_http tokenUrl on a BEARER instance)', async () => {
          // Leftover from a previous OAuth2 configuration: the field is
          // conditionally required, but not in the mode this instance is in.
          const httpInstance = {
            ...buildInstance({ connectorId: GENERIC_HTTP_CONNECTOR_ID }),
            authType: ConnectorAuthTypeENUM.BEARER,
            metadata: { authType: 'BEARER', tokenUrl: 'https://old.example.com/oauth/token' },
            secretRefId: SECRET_REF_ID,
          } as ConnectorInstance;
          const { svc, instanceWrite } = build([httpInstance], [buildGenericHttpConnector()]);

          await svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { tokenUrl: '' } }, ACTOR);

          expect(Object.prototype.hasOwnProperty.call(savedMetadata(instanceWrite), 'tokenUrl')).toBe(false);
        });

        it('rejects clearing a url field whose requiredWhen condition DOES hold (generic_http tokenUrl in OAuth2 mode)', async () => {
          const httpInstance = {
            ...buildInstance({ connectorId: GENERIC_HTTP_CONNECTOR_ID }),
            authType: ConnectorAuthTypeENUM.OAUTH2_CLIENT_CREDENTIALS,
            metadata: { authType: 'OAUTH2_CLIENT_CREDENTIALS', clientId: 'cid', tokenUrl: 'https://idp.example.com/oauth/token' },
            secretRefId: SECRET_REF_ID,
          } as ConnectorInstance;
          const { svc, instanceWrite } = build([httpInstance], [buildGenericHttpConnector()]);

          await expectRejectionResponse(svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { tokenUrl: '' } }, ACTOR), { property: 'tokenUrl', constraintKey: 'required' });
          expect(instanceWrite.save).not.toHaveBeenCalled();
        });

        it('reports a rejected removal ALONGSIDE the other patch errors in one 400', async () => {
          const { svc } = build([sftpInstanceWith({ host: 'sftp.example.com', username: 'svc_user', authMode: 'password' })], [buildSftpConnector()]);

          const err = (await svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { host: '', notAField: 'x' } }, ACTOR).then(
            () => {
              throw new Error('expected rejection');
            },
            (e: unknown) => e,
          )) as { response?: { errors?: Array<{ property?: string }> } };
          expect(err.response?.errors?.map((e) => e.property).sort()).toEqual(['host', 'notAField']);
        });

        it('a repeat clear is a no-op — proof the key was deleted rather than stored empty', async () => {
          // If the first clear had stored `port: ''`, the second identical
          // patch would still compare unequal (stored '' vs deleted) and save
          // again. The no-op short-circuit only fires when the merge is a
          // true fixpoint.
          const { svc, instanceWrite, events } = build([sftpInstanceWith({ host: 'sftp.example.com', username: 'svc_user', authMode: 'password' })], [buildSftpConnector()]);

          await svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { port: '' } }, ACTOR);

          expect(instanceWrite.save).not.toHaveBeenCalled();
          expect(events.emit).not.toHaveBeenCalledWith('connector_instance.updated', expect.anything());
        });

        it('still rejects a wrong-typed (non-sentinel) value on a number field', async () => {
          // Negative control: widening the number check for the sentinel must
          // not widen it for '22'.
          const { svc } = build([sftpInstanceWith({ host: 'sftp.example.com', port: 22, username: 'svc_user', authMode: 'password' })], [buildSftpConnector()]);

          await expectRejectionResponse(svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { port: '22' } }, ACTOR), { property: 'port', constraintKey: 'type' });
        });
      });

      describe('vaultless NONE-mode arm', () => {
        it('rejects clearing a required field (ollama baseUrl)', async () => {
          const ollamaInstance = {
            ...buildInstance({ connectorId: OLLAMA_CONNECTOR_ID }),
            authType: ConnectorAuthTypeENUM.OLLAMA_CONNECTION,
            metadata: { baseUrl: 'https://ollama.example.com' },
            secretRefId: null,
          } as ConnectorInstance;
          const { svc, instanceWrite } = build([ollamaInstance], [buildOllamaConnector()]);

          await expectRejectionResponse(svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { baseUrl: '' } }, ACTOR), { property: 'baseUrl', constraintKey: 'required' });
          expect(instanceWrite.save).not.toHaveBeenCalled();
        });

        it('credsJson replaces the stored address (ollama baseUrl, svc-034-07)', async () => {
          const ollamaInstance = {
            ...buildInstance({ connectorId: OLLAMA_CONNECTOR_ID }),
            authType: ConnectorAuthTypeENUM.OLLAMA_CONNECTION,
            metadata: { baseUrl: 'https://old.example.com', note: 'kept' },
            secretRefId: null,
          } as ConnectorInstance;
          const { svc, instanceWrite } = build([ollamaInstance], [buildOllamaConnector()]);

          await svc.update(ORG_A, INSTANCE_ID, { credsJson: { baseUrl: 'https://new.example.com' } }, ACTOR);

          expect(savedMetadata(instanceWrite)).toMatchObject({ baseUrl: 'https://new.example.com', note: 'kept' });
        });

        it('clears a stale optional field (generic_http NONE mode)', async () => {
          const httpInstance = {
            ...buildInstance({ connectorId: GENERIC_HTTP_CONNECTOR_ID }),
            authType: ConnectorAuthTypeENUM.NONE,
            metadata: { authType: 'NONE', headerName: 'X-Old-Key' },
            secretRefId: null,
          } as ConnectorInstance;
          const { svc, instanceWrite } = build([httpInstance], [buildGenericHttpConnector()]);

          await svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { headerName: '' } }, ACTOR);

          expect(Object.prototype.hasOwnProperty.call(savedMetadata(instanceWrite), 'headerName')).toBe(false);
        });
      });

      describe('rotate arm (secret-typed / discriminator fields)', () => {
        it('clearing an OPTIONAL vault field writes a new envelope without the key (redis caCert)', async () => {
          const { svc, secretRefService } = build([redisInstanceWith({ host: 'redis.example.com', port: 6379 })], [buildRedisConnector()]);
          (secretRefService.resolve as jest.Mock).mockResolvedValue(JSON.stringify({ password: 'hunter2', caCert: '-----BEGIN CERTIFICATE-----\nstale\n-----END CERTIFICATE-----\n' }));

          await svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { caCert: '' } }, ACTOR);

          const created = callArg<{ value: string }>(secretRefService.create, 1);
          const envelope = JSON.parse(created.value) as Record<string, unknown>;
          expect(Object.prototype.hasOwnProperty.call(envelope, 'caCert')).toBe(false);
          expect(envelope.password).toBe('hunter2');
        });

        it('rejects clearing a vault field that is conditionally required (sftp privateKey in ssh_key mode)', async () => {
          const { svc, secretRefService } = build([sftpInstanceWith({ host: 'sftp.example.com', username: 'svc_user', authMode: 'ssh_key' })], [buildSftpConnector()]);
          (secretRefService.resolve as jest.Mock).mockResolvedValue(JSON.stringify({ privateKey: '-----BEGIN PRIVATE KEY-----\nkey\n-----END PRIVATE KEY-----\n' }));

          await expectRejectionResponse(svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { privateKey: '' } }, ACTOR), { property: 'privateKey', constraintKey: 'required' });
          expect(secretRefService.create).not.toHaveBeenCalled();
        });
      });

      describe('testInstance', () => {
        it('probes with the field cleared rather than with the stale stored value', async () => {
          const { svc, secretRefService, connectorRegistry } = build([redisInstanceWith({ host: 'redis.example.com', port: 6379, db: 7 })], [buildRedisConnector()]);
          (secretRefService.resolve as jest.Mock).mockResolvedValue(JSON.stringify({ password: 'hunter2' }));
          const runSpy = jest.spyOn(connectorRegistry, 'validateAndRun').mockResolvedValue({ status: CredentialTestStatusENUM.VERIFIED, durationMs: 1 });

          await svc.testInstance(ORG_A, INSTANCE_ID, { db: '' });

          const probed = callArg<Record<string, unknown>>(runSpy as unknown as jest.Mock, 1);
          expect(Object.prototype.hasOwnProperty.call(probed, 'db')).toBe(false);
        });
      });
    });
  });

  // ─── update — rotation transactional safety (regression: UQ collision) ─────
  //
  // Latent svc-framework bug uncovered while smoke-testing Stripe:
  // ConnectorInstanceService.update() used to create a new SecretRef BEFORE
  // soft-deleting the old one. Both rows shared the deterministic name
  // `connector-instance:<instance.name>`. The partial unique index
  // UQ_secret_refs_org_name (WHERE isActive=true) only permits ONE active row
  // per (orgId, name) — so the second consecutive credsJson save would
  // collide: "duplicate key value violates unique constraint".
  //
  // Fix: wrap markInactive(oldRef) + secretRefService.create(newRef) +
  // instance save in a single dataSource.transaction. The old ref flips to
  // isActive=false in the SAME txn the new ref is INSERTed, so the partial
  // unique index only ever sees one active row at a time.
  //
  // This block proves the fix:
  //   1. secretRefService.create is wired to simulate the partial unique
  //      constraint — if it sees an existing active (orgId, name) row at
  //      em.save time, it throws QueryFailedError like Postgres would.
  //   2. The harness tracks (orgId, name) active-ness via the markInactive
  //      mock so the txn ordering matters.
  //   3. Tests assert that 2+ consecutive credsJson saves succeed.
  describe('update — rotation transactional safety (UQ collision regression)', () => {
    // Build a stateful secretRefService.create + markInactive pair that
    // models the partial unique index. The simulated store is a Set of
    // currently-active `${orgId}::${name}` keys. create() throws if the key
    // is already present (the unique-index collision); markInactive() removes
    // it (the txn's first step in the rotation path).
    function buildUqAwareHarness() {
      const activeKeys = new Set<string>();
      let nextRefIdSeq = 1;
      // Pre-seed: the initial instance points at SECRET_REF_ID with name
      // `connector-instance:<instance.name>` already active. Tests below
      // build a Slack instance with name 'Production ADP' (the buildInstance
      // default), so seed that key.
      activeKeys.add(`${ORG_A}::connector-instance:Production ADP`);

      const slackConnector = buildConnector({
        connectorId: CONNECTOR_ID,
        vendor: 'slack',
        authType: ConnectorAuthTypeENUM.BOT_TOKEN,
        allowedAuthTypes: [ConnectorAuthTypeENUM.BOT_TOKEN],
      });
      const slackInstance = buildInstance({
        connectorId: CONNECTOR_ID,
        secretRefId: SECRET_REF_ID,
        metadata: {},
        name: 'Production ADP',
      });

      const h = build([slackInstance], [slackConnector]);

      // create: emulates Postgres partial unique index. If the (orgId, name)
      // key is already active, throw a QueryFailedError-shaped error. Else
      // mint a new secretRefId, register it active, and return the row.
      h.secretRefService.create.mockImplementation((orgId: string, dto: { name: string }) => {
        const key = `${orgId}::${dto.name}`;
        if (activeKeys.has(key)) {
          const err = new Error(`duplicate key value violates unique constraint "UQ_secret_refs_org_name"`);
          (err as { code?: string; constraint?: string }).code = '23505';
          (err as { code?: string; constraint?: string }).constraint = 'UQ_secret_refs_org_name';
          return Promise.reject(err);
        }
        activeKeys.add(key);
        const newRefId = `00000000-0000-0000-0000-${String(nextRefIdSeq++).padStart(12, '0')}`;
        return Promise.resolve(buildSecretRefRow({ secretRefId: newRefId, name: dto.name }));
      });

      // markInactive: drop the (orgId, name) key from the active set. The
      // production implementation looks up the row by secretRefId; the test
      // harness doesn't track id→name, so we drop the key the instance was
      // bound to BEFORE this call. The instance's secretRefId is the
      // pre-flip-old; the slackInstance still carries it on the in-memory
      // object at this point. Read the instance's current name (it may have
      // been renamed by the update dto).
      h.secretRefService.markInactive.mockImplementation((_em: unknown, orgId: string) => {
        // Drop ANY key matching this org's `connector-instance:<instance.name>`
        // — there's only one such instance per test. The key was either
        // seeded (first rotation) or added by a previous create() call
        // (subsequent rotations).
        const key = `${orgId}::connector-instance:${slackInstance.name}`;
        if (!activeKeys.has(key)) {
          // Mirror what NotFoundException would do in production —
          // markInactive throws when the row isn't found.
          return Promise.reject(new Error(`SecretRef not found in org ${orgId} (markInactive)`));
        }
        activeKeys.delete(key);
        return Promise.resolve();
      });

      // softDelete is mocked at the service boundary; in production it'd
      // hit Vault + (optionally) hard-remove the inactive row. The active
      // key was already dropped by markInactive inside the txn so there's
      // nothing left to do — resolve cleanly.
      h.secretRefService.softDelete.mockResolvedValue({ hardDeleted: true });

      // Vault `resolve` for any rotate-path patches (the rotate arm of
      // credsJsonPatch decrypts the existing envelope before applying patch).
      // The bot-token rotation test uses credsJson (full envelope) so resolve
      // never fires for those — but keep a sane default.
      h.secretRefService.resolve.mockResolvedValue(JSON.stringify({ botToken: 'xoxb-existing-bot-token' }));

      return { ...h, activeKeys, getCurrentInstanceName: () => slackInstance.name };
    }

    it('first and second consecutive credsJson save both succeed without a UQ collision', async () => {
      const { svc, secretRefService, instanceWrite, activeKeys } = buildUqAwareHarness();

      // First save: rotates from the seeded SECRET_REF_ID to a new one.
      await svc.update(ORG_A, INSTANCE_ID, { credsJson: { botToken: 'xoxb-1111111111-2222222222-AAAAAAAAAAAAAAAAAAAAAAAA' } }, ACTOR);
      // After save 1: exactly one active row for the deterministic name.
      expect(activeKeys.size).toBe(1);
      expect([...activeKeys][0]).toBe(`${ORG_A}::connector-instance:Production ADP`);

      // Second save: pre-fix this would have thrown the unique-constraint
      // duplicate-key error because the old ref was still active when the
      // new INSERT landed.
      await svc.update(ORG_A, INSTANCE_ID, { credsJson: { botToken: 'xoxb-3333333333-4444444444-BBBBBBBBBBBBBBBBBBBBBBBB' } }, ACTOR);
      // After save 2: still exactly one active row.
      expect(activeKeys.size).toBe(1);

      // Both saves landed: create was called twice, markInactive was called
      // twice (once per rotation), softDelete post-commit was called twice.
      expect(secretRefService.create).toHaveBeenCalledTimes(2);
      expect(secretRefService.markInactive).toHaveBeenCalledTimes(2);
      expect(secretRefService.softDelete).toHaveBeenCalledTimes(2);

      // The instance row was saved with the second rotation's new ref.
      const lastSaveArg = callArg<ConnectorInstance>(instanceWrite.save, 0, instanceWrite.save.mock.calls.length - 1);
      expect(lastSaveArg.secretRefId).toBe('00000000-0000-0000-0000-000000000002');
    });

    it('third consecutive credsJson save also succeeds (rotation is repeatable)', async () => {
      const { svc, activeKeys, secretRefService } = buildUqAwareHarness();

      for (let i = 1; i <= 3; i++) {
        await svc.update(ORG_A, INSTANCE_ID, { credsJson: { botToken: `xoxb-${i}000000000-${i}000000000-CCCCCCCCCCCCCCCCCCCCCCCC` } }, ACTOR);
        // Exactly one active key after each rotation — the invariant the
        // partial unique index enforces in real Postgres.
        expect(activeKeys.size).toBe(1);
      }
      expect(secretRefService.create).toHaveBeenCalledTimes(3);
      expect(secretRefService.markInactive).toHaveBeenCalledTimes(3);
    });

    it('rolls back: when secretRefService.create throws (vault unreachable), the OLD ref remains active and the instance row is unchanged', async () => {
      const { svc, secretRefService, instanceWrite, activeKeys } = buildUqAwareHarness();

      // Force the next create call to throw — simulates vault unreachable
      // partway through the rotation txn.
      (secretRefService.create as jest.Mock).mockRejectedValueOnce(new Error('VAULT_UNREACHABLE: connection refused'));

      await expect(svc.update(ORG_A, INSTANCE_ID, { credsJson: { botToken: 'xoxb-9999999999-8888888888-ZZZZZZZZZZZZZZZZZZZZZZZZ' } }, ACTOR)).rejects.toThrow(/VAULT_UNREACHABLE/);

      // Old ref's active key is restored after the txn rolls back. In a real
      // Postgres txn the markInactive UPDATE would roll back automatically;
      // the harness emulates this by re-adding the key since our em.update
      // mock doesn't model the rollback. The production code path relies on
      // Postgres txn semantics — this test pins the OBSERVABLE invariant
      // (instance.secretRefId unchanged + create raised) rather than the
      // in-memory active-key book-keeping.
      //
      // We assert directly on the instance row: instanceWrite.save was NEVER
      // called inside the failed txn (em.save(ConnectorInstance, ...) was
      // reached only after create() — which threw before save).
      const ciSaveCalls = (instanceWrite.save as jest.Mock).mock.calls.length;
      expect(ciSaveCalls).toBe(0);

      // softDelete (post-commit vault cleanup) must NOT have fired because
      // the txn failed.
      expect(secretRefService.softDelete).not.toHaveBeenCalled();

      // markInactive WAS called inside the txn (it ran before create) — but
      // a real Postgres txn would have rolled it back. The mock's activeKeys
      // set doesn't model rollback, so we don't assert on it here; the
      // production-relevant invariant is the absence of an instance.save.
      void activeKeys;
    });
  });

  // ─── update — env + lastTest fields ────────────────────────────────────────
  describe('update — env + lastTest fields', () => {
    it('persists environment when provided', async () => {
      const { svc, instanceWrite } = build();
      await svc.update(ORG_A, INSTANCE_ID, { environment: ConnectorEnvironmentENUM.SANDBOX }, ACTOR);
      const saved = callArg<ConnectorInstance>(instanceWrite.save);
      expect(saved.environment).toBe(ConnectorEnvironmentENUM.SANDBOX);
    });

    it('persists lastTestStatus + lastTestedAt when provided', async () => {
      const { svc, instanceWrite } = build();
      const isoNow = '2026-05-17T20:00:00.000Z';
      await svc.update(
        ORG_A,
        INSTANCE_ID,
        {
          lastTestStatus: CredentialTestStatusENUM.VERIFIED,
          lastTestedAt: isoNow,
        },
        ACTOR,
      );
      const saved = callArg<ConnectorInstance>(instanceWrite.save);
      expect(saved.lastTestStatus).toBe(CredentialTestStatusENUM.VERIFIED);
      expect(saved.lastTestedAt).toBeInstanceOf(Date);
      expect((saved.lastTestedAt as Date).toISOString()).toBe(isoNow);
    });

    it('clears lastTestStatus + lastTestedAt when caller passes null', async () => {
      const { svc, instanceWrite } = build([buildInstance({ lastTestStatus: CredentialTestStatusENUM.VERIFIED, lastTestedAt: new Date('2026-05-17T20:00:00.000Z') })]);
      await svc.update(ORG_A, INSTANCE_ID, { lastTestStatus: null, lastTestedAt: null } as unknown as UpdateConnectorInstanceDTO, ACTOR);
      const saved = callArg<ConnectorInstance>(instanceWrite.save);
      expect(saved.lastTestStatus).toBeNull();
      expect(saved.lastTestedAt).toBeNull();
    });

    it('leaves env/lastTest unchanged when caller omits them', async () => {
      const existing = buildInstance({ environment: ConnectorEnvironmentENUM.SANDBOX, lastTestStatus: CredentialTestStatusENUM.FAILED });
      const { svc, instanceWrite } = build([existing]);
      await svc.update(ORG_A, INSTANCE_ID, { name: 'Renamed' }, ACTOR);
      const saved = callArg<ConnectorInstance>(instanceWrite.save);
      expect(saved.environment).toBe(ConnectorEnvironmentENUM.SANDBOX);
      expect(saved.lastTestStatus).toBe(CredentialTestStatusENUM.FAILED);
    });

    it('throws NotFoundException when instance not owned by org', async () => {
      const { svc } = build();
      await expect(svc.update('00000000-0000-0000-0000-000000000999', INSTANCE_ID, { name: 'evil' }, ACTOR)).rejects.toThrow(/not found/i);
    });
  });

  // ─── create — credsJson Vault persistence ─────────────────────────────────
  describe('create — credsJson Vault persistence', () => {
    it('persists S3 credsJson to Vault and metadata to row (schema-driven)', async () => {
      const { svc, instanceWrite, secretRefService } = build([], [buildS3Connector()]);
      instanceWrite.findOne.mockResolvedValue(null);

      const dto: CreateConnectorInstanceDTO = {
        connectorId: S3_CONNECTOR_ID,
        name: 'Prod S3',
        credsJson: {
          accessKeyId: 'AKIA' + 'X'.repeat(16),
          secretAccessKey: 'x'.repeat(40),
          region: 'us-east-1',
          bucket: 'my-data',
        },
        environment: ConnectorEnvironmentENUM.PRODUCTION,
      };

      const result = await svc.create(ORG_A, dto, ACTOR);

      // Schema-driven split: secretAccessKey is the only `type: 'password'`
      // field; accessKeyId / region / bucket are `type: 'text'` and land in
      // metadata. The optional `endpoint` (type: 'url') and any extra fields
      // (e.g. forcePathStyle) would also be metadata.
      expect(secretRefService.create).toHaveBeenCalled();
      expect(callArg<string>(secretRefService.create, 0)).toBe(ORG_A);
      expect(callArg<string>(secretRefService.create, 2)).toBe(ACTOR);
      const createCall = callArg<{ value: string }>(secretRefService.create, 1);
      expect(createCall.value).toContain('secretAccessKey');
      const written = JSON.parse(createCall.value) as Record<string, unknown>;
      expect(written).toEqual({ secretAccessKey: 'x'.repeat(40) });

      // Row was saved with the new secretRefId
      expect(instanceWrite.save).toHaveBeenCalledWith(expect.objectContaining({ secretRefId: NEW_SECRET_REF_ID }));

      // metadata contains accessKeyId, region, and bucket
      const saveArg = callArg<ConnectorInstance>(instanceWrite.save);
      const metadata = saveArg.metadata as Record<string, unknown>;
      expect(metadata?.accessKeyId).toBe('AKIA' + 'X'.repeat(16));
      expect(metadata?.region).toBe('us-east-1');
      expect(metadata?.bucket).toBe('my-data');

      expect(result).toBeDefined();
    });

    it('persists SFTP password to Vault; host/username/authMode/port to metadata (schema-driven)', async () => {
      const { svc, instanceWrite, secretRefService } = build([], [buildSftpConnector()]);
      instanceWrite.findOne.mockResolvedValue(null);

      const dto: CreateConnectorInstanceDTO = {
        connectorId: SFTP_CONNECTOR_ID,
        name: 'Prod SFTP',
        credsJson: {
          host: 'sftp.example.com',
          port: 22,
          username: 'svc',
          authMode: 'password',
          password: 'hunter2',
        },
        environment: ConnectorEnvironmentENUM.PRODUCTION,
      };

      await svc.create(ORG_A, dto, ACTOR);

      // Vault now carries the password only — host/username/authMode/port are
      // non-secret schema fields and live on metadata.
      expect(secretRefService.create).toHaveBeenCalled();
      expect(callArg<string>(secretRefService.create, 0)).toBe(ORG_A);
      expect(callArg<string>(secretRefService.create, 2)).toBe(ACTOR);
      const createCall = callArg<{ value: string }>(secretRefService.create, 1);
      const written = JSON.parse(createCall.value) as Record<string, unknown>;
      expect(written).toEqual({ password: 'hunter2' });

      // Row was saved with the new secretRefId and the non-secret fields on metadata
      expect(instanceWrite.save).toHaveBeenCalledWith(expect.objectContaining({ secretRefId: NEW_SECRET_REF_ID }));
      const saveArg = callArg<ConnectorInstance>(instanceWrite.save);
      expect(saveArg.metadata).toEqual({
        host: 'sftp.example.com',
        port: 22,
        username: 'svc',
        authMode: 'password',
      });
    });

    it('persists SFTP credsJson with ssh_key auth mode — private key in Vault', async () => {
      const { svc, instanceWrite, secretRefService } = build([], [buildSftpConnector()]);
      instanceWrite.findOne.mockResolvedValue(null);

      const dto: CreateConnectorInstanceDTO = {
        connectorId: SFTP_CONNECTOR_ID,
        name: 'SSH SFTP',
        credsJson: {
          host: 'sftp.example.com',
          username: 'svc',
          authMode: 'ssh_key',
          privateKey: '-----BEGIN RSA PRIVATE KEY-----\nABC\n-----END RSA PRIVATE KEY-----',
        },
        environment: ConnectorEnvironmentENUM.PRODUCTION,
      };

      await svc.create(ORG_A, dto, ACTOR);

      const createCall = callArg<{ value: string }>(secretRefService.create, 1);
      const written = JSON.parse(createCall.value) as Record<string, unknown>;
      // ssh_key mode: vault contains exactly the PEM private key. Host /
      // username / authMode (non-secret) live on metadata; passphrase is
      // unset because authMode === 'ssh_key' (not 'ssh_key_with_passphrase').
      expect(written).toEqual({
        privateKey: '-----BEGIN RSA PRIVATE KEY-----\nABC\n-----END RSA PRIVATE KEY-----',
      });
    });

    it('rejects when both credsJson and secretRefId are provided', async () => {
      const { svc, instanceWrite } = build([], [buildS3Connector()]);
      instanceWrite.findOne.mockResolvedValue(null);

      const dto: CreateConnectorInstanceDTO = {
        connectorId: S3_CONNECTOR_ID,
        name: 'Ambiguous',
        secretRefId: SECRET_REF_ID,
        credsJson: {
          accessKeyId: 'AKIA' + 'X'.repeat(16),
          secretAccessKey: 'x'.repeat(40),
          region: 'us-east-1',
          bucket: 'my-data',
        },
        environment: ConnectorEnvironmentENUM.PRODUCTION,
      };

      await expect(svc.create(ORG_A, dto, ACTOR)).rejects.toBeInstanceOf(BadRequestException);
    });

    // Phase 2 Wedge 2: BOT_TOKEN is now fully supported for inline credsJson.
    it('persists BOT_TOKEN credsJson to Vault and returns the instance', async () => {
      const botTokenConnector = buildConnector({
        connectorId: CONNECTOR_ID,
        vendor: 'slack',
        authType: ConnectorAuthTypeENUM.BOT_TOKEN,
      });
      const { svc, instanceWrite, secretRefService } = build([], [botTokenConnector]);
      instanceWrite.findOne.mockResolvedValue(null);

      const dto: CreateConnectorInstanceDTO = {
        connectorId: CONNECTOR_ID,
        name: 'Prod Slack',
        credsJson: { botToken: 'xoxb-1234567890-1234567890-AbCdEfGhIjKlMnOpQrStUvWx' },
        environment: ConnectorEnvironmentENUM.PRODUCTION,
      };

      const result = await svc.create(ORG_A, dto, ACTOR);

      // Vault was written with the full botToken
      expect(secretRefService.create).toHaveBeenCalled();
      expect(callArg<string>(secretRefService.create, 0)).toBe(ORG_A);
      expect(callArg<string>(secretRefService.create, 2)).toBe(ACTOR);
      const createCall = callArg<{ value: string }>(secretRefService.create, 1);
      const written = JSON.parse(createCall.value) as Record<string, unknown>;
      expect(written).toHaveProperty('botToken');

      // Row was saved with the new secretRefId and empty metadata
      expect(instanceWrite.save).toHaveBeenCalledWith(expect.objectContaining({ secretRefId: NEW_SECRET_REF_ID }));
      const saveArg = callArg<ConnectorInstance>(instanceWrite.save);
      expect(saveArg.metadata).toEqual({});

      expect(result).toBeDefined();
    });

    it('rejects invalid BOT_TOKEN botToken (malformed prefix) with BadRequestException on botToken property', async () => {
      // Slack is schema-registered in ConnectorRegistryService. validateCredsViaSchema
      // passes the string type check; the CREDS_FORMAT_DTO_BY_AUTH_TYPE layer then
      // applies SlackBotTokenCredentialsDTO.@Matches(/^xoxb-…/) which rejects a token
      // with the wrong prefix (xoxp- instead of xoxb-).
      const botTokenConnector = buildConnector({
        connectorId: CONNECTOR_ID,
        vendor: 'slack',
        authType: ConnectorAuthTypeENUM.BOT_TOKEN,
      });
      const { svc, instanceWrite } = build([], [botTokenConnector]);
      instanceWrite.findOne.mockResolvedValue(null);

      const dto: CreateConnectorInstanceDTO = {
        connectorId: CONNECTOR_ID,
        name: 'Bad Slack',
        credsJson: { botToken: 'xoxp-1111111111-2222222222-abcdEFGH' },
        environment: ConnectorEnvironmentENUM.PRODUCTION,
      };

      await expectRejectionResponse(svc.create(ORG_A, dto, ACTOR), { messagePattern: /invalid credentials for 'slack'/i, property: 'botToken' });
    });

    it('rejects blank BOT_TOKEN botToken with BadRequestException on botToken property', async () => {
      // Slack is schema-registered. validateCredsViaSchema rejects an empty
      // required field with message "Invalid credentials for 'slack'".
      const botTokenConnector = buildConnector({
        connectorId: CONNECTOR_ID,
        vendor: 'slack',
        authType: ConnectorAuthTypeENUM.BOT_TOKEN,
      });
      const { svc, instanceWrite } = build([], [botTokenConnector]);
      instanceWrite.findOne.mockResolvedValue(null);

      const dto: CreateConnectorInstanceDTO = {
        connectorId: CONNECTOR_ID,
        name: 'Bad Slack',
        credsJson: { botToken: '' },
        environment: ConnectorEnvironmentENUM.PRODUCTION,
      };

      await expectRejectionResponse(svc.create(ORG_A, dto, ACTOR), { messagePattern: /invalid credentials for 'slack'/i, property: 'botToken' });
    });

    // Phase 6 Wedge: API_KEY (generic) is now supported for inline credsJson —
    // Stripe is the first vendor; HubSpot / Pipedrive / Calendly follow.
    it('persists API_KEY credsJson to Vault and returns the instance', async () => {
      const apiKeyConnector = buildConnector({
        connectorId: CONNECTOR_ID,
        vendor: 'stripe',
        authType: ConnectorAuthTypeENUM.API_KEY,
      });
      const { svc, instanceWrite, secretRefService } = build([], [apiKeyConnector]);
      instanceWrite.findOne.mockResolvedValue(null);

      const dto: CreateConnectorInstanceDTO = {
        connectorId: CONNECTOR_ID,
        name: 'Prod Stripe',
        credsJson: { apiKey: 'sk_test_4eC39HqLyjWDarjtT1zdp7dc' },
        environment: ConnectorEnvironmentENUM.PRODUCTION,
      };

      const result = await svc.create(ORG_A, dto, ACTOR);

      expect(secretRefService.create).toHaveBeenCalled();
      expect(callArg<string>(secretRefService.create, 0)).toBe(ORG_A);
      expect(callArg<string>(secretRefService.create, 2)).toBe(ACTOR);
      const createCall = callArg<{ value: string }>(secretRefService.create, 1);
      const written = JSON.parse(createCall.value) as Record<string, unknown>;
      expect(written).toHaveProperty('apiKey', 'sk_test_4eC39HqLyjWDarjtT1zdp7dc');

      expect(instanceWrite.save).toHaveBeenCalledWith(expect.objectContaining({ secretRefId: NEW_SECRET_REF_ID }));
      const saveArg = callArg<ConnectorInstance>(instanceWrite.save);
      expect(saveArg.metadata).toEqual({});

      expect(result).toBeDefined();
    });

    it('rejects blank API_KEY apiKey with BadRequestException on apiKey property', async () => {
      // Stripe is schema-registered. validateCredsViaSchema rejects an empty
      // required field with message "Invalid credentials for 'stripe'".
      const apiKeyConnector = buildConnector({
        connectorId: CONNECTOR_ID,
        vendor: 'stripe',
        authType: ConnectorAuthTypeENUM.API_KEY,
      });
      const { svc, instanceWrite } = build([], [apiKeyConnector]);
      instanceWrite.findOne.mockResolvedValue(null);

      const dto: CreateConnectorInstanceDTO = {
        connectorId: CONNECTOR_ID,
        name: 'Bad Stripe',
        credsJson: { apiKey: '' },
        environment: ConnectorEnvironmentENUM.PRODUCTION,
      };

      await expectRejectionResponse(svc.create(ORG_A, dto, ACTOR), { messagePattern: /invalid credentials for 'stripe'/i, property: 'apiKey' });
    });

    it('rejects API_KEY credsJson with unknown fields (schema unknown-key check)', async () => {
      // Stripe is schema-registered. validateCredsViaSchema rejects any key not
      // declared in the schema with message "Invalid credentials for 'stripe'".
      // The security contract (unknown fields rejected) is the same as
      // forbidNonWhitelisted — only the error message differs from the DTO path.
      const apiKeyConnector = buildConnector({
        connectorId: CONNECTOR_ID,
        vendor: 'stripe',
        authType: ConnectorAuthTypeENUM.API_KEY,
      });
      const { svc, instanceWrite } = build([], [apiKeyConnector]);
      instanceWrite.findOne.mockResolvedValue(null);

      const dto: CreateConnectorInstanceDTO = {
        connectorId: CONNECTOR_ID,
        name: 'Bad Stripe',
        credsJson: { apiKey: 'sk_test_valid', stowaway: 'should-be-rejected' },
        environment: ConnectorEnvironmentENUM.PRODUCTION,
      };

      await expectRejectionResponse(svc.create(ORG_A, dto, ACTOR), { messagePattern: /invalid credentials for 'stripe'/i });
    });

    // Phase 3 Wedge 2: MTLS_OAUTH2 is now fully supported for inline credsJson.
    const VALID_PEM_CERT = '-----BEGIN CERTIFICATE-----\n' + 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA' + 'x'.repeat(80) + '\n' + '-----END CERTIFICATE-----\n';
    const VALID_PEM_KEY = '-----BEGIN PRIVATE KEY-----\n' + 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIB' + 'y'.repeat(80) + '\n' + '-----END PRIVATE KEY-----\n';

    it('persists MTLS_OAUTH2 secrets to Vault; region and clientId to metadata (schema-driven)', async () => {
      // The ADP registered schema (ConnectorRegistryService) declares the fields:
      // region (select), clientId (text), clientSecret (password), certificatePem (pem),
      // privateKeyPem (pem), privateKeyPassphrase (password, optional).
      // tokenUrl is NOT in the ADP schema, so it must not be included in credsJson
      // (validateCredsViaSchema rejects unknown keys). The accepting test for a
      // fixture with tokenUrl is covered by 'accepts MTLS_OAUTH2 without tokenUrl'
      // which already passes.
      const adpConnector = buildConnector({
        connectorId: CONNECTOR_ID,
        vendor: 'adp',
        authType: ConnectorAuthTypeENUM.MTLS_OAUTH2,
      });
      const { svc, instanceWrite, secretRefService } = build([], [adpConnector]);
      instanceWrite.findOne.mockResolvedValue(null);

      const dto: CreateConnectorInstanceDTO = {
        connectorId: CONNECTOR_ID,
        name: 'Prod ADP',
        credsJson: {
          region: 'eu',
          clientId: 'adp-client-id-123',
          clientSecret: 'adp-secret-shhh-abc-def',
          certificatePem: VALID_PEM_CERT,
          privateKeyPem: VALID_PEM_KEY,
        },
        environment: ConnectorEnvironmentENUM.PRODUCTION,
      };

      const result = await svc.create(ORG_A, dto, ACTOR);

      // Vault was written with the 3 sensitive fields only — clientId (type:'text')
      // is declared non-secret by the runner schema and routes to metadata.
      expect(secretRefService.create).toHaveBeenCalled();
      expect(callArg<string>(secretRefService.create, 0)).toBe(ORG_A);
      expect(callArg<string>(secretRefService.create, 2)).toBe(ACTOR);
      const createCall = callArg<{ value: string }>(secretRefService.create, 1);
      const written = JSON.parse(createCall.value) as Record<string, unknown>;
      expect(written).not.toHaveProperty('clientId');
      expect(written).toHaveProperty('clientSecret');
      expect(written).toHaveProperty('certificatePem');
      expect(written).toHaveProperty('privateKeyPem');

      // Row was saved with clientId in metadata (tokenUrl not in ADP schema)
      expect(instanceWrite.save).toHaveBeenCalledWith(expect.objectContaining({ secretRefId: NEW_SECRET_REF_ID }));
      const saveArg = callArg<ConnectorInstance>(instanceWrite.save);
      expect(saveArg.metadata).toEqual({ region: 'eu', clientId: 'adp-client-id-123' });

      expect(result).toBeDefined();
    });

    it('accepts MTLS_OAUTH2 without tokenUrl — metadata carries region and clientId only', async () => {
      const adpConnector = buildConnector({
        connectorId: CONNECTOR_ID,
        vendor: 'adp',
        authType: ConnectorAuthTypeENUM.MTLS_OAUTH2,
      });
      const { svc, instanceWrite } = build([], [adpConnector]);
      instanceWrite.findOne.mockResolvedValue(null);

      const dto: CreateConnectorInstanceDTO = {
        connectorId: CONNECTOR_ID,
        name: 'Prod ADP (no token URL)',
        credsJson: {
          region: 'eu',
          clientId: 'adp-client-id-123',
          clientSecret: 'adp-secret-shhh-abc-def',
          certificatePem: VALID_PEM_CERT,
          privateKeyPem: VALID_PEM_KEY,
        },
        environment: ConnectorEnvironmentENUM.PRODUCTION,
      };

      await svc.create(ORG_A, dto, ACTOR);

      const saveArg = callArg<ConnectorInstance>(instanceWrite.save);
      expect(saveArg.metadata).toEqual({ region: 'eu', clientId: 'adp-client-id-123' });
    });

    it('rejects invalid certificatePem (malformed PEM) with BadRequest on certificatePem', async () => {
      // ADP is schema-registered. validateCredsViaSchema passes the string type check;
      // the CREDS_FORMAT_DTO_BY_AUTH_TYPE layer then applies
      // AdpMTLSOAuth2CredentialsDTO.@Matches(PEM_CERT_PATTERN) which rejects a string
      // that lacks the -----BEGIN CERTIFICATE----- markers.
      const adpConnector = buildConnector({
        connectorId: CONNECTOR_ID,
        vendor: 'adp',
        authType: ConnectorAuthTypeENUM.MTLS_OAUTH2,
      });
      const { svc, instanceWrite } = build([], [adpConnector]);
      instanceWrite.findOne.mockResolvedValue(null);

      const dto: CreateConnectorInstanceDTO = {
        connectorId: CONNECTOR_ID,
        name: 'Bad ADP',
        credsJson: {
          region: 'eu',
          clientId: 'adp-client-id-123',
          clientSecret: 'adp-secret-shhh-abc-def',
          certificatePem: 'not a valid pem',
          privateKeyPem: VALID_PEM_KEY,
        },
        environment: ConnectorEnvironmentENUM.PRODUCTION,
      };

      await expectRejectionResponse(svc.create(ORG_A, dto, ACTOR), { messagePattern: /invalid credentials for 'adp'/i, property: 'certificatePem' });
    });

    it('rejects invalid privateKeyPem (malformed PEM) with BadRequest on privateKeyPem', async () => {
      // ADP is schema-registered. validateCredsViaSchema passes the string type check;
      // the CREDS_FORMAT_DTO_BY_AUTH_TYPE layer then applies
      // AdpMTLSOAuth2CredentialsDTO.@Matches(PEM_KEY_PATTERN) which rejects a string
      // that lacks the -----BEGIN ... KEY----- markers.
      const adpConnector = buildConnector({
        connectorId: CONNECTOR_ID,
        vendor: 'adp',
        authType: ConnectorAuthTypeENUM.MTLS_OAUTH2,
      });
      const { svc, instanceWrite } = build([], [adpConnector]);
      instanceWrite.findOne.mockResolvedValue(null);

      const dto: CreateConnectorInstanceDTO = {
        connectorId: CONNECTOR_ID,
        name: 'Bad ADP',
        credsJson: {
          region: 'eu',
          clientId: 'adp-client-id-123',
          clientSecret: 'adp-secret-shhh-abc-def',
          certificatePem: VALID_PEM_CERT,
          privateKeyPem: 'not a valid pem',
        },
        environment: ConnectorEnvironmentENUM.PRODUCTION,
      };

      await expectRejectionResponse(svc.create(ORG_A, dto, ACTOR), { messagePattern: /invalid credentials for 'adp'/i, property: 'privateKeyPem' });
    });

    it('rejects credsJson with unknown tokenUrl field with BadRequest on tokenUrl', async () => {
      // ADP is schema-registered with fields: clientId, clientSecret,
      // certificatePem, privateKeyPem. tokenUrl is NOT in the ADP schema.
      // validateCredsViaSchema rejects it as an unknown field with message
      // "Invalid credentials for 'adp'" and property 'tokenUrl'. The security
      // contract (tokenUrl not accepted on ADP instances) is preserved —
      // ADP's tokenUrl is fixed at the vendor level, not configurable per-instance.
      const adpConnector = buildConnector({
        connectorId: CONNECTOR_ID,
        vendor: 'adp',
        authType: ConnectorAuthTypeENUM.MTLS_OAUTH2,
      });
      const { svc, instanceWrite } = build([], [adpConnector]);
      instanceWrite.findOne.mockResolvedValue(null);

      const dto: CreateConnectorInstanceDTO = {
        connectorId: CONNECTOR_ID,
        name: 'Bad ADP',
        credsJson: {
          clientId: 'adp-client-id-123',
          clientSecret: 'adp-secret-shhh-abc-def',
          certificatePem: VALID_PEM_CERT,
          privateKeyPem: VALID_PEM_KEY,
          tokenUrl: 'http://accounts.adp.com/auth/oauth/v2/token',
        },
        environment: ConnectorEnvironmentENUM.PRODUCTION,
      };

      await expectRejectionResponse(svc.create(ORG_A, dto, ACTOR), { messagePattern: /invalid credentials for 'adp'/i, property: 'tokenUrl' });
    });

    // ─── Phase 4: generic_http (multi-authType per instance) ────────────────
    describe('generic_http (Phase 4) — per-instance authType dispatch', () => {
      it('NONE mode persists secretRefId=null and does NOT call SecretRefService.create', async () => {
        const httpConnector = buildGenericHttpConnector();
        const { svc, instanceWrite, secretRefService } = build([], [httpConnector]);
        instanceWrite.findOne.mockResolvedValue(null);

        const dto: CreateConnectorInstanceDTO = {
          connectorId: GENERIC_HTTP_CONNECTOR_ID,
          name: 'Public API',
          authType: ConnectorAuthTypeENUM.NONE,
          environment: ConnectorEnvironmentENUM.PRODUCTION,
        };

        const result = await svc.create(ORG_A, dto, ACTOR);

        expect(secretRefService.create).not.toHaveBeenCalled();
        expect(instanceWrite.save).toHaveBeenCalledWith(
          expect.objectContaining({
            secretRefId: null,
            authType: ConnectorAuthTypeENUM.NONE,
          }),
        );
        expect(result).toBeDefined();
      });

      // svc-033-01: what CredentialModal sends. `authType` is a field of the form, so it is in credsJson too.
      const MODAL_CREDS = {
        NONE: { creds: {}, vault: null, metadata: {} },
        BEARER: { creds: { token: 'tok-1' }, vault: { token: 'tok-1' }, metadata: {} },
        BASIC: { creds: { username: 'u', password: 'p' }, vault: { password: 'p' }, metadata: { username: 'u' } },
        API_KEY: { creds: { headerName: 'X-Api-Key', value: 'k' }, vault: { value: 'k' }, metadata: { headerName: 'X-Api-Key' } },
        OAUTH2_CLIENT_CREDENTIALS: {
          creds: { clientId: 'c', clientSecret: 's', tokenUrl: 'https://idp.example.com/token' },
          vault: { clientSecret: 's' },
          metadata: { clientId: 'c', tokenUrl: 'https://idp.example.com/token' },
        },
      } as const;
      type HttpMode = keyof typeof MODAL_CREDS;
      const MODES = Object.keys(MODAL_CREDS) as HttpMode[];

      it.each(MODES)('svc-033-01: creates a %s connection from the body of the form', async (mode) => {
        const { svc, secretRefService, instanceWrite } = build([], [buildGenericHttpConnector()]);
        instanceWrite.findOne.mockResolvedValue(null);
        const { creds, vault, metadata } = MODAL_CREDS[mode];

        await svc.create(ORG_A, { connectorId: GENERIC_HTTP_CONNECTOR_ID, name: 'HTTP', environment: ConnectorEnvironmentENUM.PRODUCTION, authType: ConnectorAuthTypeENUM[mode], credsJson: { authType: mode, ...creds } }, ACTOR);

        expect(callArg<ConnectorInstance>(instanceWrite.save)).toMatchObject({ authType: mode, metadata });
        expect(callArg<ConnectorInstance>(instanceWrite.save).metadata).toEqual(metadata);
        if (vault === null) expect(secretRefService.create).not.toHaveBeenCalled();
        else expect(JSON.parse(callArg<{ value: string }>(secretRefService.create, 1).value)).toEqual(vault);
      });

      it('svc-033-01: refuses a mode in credsJson that is not the authType beside it, and a mode that does not exist', async () => {
        const { svc } = build([], [buildGenericHttpConnector()]);
        const dto = { connectorId: GENERIC_HTTP_CONNECTOR_ID, name: 'HTTP', environment: ConnectorEnvironmentENUM.PRODUCTION };
        await expect(svc.create(ORG_A, { ...dto, authType: ConnectorAuthTypeENUM.BASIC, credsJson: { authType: 'BEARER', token: 't' } }, ACTOR)).rejects.toMatchObject({ response: { code: 'AUTHTYPE_MISMATCH' } });
        await expect(svc.create(ORG_A, { ...dto, credsJson: { authType: 'NOPE', token: 't' } }, ACTOR)).rejects.toBeInstanceOf(BadRequestException);
      });

      const switches = MODES.flatMap((from) => MODES.filter((to) => to !== from).map((to) => [from, to] as const));
      it.each(switches)('svc-033-02: changes a connection from %s to %s and keeps nothing of the old mode', async (from, to) => {
        const old = MODAL_CREDS[from];
        const { svc, secretRefService, instanceWrite } = build(
          [buildInstance({ connectorId: GENERIC_HTTP_CONNECTOR_ID, authType: ConnectorAuthTypeENUM[from], secretRefId: old.vault ? SECRET_REF_ID : null, metadata: { ...old.metadata } })],
          [buildGenericHttpConnector()],
        );
        secretRefService.resolve.mockResolvedValue(JSON.stringify(old.vault ?? {}));

        await svc.update(ORG_A, INSTANCE_ID, { credsJson: { authType: to, ...MODAL_CREDS[to].creds } }, ACTOR);

        const saved = callArg<ConnectorInstance>(instanceWrite.save);
        expect(saved.authType).toBe(to);
        expect(saved.metadata).toEqual(MODAL_CREDS[to].metadata);
        if (to === 'NONE') expect(saved.secretRefId).toBeNull();
        else expect(JSON.parse(callArg<{ value: string }>(secretRefService.create, 1).value)).toEqual(MODAL_CREDS[to].vault);
      });

      it('svc-033-01: an edit without a new secret may repeat the mode in use, and may not change it', async () => {
        const { svc, instanceWrite } = build([buildInstance({ connectorId: GENERIC_HTTP_CONNECTOR_ID, authType: ConnectorAuthTypeENUM.BASIC, metadata: { username: 'u' } })], [buildGenericHttpConnector()]);
        await svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { authType: 'BASIC', username: 'u2' } }, ACTOR);
        expect(callArg<ConnectorInstance>(instanceWrite.save).metadata).toEqual({ username: 'u2' });
        await expect(svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { authType: 'BEARER' } }, ACTOR)).rejects.toThrow(/requires a full credsJson/);
      });

      it('rejects creation when authType is missing for a multi-auth connector', async () => {
        const httpConnector = buildGenericHttpConnector();
        const { svc, instanceWrite } = build([], [httpConnector]);
        instanceWrite.findOne.mockResolvedValue(null);

        const dto: CreateConnectorInstanceDTO = {
          connectorId: GENERIC_HTTP_CONNECTOR_ID,
          name: 'No-auth-type',
          credsJson: { token: 'abc' },
          environment: ConnectorEnvironmentENUM.PRODUCTION,
        };

        await expectRejectionResponse(svc.create(ORG_A, dto, ACTOR), { messagePattern: /authType is required/i });
      });

      it('rejects creation when authType is not a member of allowedAuthTypes', async () => {
        const httpConnector = buildGenericHttpConnector();
        const { svc, instanceWrite } = build([], [httpConnector]);
        instanceWrite.findOne.mockResolvedValue(null);

        const dto: CreateConnectorInstanceDTO = {
          connectorId: GENERIC_HTTP_CONNECTOR_ID,
          name: 'Bad authType',
          authType: ConnectorAuthTypeENUM.MTLS_OAUTH2, // not in allowedAuthTypes
          credsJson: {},
          environment: ConnectorEnvironmentENUM.PRODUCTION,
        };

        await expectRejectionResponse(svc.create(ORG_A, dto, ACTOR), { messagePattern: /authType .* is not allowed/i });
      });

      it('BEARER mode persists {token} to Vault', async () => {
        const httpConnector = buildGenericHttpConnector();
        const { svc, instanceWrite, secretRefService } = build([], [httpConnector]);
        instanceWrite.findOne.mockResolvedValue(null);

        const dto: CreateConnectorInstanceDTO = {
          connectorId: GENERIC_HTTP_CONNECTOR_ID,
          name: 'Stripe',
          authType: ConnectorAuthTypeENUM.BEARER,
          credsJson: { token: 'sk_test_abc123' },
          environment: ConnectorEnvironmentENUM.PRODUCTION,
        };

        await svc.create(ORG_A, dto, ACTOR);

        expect(secretRefService.create).toHaveBeenCalledWith(
          ORG_A,
          expect.objectContaining({
            value: JSON.stringify({ token: 'sk_test_abc123' }),
          }),
          ACTOR,
        );
        expect(instanceWrite.save).toHaveBeenCalledWith(
          expect.objectContaining({
            authType: ConnectorAuthTypeENUM.BEARER,
          }),
        );
      });

      it('BEARER mode rejects empty token', async () => {
        const httpConnector = buildGenericHttpConnector();
        const { svc, instanceWrite } = build([], [httpConnector]);
        instanceWrite.findOne.mockResolvedValue(null);

        const dto: CreateConnectorInstanceDTO = {
          connectorId: GENERIC_HTTP_CONNECTOR_ID,
          name: 'Bad bearer',
          authType: ConnectorAuthTypeENUM.BEARER,
          credsJson: { token: '' },
          environment: ConnectorEnvironmentENUM.PRODUCTION,
        };

        await expectRejectionResponse(svc.create(ORG_A, dto, ACTOR), { messagePattern: /invalid generic_http credentials/i, property: 'token' });
      });

      it('BASIC mode persists {password} to Vault and {username} to metadata (schema-driven)', async () => {
        const httpConnector = buildGenericHttpConnector();
        const { svc, instanceWrite, secretRefService } = build([], [httpConnector]);
        instanceWrite.findOne.mockResolvedValue(null);

        const dto: CreateConnectorInstanceDTO = {
          connectorId: GENERIC_HTTP_CONNECTOR_ID,
          name: 'Basic API',
          authType: ConnectorAuthTypeENUM.BASIC,
          credsJson: { username: 'svc', password: 'hunter2' },
          environment: ConnectorEnvironmentENUM.PRODUCTION,
        };

        await svc.create(ORG_A, dto, ACTOR);

        // Per the multi-mode generic_http schema: `password` is the only
        // type:'password' field → vault. `username` (type:'text') →
        // metadata. The BASIC discriminator lives on the row's `authType`
        // column (not inside credsJson), so it is not part of metadata.
        expect(secretRefService.create).toHaveBeenCalledWith(
          ORG_A,
          expect.objectContaining({
            value: JSON.stringify({ password: 'hunter2' }),
          }),
          ACTOR,
        );
        const basicSaved = callArg<ConnectorInstance>(instanceWrite.save);
        expect(basicSaved.authType).toBe(ConnectorAuthTypeENUM.BASIC);
        expect(basicSaved.metadata).toMatchObject({ username: 'svc' });
      });

      it('API_KEY mode persists {value} to Vault and {headerName} to metadata', async () => {
        const httpConnector = buildGenericHttpConnector();
        const { svc, instanceWrite, secretRefService } = build([], [httpConnector]);
        instanceWrite.findOne.mockResolvedValue(null);

        const dto: CreateConnectorInstanceDTO = {
          connectorId: GENERIC_HTTP_CONNECTOR_ID,
          name: 'Key API',
          authType: ConnectorAuthTypeENUM.API_KEY,
          credsJson: { headerName: 'X-API-Key', value: 'sk_live_xyz' },
          environment: ConnectorEnvironmentENUM.PRODUCTION,
        };

        await svc.create(ORG_A, dto, ACTOR);

        expect(secretRefService.create).toHaveBeenCalledWith(
          ORG_A,
          expect.objectContaining({
            value: JSON.stringify({ value: 'sk_live_xyz' }),
          }),
          ACTOR,
        );
        const apiKeySaved = callArg<ConnectorInstance>(instanceWrite.save);
        expect(apiKeySaved.metadata).toMatchObject({ headerName: 'X-API-Key' });
      });

      it('API_KEY mode rejects invalid header-name characters (spaces / colons)', async () => {
        const httpConnector = buildGenericHttpConnector();
        const { svc, instanceWrite } = build([], [httpConnector]);
        instanceWrite.findOne.mockResolvedValue(null);

        const dto: CreateConnectorInstanceDTO = {
          connectorId: GENERIC_HTTP_CONNECTOR_ID,
          name: 'Bad header',
          authType: ConnectorAuthTypeENUM.API_KEY,
          credsJson: { headerName: 'X-API Key', value: 'abc' }, // space rejected
          environment: ConnectorEnvironmentENUM.PRODUCTION,
        };

        await expectRejectionResponse(svc.create(ORG_A, dto, ACTOR), { messagePattern: /invalid generic_http credentials/i, property: 'headerName' });
      });

      it('OAUTH2_CLIENT_CREDENTIALS persists {clientSecret} to Vault and {clientId, tokenUrl, scopes} to metadata (schema-driven)', async () => {
        const httpConnector = buildGenericHttpConnector();
        const { svc, instanceWrite, secretRefService } = build([], [httpConnector]);
        instanceWrite.findOne.mockResolvedValue(null);

        const dto: CreateConnectorInstanceDTO = {
          connectorId: GENERIC_HTTP_CONNECTOR_ID,
          name: 'OAuth API',
          authType: ConnectorAuthTypeENUM.OAUTH2_CLIENT_CREDENTIALS,
          credsJson: {
            clientId: 'app-id',
            clientSecret: 'app-secret-very-very-secret',
            tokenUrl: 'https://auth.example.com/oauth/token',
            scopes: 'read:foo write:bar',
          },
          environment: ConnectorEnvironmentENUM.PRODUCTION,
        };

        await svc.create(ORG_A, dto, ACTOR);

        // Schema-driven split: only `clientSecret` is type:'password' →
        // vault. `clientId` is type:'text' and `tokenUrl` is type:'url' →
        // metadata. `scopes` is NOT declared in the runner schema
        // (intentionally omitted; see generic_http _credentialSchema.js),
        // so the extra-fields branch in splitViaSchema routes it to
        // metadata. Note: the OAUTH2_CLIENT_CREDENTIALS discriminator
        // travels on dto.authType / instance.authType (the row column),
        // not inside credsJson, so it does not appear in metadata here.
        expect(secretRefService.create).toHaveBeenCalledWith(
          ORG_A,
          expect.objectContaining({
            value: JSON.stringify({ clientSecret: 'app-secret-very-very-secret' }),
          }),
          ACTOR,
        );
        const oauthSaved = callArg<ConnectorInstance>(instanceWrite.save);
        expect(oauthSaved.authType).toBe(ConnectorAuthTypeENUM.OAUTH2_CLIENT_CREDENTIALS);
        expect(oauthSaved.metadata).toMatchObject({
          clientId: 'app-id',
          tokenUrl: 'https://auth.example.com/oauth/token',
          scopes: 'read:foo write:bar',
        });
      });

      it('OAUTH2_CLIENT_CREDENTIALS rejects non-https tokenUrl', async () => {
        const httpConnector = buildGenericHttpConnector();
        const { svc, instanceWrite } = build([], [httpConnector]);
        instanceWrite.findOne.mockResolvedValue(null);

        const dto: CreateConnectorInstanceDTO = {
          connectorId: GENERIC_HTTP_CONNECTOR_ID,
          name: 'http-tokenurl',
          authType: ConnectorAuthTypeENUM.OAUTH2_CLIENT_CREDENTIALS,
          credsJson: {
            clientId: 'app-id',
            clientSecret: 'app-secret-very-very-secret',
            tokenUrl: 'http://auth.example.com/oauth/token',
          },
          environment: ConnectorEnvironmentENUM.PRODUCTION,
        };

        await expectRejectionResponse(svc.create(ORG_A, dto, ACTOR), { messagePattern: /invalid generic_http credentials/i, property: 'tokenUrl' });
      });
    });
  });

  // ─── update — credsJson rotation ──────────────────────────────────────────
  describe('update — credsJson rotation', () => {
    it('rotates the SecretRef: writes new, saves row, soft-deletes old, IN THAT ORDER', async () => {
      const callOrder: string[] = [];

      const { svc, instanceWrite, secretRefService } = build([buildInstance({ secretRefId: SECRET_REF_ID, connectorId: S3_CONNECTOR_ID })], [buildS3Connector()]);

      secretRefService.create.mockImplementation(() => {
        callOrder.push('create');
        return Promise.resolve(buildSecretRefRow());
      });
      instanceWrite.save.mockImplementation((e: ConnectorInstance) => {
        callOrder.push('save');
        return Promise.resolve({ ...e, connectorInstanceId: INSTANCE_ID });
      });
      secretRefService.softDelete.mockImplementation(() => {
        callOrder.push('softDelete');
        return Promise.resolve({ hardDeleted: false });
      });

      const dto: UpdateConnectorInstanceDTO = {
        credsJson: {
          accessKeyId: 'AKIA' + 'X'.repeat(16),
          secretAccessKey: 'x'.repeat(40),
          region: 'us-east-1',
          bucket: 'my-data',
        },
      };

      await svc.update(ORG_A, INSTANCE_ID, dto, ACTOR);

      expect(callOrder).toEqual(['create', 'save', 'softDelete']);
    });

    it('does NOT save the row if Vault write throws', async () => {
      const { svc, instanceWrite, secretRefService } = build([buildInstance({ secretRefId: SECRET_REF_ID, connectorId: S3_CONNECTOR_ID })], [buildS3Connector()]);

      (secretRefService.create as jest.Mock).mockRejectedValue(new Error('Vault unreachable'));

      const dto: UpdateConnectorInstanceDTO = {
        credsJson: {
          accessKeyId: 'AKIA' + 'X'.repeat(16),
          secretAccessKey: 'x'.repeat(40),
          region: 'us-east-1',
          bucket: 'my-data',
        },
      };

      await expect(svc.update(ORG_A, INSTANCE_ID, dto, ACTOR)).rejects.toThrow('Vault unreachable');
      expect(instanceWrite.save).not.toHaveBeenCalled();
    });

    it('soft-delete failure is logged but does NOT roll back the row save (bug #2 ordering)', async () => {
      const { svc, instanceWrite, secretRefService } = build([buildInstance({ secretRefId: SECRET_REF_ID, connectorId: S3_CONNECTOR_ID })], [buildS3Connector()]);

      (secretRefService.softDelete as jest.Mock).mockRejectedValue(new Error('soft-delete failed'));

      const dto: UpdateConnectorInstanceDTO = {
        credsJson: {
          accessKeyId: 'AKIA' + 'X'.repeat(16),
          secretAccessKey: 'x'.repeat(40),
          region: 'us-east-1',
          bucket: 'my-data',
        },
      };

      // Should NOT throw — the soft-delete failure is swallowed
      await expect(svc.update(ORG_A, INSTANCE_ID, dto, ACTOR)).resolves.toBeDefined();
      // Row save DID happen
      expect(instanceWrite.save).toHaveBeenCalled();
    });

    // Bug #25 (regression). Pre-fix, when the user changed BOTH a non-secret
    // metadata field (accessKeyId, region, bucket) AND a secret field
    // (secretAccessKey) in one Save, the existing instance.metadata won the
    // merge and the new values were silently dropped. The row ended up with
    // old AKID + freshly-rotated vault secret — mismatched IAM credentials,
    // AWS rejects every subsequent call. Root cause was the spread order in
    // the credsJson branch: `{ ...derived, ...existing }` instead of
    // `{ ...existing, ...derived }`.
    it('overlays NEW derived metadata onto existing on credsJson rotation (bug #25 — AKID drop)', async () => {
      const OLD_AKID = 'AKIA' + 'X'.repeat(16);
      const NEW_AKID = 'AKIA' + 'Y'.repeat(16);
      const existing = buildInstance({
        secretRefId: SECRET_REF_ID,
        connectorId: S3_CONNECTOR_ID,
        metadata: { accessKeyId: OLD_AKID, region: 'us-east-1', bucket: 'old-bucket' },
      });
      const { svc, instanceWrite } = build([existing], [buildS3Connector()]);

      await svc.update(
        ORG_A,
        INSTANCE_ID,
        {
          credsJson: {
            accessKeyId: NEW_AKID,
            secretAccessKey: 'y'.repeat(40),
            region: 'us-east-2',
            bucket: 'new-bucket',
          },
        },
        ACTOR,
      );

      const saved = callArg<ConnectorInstance>(instanceWrite.save);
      const meta = saved.metadata as Record<string, unknown>;
      expect(meta.accessKeyId).toBe(NEW_AKID);
      expect(meta.region).toBe('us-east-2');
      expect(meta.bucket).toBe('new-bucket');
    });

    it('Vault 404 on credsJson path: treats existing vault as empty so caller can re-save credentials', async () => {
      // Regression guard: if Vault has no data at the SecretRef path (e.g. dev-vault reset),
      // PATCH /connectors/:id should succeed rather than returning 500 "Vault READ failed (404)".
      // The new credentials from dto.credsJson win outright — no merge needed from a missing vault.
      const adpInstance = buildInstance({
        connectorId: CONNECTOR_ID,
        secretRefId: SECRET_REF_ID,
        metadata: { clientId: 'old-cid' },
      });
      const { svc, secretRefService } = build([adpInstance], [buildConnector()]);

      (secretRefService.resolve as jest.Mock).mockRejectedValueOnce(new VaultOperationError('Vault READ failed (404)', 404));

      const CERT = `-----BEGIN CERTIFICATE-----\n${'A'.repeat(80)}\n-----END CERTIFICATE-----`;
      const KEY = `-----BEGIN PRIVATE KEY-----\n${'B'.repeat(80)}\n-----END PRIVATE KEY-----`;
      await expect(svc.update(ORG_A, INSTANCE_ID, { credsJson: { clientId: 'new-cid', clientSecret: 'new-secret', certificatePem: CERT, privateKeyPem: KEY } }, ACTOR)).resolves.toBeDefined();
    });

    it.each(VAULT_REFUSALS)('answers 503 when Vault refuses to read on the credsJson path: %s', async (_label, vaultErr) => {
      const adpInstance = buildInstance({
        connectorId: CONNECTOR_ID,
        secretRefId: SECRET_REF_ID,
        metadata: { clientId: 'old-cid' },
      });
      const { svc, secretRefService } = build([adpInstance], [buildConnector()]);

      (secretRefService.resolve as jest.Mock).mockRejectedValueOnce(vaultErr);

      const CERT = `-----BEGIN CERTIFICATE-----\n${'A'.repeat(80)}\n-----END CERTIFICATE-----`;
      const KEY = `-----BEGIN PRIVATE KEY-----\n${'B'.repeat(80)}\n-----END PRIVATE KEY-----`;
      await expect(svc.update(ORG_A, INSTANCE_ID, { credsJson: { clientId: 'new-cid', clientSecret: 'new-secret', certificatePem: CERT, privateKeyPem: KEY } }, ACTOR)).rejects.toMatchObject(CREDENTIALS_503('CREDENTIALS_UNREADABLE'));
    });
  });

  // ─── delete ───────────────────────────────────────────────────────────────
  describe('delete', () => {
    it('removes the instance', async () => {
      const { svc, instanceWrite } = build();
      await svc.delete(ORG_A, INSTANCE_ID, ACTOR);
      expect(instanceWrite.remove).toHaveBeenCalled();
    });

    it('emits connector_instance.deleted with correct payload', async () => {
      const { svc, events } = build();
      await svc.delete(ORG_A, INSTANCE_ID, ACTOR);
      expect(events.emit).toHaveBeenCalledWith('connector_instance.deleted', expect.objectContaining({ connectorInstanceId: INSTANCE_ID, organizationId: ORG_A, actorUserId: ACTOR }));
    });

    it('throws NotFoundException when instance not found', async () => {
      const { svc, instanceWrite } = build();
      instanceWrite.findOne.mockResolvedValue(null);
      await expect(svc.delete(ORG_A, INSTANCE_ID, ACTOR)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('does not delete instances from another org (org-scoping leak test)', async () => {
      const orgBInstance = buildInstance({ organizationId: ORG_B });
      const { svc, instanceWrite } = build([orgBInstance]);
      await expect(svc.delete(ORG_A, INSTANCE_ID, ACTOR)).rejects.toBeInstanceOf(NotFoundException);
      expect(instanceWrite.findOne).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ organizationId: ORG_A }) as unknown }));
      expect(instanceWrite.remove).not.toHaveBeenCalled();
    });
  });

  // ─── listUsage ────────────────────────────────────────────────────────────
  describe('listUsage', () => {
    it('returns empty flows[] for an unreferenced instance', async () => {
      const { svc } = build([buildInstance()], [buildConnector()], []);
      const result = await svc.listUsage(ORG_A);
      expect(result).toHaveLength(1);
      const usage = result[0];
      expect(usage).toMatchObject<ConnectorInstanceUsageDTO>({
        connectorInstanceId: INSTANCE_ID,
        flowCount: 0,
        flows: [],
      });
    });

    it('finds an instance referenced as connectorInstanceId on a flow vertex', async () => {
      const rawRows: UsageRawRow[] = [{ connectorInstanceId: INSTANCE_ID, flowId: FLOW_ID, flowName: 'My Flow', vertexName: 'S3 Upload' }];
      const { svc } = build([buildInstance()], [buildConnector()], rawRows);
      const result = await svc.listUsage(ORG_A);
      expect(result).toHaveLength(1);
      expect(result[0].flowCount).toBe(1);
      expect(result[0].flows).toHaveLength(1);
      expect(result[0].flows[0]).toMatchObject({ flowId: FLOW_ID, flowName: 'My Flow', vertexNames: ['S3 Upload'] });
    });

    it('counts a flow once even if multiple vertices reference the same instance; vertexNames lists all', async () => {
      const rawRows: UsageRawRow[] = [
        { connectorInstanceId: INSTANCE_ID, flowId: FLOW_ID, flowName: 'My Flow', vertexName: 'S3 Upload' },
        { connectorInstanceId: INSTANCE_ID, flowId: FLOW_ID, flowName: 'My Flow', vertexName: 'S3 List' },
      ];
      const { svc } = build([buildInstance()], [buildConnector()], rawRows);
      const result = await svc.listUsage(ORG_A);
      expect(result[0].flowCount).toBe(1);
      expect(result[0].flows).toHaveLength(1);
      expect(result[0].flows[0].vertexNames).toEqual(expect.arrayContaining(['S3 Upload', 'S3 List']));
      expect(result[0].flows[0].vertexNames).toHaveLength(2);
    });

    it('scans BOTH publishedVersionId AND draftVersionId, deduplicating by flowId', async () => {
      // Simulate two raw rows for the same flow (published + draft both matched)
      const rawRows: UsageRawRow[] = [
        { connectorInstanceId: INSTANCE_ID, flowId: FLOW_ID, flowName: 'My Flow', vertexName: 'S3 Upload' },
        { connectorInstanceId: INSTANCE_ID, flowId: FLOW_ID, flowName: 'My Flow', vertexName: 'S3 Upload' },
      ];
      const { svc } = build([buildInstance()], [buildConnector()], rawRows);
      const result = await svc.listUsage(ORG_A);
      // Even though both published+draft match, flowCount should be 1 (deduplicated)
      expect(result[0].flowCount).toBe(1);
      expect(result[0].flows).toHaveLength(1);
    });

    it('is org-scoped: instances from another org do NOT appear', async () => {
      const orgBInstance = buildInstance({ connectorInstanceId: INSTANCE_ID_2, organizationId: ORG_B, name: 'Other Org Instance' });
      // Both orgs have instances, but we query ORG_A
      const rawRows: UsageRawRow[] = [{ connectorInstanceId: INSTANCE_ID_2, flowId: FLOW_ID_2, flowName: 'Other Flow', vertexName: 'Some Node' }];
      const { svc } = build([buildInstance(), orgBInstance], [buildConnector()], rawRows);
      const result = await svc.listUsage(ORG_A);
      // Only ORG_A's instance appears; ORG_B's usage rows don't appear because they're filtered
      expect(result.every((u) => u.connectorInstanceId !== INSTANCE_ID_2)).toBe(true);
    });

    it('with explicit ids filter returns only the requested subset', async () => {
      const instance2 = buildInstance({ connectorInstanceId: INSTANCE_ID_2, name: 'Second Instance' });
      const rawRows: UsageRawRow[] = [
        { connectorInstanceId: INSTANCE_ID, flowId: FLOW_ID, flowName: 'Flow One', vertexName: 'S3 Upload' },
        { connectorInstanceId: INSTANCE_ID_2, flowId: FLOW_ID_2, flowName: 'Flow Two', vertexName: 'S3 List' },
      ];
      const { svc } = build([buildInstance(), instance2], [buildConnector()], rawRows);
      // Only request usage for INSTANCE_ID
      const result = await svc.listUsage(ORG_A, [INSTANCE_ID]);
      expect(result).toHaveLength(1);
      expect(result[0].connectorInstanceId).toBe(INSTANCE_ID);
    });

    it('finds an instance referenced via auth.scope=connector SecretRef binding (Slack-pattern transition support)', async () => {
      // The raw query also scans for secretRefId-based bindings; mock returns the row as-is
      const rawRows: UsageRawRow[] = [{ connectorInstanceId: INSTANCE_ID, flowId: FLOW_ID, flowName: 'Slack Flow', vertexName: 'Send Slack Message' }];
      const { svc } = build([buildInstance()], [buildConnector()], rawRows);
      const result = await svc.listUsage(ORG_A);
      // The grouping logic handles this the same way as connectorInstanceId matches
      expect(result[0].flows[0].vertexNames).toContain('Send Slack Message');
    });
  });

  // ─── delete — task 1.4 safety ─────────────────────────────────────────────
  describe('delete — usage safety (task 1.4)', () => {
    it('rejects with CONNECTOR_INSTANCE_IN_USE when usage > 0; payload carries the flow list', async () => {
      const rawRows: UsageRawRow[] = [{ connectorInstanceId: INSTANCE_ID, flowId: FLOW_ID, flowName: 'Active Flow', vertexName: 'S3 Upload' }];
      const { svc } = build([buildInstance()], [buildConnector()], rawRows);
      const err = await svc.delete(ORG_A, INSTANCE_ID, ACTOR).then(
        () => {
          throw new Error('expected rejection');
        },
        (e: unknown) => e as { response?: { code?: string; flows?: Array<{ flowId?: string }> } },
      );
      expect(err.response?.code).toBe('CONNECTOR_INSTANCE_IN_USE');
      expect(err.response?.flows?.some((f) => f.flowId === FLOW_ID)).toBe(true);
    });

    it('proceeds normally when usage = 0', async () => {
      const { svc, instanceWrite } = build([buildInstance()], [buildConnector()], []);
      await expect(svc.delete(ORG_A, INSTANCE_ID, ACTOR)).resolves.toBeUndefined();
      expect(instanceWrite.remove).toHaveBeenCalled();
    });

    it('emits connector_instance.deleted event when usage = 0', async () => {
      const { svc, events } = build([buildInstance()], [buildConnector()], []);
      await svc.delete(ORG_A, INSTANCE_ID, ACTOR);
      expect(events.emit).toHaveBeenCalledWith('connector_instance.deleted', expect.objectContaining({ connectorInstanceId: INSTANCE_ID }));
    });

    it('does NOT emit the deleted event when blocked by usage', async () => {
      const rawRows: UsageRawRow[] = [{ connectorInstanceId: INSTANCE_ID, flowId: FLOW_ID, flowName: 'Active Flow', vertexName: 'S3 Upload' }];
      const { svc, events } = build([buildInstance()], [buildConnector()], rawRows);
      await expect(svc.delete(ORG_A, INSTANCE_ID, ACTOR)).rejects.toBeDefined();
      expect(events.emit).not.toHaveBeenCalledWith('connector_instance.deleted', expect.anything());
    });

    it('bypassUsageCheck=true does not override a published version (D19)', async () => {
      const rawRows: UsageRawRow[] = [{ connectorInstanceId: INSTANCE_ID, flowId: FLOW_ID, flowName: 'Active Flow', vertexName: 'S3 Upload', isPublished: true }];
      const { svc, instanceWrite, secretRefService } = build([buildInstance()], [buildConnector()], rawRows);
      await expect(svc.delete(ORG_A, INSTANCE_ID, ACTOR, true)).rejects.toMatchObject({ response: { code: 'CONNECTOR_INSTANCE_IN_USE' } });
      expect(instanceWrite.remove).not.toHaveBeenCalled();
      expect(secretRefService.resolve).not.toHaveBeenCalled();
    });

    it('bypassUsageCheck=true deletes an instance that only drafts reference', async () => {
      const rawRows: UsageRawRow[] = [{ connectorInstanceId: INSTANCE_ID, flowId: FLOW_ID, flowName: 'Active Flow', vertexName: 'S3 Upload' }];
      const { svc, instanceWrite } = build([buildInstance()], [buildConnector()], rawRows);
      // Should NOT throw even though flows reference the instance
      await expect(svc.delete(ORG_A, INSTANCE_ID, ACTOR, true)).resolves.toBeUndefined();
      expect(instanceWrite.remove).toHaveBeenCalled();
    });
  });

  // ─── create — Google OAuth2 JSON-paste fallback ───────────────────────────
  describe('create — GOOGLE_OAUTH2 (JSON-paste fallback)', () => {
    const GOOGLE_CONNECTOR_ID = '77777777-7777-7777-7777-777777777777';
    function buildGoogleConnector(): Connector {
      return buildConnector({
        connectorId: GOOGLE_CONNECTOR_ID,
        vendor: 'google',
        displayName: 'Google',
        category: ConnectorCategoryENUM.GOOGLE,
        icon: 'google-logo',
        authType: ConnectorAuthTypeENUM.GOOGLE_OAUTH2,
        allowedAuthTypes: [ConnectorAuthTypeENUM.GOOGLE_OAUTH2],
      });
    }

    it('exchanges the user-supplied refresh token and persists the reshaped envelope (vault: refreshToken+clientSecret; metadata: clientId+grantedScopes+googleAccountEmail)', async () => {
      const { svc, instanceWrite, secretRefService, googleOauth } = build([], [buildGoogleConnector()]);
      instanceWrite.findOne.mockResolvedValue(null);

      const dto: CreateConnectorInstanceDTO = {
        connectorId: GOOGLE_CONNECTOR_ID,
        name: 'My Google',
        credsJson: {
          clientId: '12345-abc.apps.googleusercontent.com',
          clientSecret: 'GOCSPX-shh-its-a-secret',
          refreshToken: '1//abcRefresh',
        },
        environment: ConnectorEnvironmentENUM.PRODUCTION,
      };

      await svc.create(ORG_A, dto, ACTOR);

      // GoogleOauthService.exchangeUserSuppliedRefresh was called with the
      // pasted 3 fields.
      expect(googleOauth.exchangeUserSuppliedRefresh).toHaveBeenCalledWith(expect.objectContaining({ clientId: '12345-abc.apps.googleusercontent.com', clientSecret: 'GOCSPX-shh-its-a-secret', refreshToken: '1//abcRefresh' }));

      // Vault holds only the secret-typed schema fields: refreshToken (password)
      // and clientSecret (password). clientId is text-typed → metadata.
      // accessToken / accessTokenExpiresAt are dropped entirely (the runner
      // refreshes from refreshToken on every call).
      expect(secretRefService.create).toHaveBeenCalled();
      const written = JSON.parse(callArg<{ value: string }>(secretRefService.create, 1).value) as Record<string, unknown>;
      expect(written).toHaveProperty('refreshToken', '1//abcRefresh');
      expect(written).toHaveProperty('clientSecret', 'GOCSPX-shh-its-a-secret');
      expect(written).not.toHaveProperty('clientId');
      expect(written).not.toHaveProperty('accessToken');
      expect(written).not.toHaveProperty('accessTokenExpiresAt');
      expect(written).not.toHaveProperty('grantedScopes');
      expect(written).not.toHaveProperty('googleAccountEmail');

      // Row metadata carries clientId + googleAccountEmail + grantedScopes —
      // splitViaSchema routes the text-typed clientId to metadata, and
      // grantedScopes + googleAccountEmail are non-schema extras that also
      // flow to metadata (display + runtime scope-subset check, both
      // readable without a Vault round-trip).
      const saveArg = callArg<ConnectorInstance>(instanceWrite.save);
      const metadata = saveArg.metadata ?? {};
      expect(metadata.clientId).toBe('12345-abc.apps.googleusercontent.com');
      expect(metadata.googleAccountEmail).toBe('user@example.com');
      expect(metadata.grantedScopes).toEqual(expect.arrayContaining(['openid', 'email']));
      expect(metadata).not.toHaveProperty('clientSecret');
      expect(metadata).not.toHaveProperty('refreshToken');
    });

    it('rejects the create when the input shape is missing refreshToken', async () => {
      const { svc, googleOauth, secretRefService } = build([], [buildGoogleConnector()]);
      const dto: CreateConnectorInstanceDTO = {
        connectorId: GOOGLE_CONNECTOR_ID,
        name: 'My Google',
        credsJson: { clientId: 'short-id-too-short', clientSecret: 'GOCSPX-short' },
        environment: ConnectorEnvironmentENUM.PRODUCTION,
      };

      await expect(svc.create(ORG_A, dto, ACTOR)).rejects.toBeInstanceOf(BadRequestException);
      // Critical: validation rejected the input BEFORE the live exchange ran.
      expect(googleOauth.exchangeUserSuppliedRefresh).not.toHaveBeenCalled();
      expect(secretRefService.create).not.toHaveBeenCalled();
    });
  });

  describe('the region of an ADP connection', () => {
    const pem = (kind: string, fill: string): string => `-----BEGIN ${kind}-----\n${fill.repeat(80)}\n-----END ${kind}-----`;
    const SECRETS = { clientSecret: 'old-secret', certificatePem: pem('CERTIFICATE', 'A'), privateKeyPem: pem('PRIVATE KEY', 'B') };

    function saved(metadata: Record<string, unknown>, more: Partial<ConnectorInstance> = {}) {
      const built = build([buildInstance({ metadata, ...more })], [buildConnector()]);
      built.secretRefService.resolve.mockResolvedValue(JSON.stringify(SECRETS));
      const result = () => ({
        metadata: callArg<ConnectorInstance>(built.instanceWrite.save).metadata,
        vault: JSON.parse(callArg<{ value: string }>(built.secretRefService.create, 1).value) as unknown,
      });
      return { ...built, result };
    }

    describe.each(['credsJson', 'credsJsonPatch'] as const)('a new secret by %s', (by) => {
      it.each([
        ['from before there was a choice', {}, 'na'],
        ['outside North America', { region: 'eu' }, 'eu'],
      ])('keeps that of a connection %s', async (_name, stored, region) => {
        const { svc, result } = saved({ clientId: 'cid', ...stored });
        await svc.update(ORG_A, INSTANCE_ID, { [by]: { clientSecret: 'new-secret' } }, ACTOR);
        expect(result()).toEqual({ metadata: { clientId: 'cid', region }, vault: { ...SECRETS, clientSecret: 'new-secret' } });
      });

      it('needs no other secret when the form names the region that was in use', async () => {
        const { svc, result } = saved({ clientId: 'cid' });
        await svc.update(ORG_A, INSTANCE_ID, { [by]: { region: 'na', clientSecret: 'new-secret' } }, ACTOR);
        expect(result()).toEqual({ metadata: { clientId: 'cid', region: 'na' }, vault: { ...SECRETS, clientSecret: 'new-secret' } });
      });

      it('needs all secrets for another region', async () => {
        const { svc, instanceWrite } = saved({ clientId: 'cid' });
        await expect(svc.update(ORG_A, INSTANCE_ID, { [by]: { region: 'eu', clientSecret: 'new-secret' } }, ACTOR)).rejects.toMatchObject({
          response: { code: 'SECRET_REENTRY_REQUIRED', changedFields: ['region'], requiredFields: ['certificatePem', 'privateKeyPem'] },
        });
        expect(instanceWrite.save).not.toHaveBeenCalled();
      });

      it('refuses one that does not exist', async () => {
        const { svc, instanceWrite } = saved({ clientId: 'cid' });
        await expect(svc.update(ORG_A, INSTANCE_ID, { [by]: { region: 'mars', ...SECRETS } }, ACTOR)).rejects.toBeInstanceOf(BadRequestException);
        expect(instanceWrite.save).not.toHaveBeenCalled();
      });

      it('has to be chosen for a connection that never had credentials', async () => {
        const { svc } = saved({}, { secretRefId: null });
        await expectRejectionResponse(svc.update(ORG_A, INSTANCE_ID, { [by]: { clientId: 'cid', ...SECRETS } }, ACTOR), { property: 'region', constraintKey: 'required' });
      });
    });

    it('is saved by an edit without a secret too', async () => {
      const { svc, instanceWrite, secretRefService } = saved({ clientId: 'cid' });
      await svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { clientId: 'new' } }, ACTOR);
      expect(callArg<ConnectorInstance>(instanceWrite.save).metadata).toEqual({ clientId: 'new', region: 'na' });
      expect(secretRefService.create).not.toHaveBeenCalled();
    });

    it('is the one in use when metadata is replaced without it', async () => {
      const { svc, instanceWrite } = saved({ clientId: 'cid' });
      await svc.update(ORG_A, INSTANCE_ID, { metadata: { clientId: 'new' } }, ACTOR);
      expect(callArg<ConnectorInstance>(instanceWrite.save).metadata).toEqual({ clientId: 'new', region: 'na' });
    });

    it.each([
      [{}, 'na'],
      [{ region: 'eu' }, 'eu'],
    ])('is tested as saved: %j', async (stored, region) => {
      const { svc, connectorRegistry } = saved({ clientId: 'cid', ...stored });
      const run = jest.spyOn(connectorRegistry, 'validateAndRun').mockResolvedValue({ status: CredentialTestStatusENUM.VERIFIED, durationMs: 1 });
      await svc.testInstance(ORG_A, INSTANCE_ID, {});
      expect(run).toHaveBeenCalledWith('adp', { clientId: 'cid', region, ...SECRETS }, ORG_A);
    });

    it('has to be chosen for a new connection', async () => {
      const { svc } = build([], [buildConnector()]);
      const dto: CreateConnectorInstanceDTO = { connectorId: CONNECTOR_ID, name: 'New ADP', credsJson: { clientId: 'cid', ...SECRETS }, environment: ConnectorEnvironmentENUM.PRODUCTION };
      await expectRejectionResponse(svc.create(ORG_A, dto, ACTOR), { property: 'region', constraintKey: 'required' });
    });
  });

  describe('schema-driven split', () => {
    it('createConnectorInstance writes clientId to metadata column, NOT to the Vault envelope', async () => {
      const adpConnector: Connector = {
        connectorId: CONNECTOR_ID,
        vendor: 'adp',
        displayName: 'ADP',
        category: ConnectorCategoryENUM.HRIS,
        icon: 'adp-logo',
        authType: ConnectorAuthTypeENUM.MTLS_OAUTH2,
        allowedAuthTypes: [ConnectorAuthTypeENUM.MTLS_OAUTH2],
        docsUrl: 'https://developers.adp.com/',
        status: ConnectorStatusENUM.GA,
        deprecationNote: null,
        standardFields: EMPTY_STANDARD_FIELDS,
      };
      const VALID_PEM_CERT = '-----BEGIN CERTIFICATE-----\n' + 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA' + 'x'.repeat(80) + '\n' + '-----END CERTIFICATE-----\n';
      const VALID_PEM_KEY = '-----BEGIN PRIVATE KEY-----\n' + 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIB' + 'y'.repeat(80) + '\n' + '-----END PRIVATE KEY-----\n';

      const { svc, instanceWrite, secretRefService } = build([], [adpConnector]);
      instanceWrite.findOne.mockResolvedValue(null);

      await svc.create(
        ORG_A,
        {
          connectorId: CONNECTOR_ID,
          name: 'Prod ADP (schema-driven)',
          credsJson: {
            region: 'na',
            clientId: 'cid-X',
            clientSecret: 'shh',
            certificatePem: VALID_PEM_CERT,
            privateKeyPem: VALID_PEM_KEY,
          },
          environment: ConnectorEnvironmentENUM.PRODUCTION,
        },
        ACTOR,
      );

      // Row's metadata column carries clientId (the modal-prefill bug fix)
      const saveArg = callArg<ConnectorInstance>(instanceWrite.save);
      expect(saveArg.metadata).toMatchObject({ clientId: 'cid-X' });

      // The Vault envelope passed to SecretRefService.create does NOT contain clientId
      const createCall = callArg<{ value: string }>(secretRefService.create, 1);
      const vaultEnvelope = JSON.parse(createCall.value) as Record<string, unknown>;
      expect(vaultEnvelope).not.toHaveProperty('clientId');
      expect(vaultEnvelope).toHaveProperty('clientSecret');
      expect(vaultEnvelope).toHaveProperty('certificatePem');
      expect(vaultEnvelope).toHaveProperty('privateKeyPem');
    });

    // The other door onto the same hazard the removal contract closes
    // (2026-08-12-numfieldremov-1-1). validateCredsViaSchema reads '' as "not
    // provided" for required-ness and then SKIPS its type check, so a full
    // credsJson carrying an empty optional field used to store the empty
    // string — and in a number-typed slot that is not cosmetic:
    // materialiseRedisConnection does parseInt(String(db)), so the instance
    // threw "db must be a number between 0 and 15" on every later run.
    it('create stores an empty optional field as ABSENT, not as an empty string', async () => {
      const { svc, instanceWrite } = build([], [buildRedisConnector()]);
      instanceWrite.findOne.mockResolvedValue(null);

      await svc.create(
        ORG_A,
        {
          connectorId: REDIS_CONNECTOR_ID,
          name: 'Redis with a blank db',
          credsJson: { host: 'redis.example.com', port: 6379, db: '', username: '' },
          environment: ConnectorEnvironmentENUM.PRODUCTION,
        },
        ACTOR,
      );

      const metadata = callArg<ConnectorInstance>(instanceWrite.save).metadata as Record<string, unknown>;
      expect(metadata).toEqual({ host: 'redis.example.com', port: 6379 });
    });
  });

  // ─── testInstance (bug #21: vault-merge test path) ───────────────────────
  //
  // The canvas Edit-modal "Test connection" button used to post only the
  // visible (non-blank) form fields. In edit mode with the "leave blank to
  // keep existing" sentinel, secret fields were absent — svc's shape gate
  // returned 400. Fix: a new instance-scoped test path loads the stored vault,
  // merges any caller-supplied patch on top, then delegates to validateAndRun.
  describe('a connection from before its connector got a second auth type has none (runner-060-03)', () => {
    const DS = '88888888-8888-8888-8888-888888888888';
    const docusign = buildConnector({ connectorId: DS, vendor: 'docusign', authType: ConnectorAuthTypeENUM.API_KEY, allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY, ConnectorAuthTypeENUM.DOCUSIGN_OAUTH2] });
    const stored = { accessToken: 'old-token', accountId: 'acc-1', baseUrl: 'https://na1.docusign.net/restapi' };
    const setUp = () => {
      const instance = buildInstance({ connectorId: DS, authType: null, metadata: {}, connector: docusign });
      const made = build([instance], [docusign]);
      (made.secretRefService.resolve as jest.Mock).mockResolvedValue(JSON.stringify(stored));
      return made;
    };

    it.each([
      ['credsJsonPatch', { credsJsonPatch: { accessToken: 'new-token' } }],
      ['credsJson, as the form sends it', { credsJson: { ...stored, accessToken: 'new-token' } }],
    ])('takes a new token without an authType: %s', async (_name, dto) => {
      const { svc, instanceWrite, secretRefService } = setUp();
      await svc.update(ORG_A, INSTANCE_ID, dto, ACTOR);
      expect(callArg<ConnectorInstance>(instanceWrite.save).authType).toBe(ConnectorAuthTypeENUM.API_KEY);
      expect(JSON.parse((secretRefService.create.mock.calls[0] as [string, { value: string }])[1].value)).toMatchObject({ accessToken: 'new-token' });
    });

    it('is tested as what it is', async () => {
      const { svc, connectorRegistry } = setUp();
      const run = jest.spyOn(connectorRegistry, 'validateAndRun').mockResolvedValueOnce({ status: CredentialTestStatusENUM.VERIFIED, durationMs: 1 });
      await expect(svc.testInstance(ORG_A, INSTANCE_ID, {})).resolves.toMatchObject({ status: CredentialTestStatusENUM.VERIFIED });
      expect(run).toHaveBeenCalledTimes(1);
      run.mockRestore();
    });

    it('a new connection still says which type it is', async () => {
      const { svc } = setUp();
      await expect(svc.create(ORG_A, { connectorId: DS, name: 'DS', credsJson: stored } as never, ACTOR)).rejects.toMatchObject({ response: { code: 'AUTHTYPE_REQUIRED' } });
    });
  });

  describe('testInstance', () => {
    const STRIPE_CONNECTOR_ID = 'stripe-connector-id-0000-000000000000';

    function buildStripeConnector(overrides: Partial<Connector> = {}): Connector {
      return {
        connectorId: STRIPE_CONNECTOR_ID,
        vendor: 'stripe',
        displayName: 'Stripe',
        category: ConnectorCategoryENUM.FINANCE,
        icon: 'stripe',
        authType: ConnectorAuthTypeENUM.API_KEY,
        allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
        docsUrl: null,
        status: ConnectorStatusENUM.GA,
        deprecationNote: null,
        standardFields: EMPTY_STANDARD_FIELDS,
        ...overrides,
      };
    }

    function buildStripeInstance(overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
      return {
        connectorInstanceId: INSTANCE_ID,
        organizationId: ORG_A,
        connectorId: STRIPE_CONNECTOR_ID,
        name: 'My Stripe',
        secretRefId: SECRET_REF_ID,
        authType: null,
        enabled: true,
        lastUsedAt: null,
        metadata: {},
        connector: buildStripeConnector(),
        standardFields: EMPTY_STANDARD_FIELDS,
        ...overrides,
      } as ConnectorInstance;
    }

    it('SSRF: rejects a credsJsonPatch whose host is private BEFORE dispatching to the adapter', async () => {
      // testInstance bypasses validateCredsShape; the guard must still fire so a caller
      // cannot use the test-connection endpoint to TCP-probe internal hosts.
      const mongoConnector = buildConnector({
        connectorId: 'mongo-test-conn-0000-000000000000',
        vendor: 'mongodb',
        authType: ConnectorAuthTypeENUM.MONGODB_CONNECTION_STRING,
        allowedAuthTypes: [ConnectorAuthTypeENUM.MONGODB_CONNECTION_STRING],
      });
      const mongoInstance = {
        connectorInstanceId: INSTANCE_ID,
        organizationId: ORG_A,
        connectorId: mongoConnector.connectorId,
        name: 'My Mongo',
        secretRefId: SECRET_REF_ID,
        authType: null,
        enabled: true,
        lastUsedAt: null,
        metadata: {},
        connector: mongoConnector,
        standardFields: EMPTY_STANDARD_FIELDS,
      } as ConnectorInstance;
      const { svc, secretRefService, connectorRegistry } = build([mongoInstance], [mongoConnector]);
      (secretRefService.resolve as jest.Mock).mockResolvedValueOnce(JSON.stringify({ connectionString: 'mongodb://public.host:27017/db' }));
      const validateAndRunSpy = jest.spyOn(connectorRegistry, 'validateAndRun');
      assertPublicUrlAsync.mockReset();
      assertPublicUrlAsync.mockRejectedValue(new Error('blocked'));
      // enforceUrlSsrfGuard uses assertPublicUrlSync in non-production; set up both.
      assertPublicUrlSync.mockReset();
      assertPublicUrlSync.mockImplementation(() => {
        throw new Error('host not allowed');
      });

      await expect(svc.testInstance(ORG_A, INSTANCE_ID, { connectionString: 'mongodb://169.254.169.254:27017/db' })).rejects.toBeInstanceOf(BadRequestException);
      expect(validateAndRunSpy).not.toHaveBeenCalled();
      validateAndRunSpy.mockRestore();
      assertPublicUrlAsync.mockReset();
      assertPublicUrlAsync.mockResolvedValue(undefined);
      assertPublicUrlSync.mockReset();
    });

    it('SSRF: rejects a OneLogin subdomain that smuggles a host via a URL fragment, even when it resolves publicly', async () => {
      // testInstance reaches the SSRF guard before the DTO @Matches pass. The guard
      // builds `${subdomain}.onelogin.com`; an unvalidated `evil.com#` parses to host
      // `evil.com` (a real public host assertPublicUrlAsync would ALLOW), silently
      // bypassing the *.onelogin.com trust anchor. The regex pre-check must reject it
      // before any host construction or adapter dispatch — so DNS resolving fine for
      // evil.com must NOT matter. (onelogin-secrev P1)
      const oneloginConnector = buildConnector({
        connectorId: 'onelogin-test-conn-0000-000000000000',
        vendor: 'onelogin',
        authType: ConnectorAuthTypeENUM.ONELOGIN_OAUTH2,
        allowedAuthTypes: [ConnectorAuthTypeENUM.ONELOGIN_OAUTH2],
      });
      const oneloginInstance = {
        connectorInstanceId: INSTANCE_ID,
        organizationId: ORG_A,
        connectorId: oneloginConnector.connectorId,
        name: 'My OneLogin',
        secretRefId: SECRET_REF_ID,
        authType: null,
        enabled: true,
        lastUsedAt: null,
        // subdomain arrives via the malicious patch below — metadata content is
        // irrelevant to the guard (it only reads credsJson.subdomain).
        metadata: {},
        connector: oneloginConnector,
        standardFields: EMPTY_STANDARD_FIELDS,
      } as ConnectorInstance;
      const { svc, secretRefService, connectorRegistry } = build([oneloginInstance], [oneloginConnector]);
      (secretRefService.resolve as jest.Mock).mockResolvedValueOnce(JSON.stringify({ clientSecret: 'shh' }));
      const validateAndRunSpy = jest.spyOn(connectorRegistry, 'validateAndRun');
      // Public host: simulate `evil.com` resolving fine — the regex, NOT the DNS
      // guard, must be what rejects this.
      assertPublicUrlAsync.mockReset();
      assertPublicUrlAsync.mockResolvedValue(undefined);

      // ssrf-1: onelogin now routes through the canonical enforceConstructedHostSsrfGuard,
      // so the format rejection carries the shared INVALID_CONNECTOR_HOST_LABEL code
      // (the six other constructed-host vendors already produce it) instead of the
      // removed bespoke INVALID_ONELOGIN_SUBDOMAIN.
      await expect(svc.testInstance(ORG_A, INSTANCE_ID, { subdomain: 'evil.com#' })).rejects.toMatchObject({ response: { code: 'INVALID_CONNECTOR_HOST_LABEL' } });
      expect(validateAndRunSpy).not.toHaveBeenCalled();
      expect(assertPublicUrlAsync).not.toHaveBeenCalled();
      validateAndRunSpy.mockRestore();
    });

    it('loads vault, merges empty patch, and calls validateAndRun with merged credsJson', async () => {
      const stripeInstance = buildStripeInstance();
      const { svc, secretRefService, connectorRegistry } = build([stripeInstance], [buildStripeConnector()]);

      // Vault holds the stored secret key
      (secretRefService.resolve as jest.Mock).mockResolvedValueOnce(JSON.stringify({ apiKey: 'sk_test_stored' }));

      // Spy on validateAndRun to intercept without hitting real Stripe API
      const validateAndRunSpy = jest.spyOn(connectorRegistry, 'validateAndRun').mockResolvedValueOnce({
        status: CredentialTestStatusENUM.VERIFIED,
        durationMs: 42,
      });

      const result = await svc.testInstance(ORG_A, INSTANCE_ID, {});

      expect(secretRefService.resolve).toHaveBeenCalledWith(ORG_A, SECRET_REF_ID);
      // With an empty patch, the merged shape is exactly what's in vault
      expect(validateAndRunSpy).toHaveBeenCalledWith('stripe', { apiKey: 'sk_test_stored' }, ORG_A);
      expect(result.status).toBe(CredentialTestStatusENUM.VERIFIED);

      validateAndRunSpy.mockRestore();
    });

    it('merges caller patch on top of vault — patch wins over stored value', async () => {
      const stripeInstance = buildStripeInstance();
      const { svc, secretRefService, connectorRegistry } = build([stripeInstance], [buildStripeConnector()]);

      (secretRefService.resolve as jest.Mock).mockResolvedValueOnce(JSON.stringify({ apiKey: 'sk_test_old' }));

      const validateAndRunSpy = jest.spyOn(connectorRegistry, 'validateAndRun').mockResolvedValueOnce({
        status: CredentialTestStatusENUM.VERIFIED,
        durationMs: 10,
      });

      await svc.testInstance(ORG_A, INSTANCE_ID, { apiKey: 'sk_test_new' });

      // Patch value wins over vault
      expect(validateAndRunSpy).toHaveBeenCalledWith('stripe', { apiKey: 'sk_test_new' }, ORG_A);

      validateAndRunSpy.mockRestore();
    });

    it('merges metadata + vault + patch in the correct priority order', async () => {
      // "mode" is not a field of the Stripe form, so the shape gate behind validateAndRun
      // would refuse it (svc-033-03). apiKey is in both halves here: the vault wins.
      const instanceWithMeta = buildStripeInstance({
        metadata: { mode: 'live', apiKey: 'from-metadata' },
      });
      const { svc, secretRefService, connectorRegistry } = build([instanceWithMeta], [buildStripeConnector()]);

      (secretRefService.resolve as jest.Mock).mockResolvedValueOnce(JSON.stringify({ apiKey: 'sk_test_vault' }));

      const validateAndRunSpy = jest.spyOn(connectorRegistry, 'validateAndRun').mockResolvedValueOnce({
        status: CredentialTestStatusENUM.VERIFIED,
        durationMs: 5,
      });

      await svc.testInstance(ORG_A, INSTANCE_ID, {});

      // Merged = metadata + vault (vault wins where keys overlap; no patch supplied)
      expect(validateAndRunSpy).toHaveBeenCalledWith('stripe', { apiKey: 'sk_test_vault' }, ORG_A);

      validateAndRunSpy.mockRestore();
    });

    it('throws NotFoundException when the instance does not exist in the org', async () => {
      const { svc } = build([], [buildStripeConnector()]);

      await expect(svc.testInstance(ORG_A, INSTANCE_ID, {})).rejects.toBeInstanceOf(NotFoundException);
    });

    it('enforces org-scoping: cross-org access returns 404 (not 200)', async () => {
      // Instance belongs to ORG_A; caller claims ORG_B
      const stripeInstance = buildStripeInstance({ organizationId: ORG_A });
      const { svc } = build([stripeInstance], [buildStripeConnector()]);

      await expect(svc.testInstance(ORG_B, INSTANCE_ID, {})).rejects.toBeInstanceOf(NotFoundException);
    });

    it('Vault 404 (secret missing) surfaces as NotFoundException — not a 500 ISE', async () => {
      // Regression guard for the production error:
      // "Vault READ failed (404)" → 500 InternalServerErrorException
      // when the SecretRef row exists in Postgres but Vault holds no value at the path
      // (e.g. after a dev-vault reset, or a failed create that wrote the DB row before
      // the Vault write completed). Should surface as a 404 NotFoundException so the
      // caller (canvas Edit-modal) can prompt the user to re-configure the connector.
      const stripeInstance = buildStripeInstance();
      const { svc, secretRefService } = build([stripeInstance], [buildStripeConnector()]);

      (secretRefService.resolve as jest.Mock).mockRejectedValueOnce(new VaultOperationError('Vault READ failed (404)', 404));

      await expect(svc.testInstance(ORG_A, INSTANCE_ID, {})).rejects.toBeInstanceOf(NotFoundException);
    });

    describe('a token that ends soon is renewed first, as for a run', () => {
      const setUp = () => {
        const built = build([buildStripeInstance()], [buildStripeConnector()]);
        const run = jest.spyOn(built.connectorRegistry, 'validateAndRun').mockResolvedValue({ status: CredentialTestStatusENUM.VERIFIED, durationMs: 1 });
        return { ...built, run };
      };
      const stored = (value: string) => JSON.stringify({ apiKey: value });

      it('and the test runs with the new one', async () => {
        const { svc, secretRefService, renewStoredToken, run } = setUp();
        (secretRefService.resolve as jest.Mock).mockResolvedValue(stored('old'));
        renewStoredToken.mockImplementation(() => {
          (secretRefService.resolve as jest.Mock).mockResolvedValue(stored('new'));
          return Promise.resolve();
        });
        await svc.testInstance(ORG_A, INSTANCE_ID, {});
        expect(renewStoredToken).toHaveBeenCalledWith(expect.objectContaining({ connectorInstanceId: INSTANCE_ID, connector: expect.objectContaining({ vendor: 'stripe' }) as unknown }));
        expect(run).toHaveBeenCalledWith('stripe', { apiKey: 'new' }, ORG_A);
      });

      it('also with one that has not reached the vault yet', async () => {
        const { svc, secretRefService, rotatedSecrets, run } = setUp();
        (secretRefService.resolve as jest.Mock).mockResolvedValue(stored('old'));
        jest.spyOn(rotatedSecrets, 'newest').mockResolvedValue(stored('kept in Redis'));
        await svc.testInstance(ORG_A, INSTANCE_ID, {});
        expect(run).toHaveBeenCalledWith('stripe', { apiKey: 'kept in Redis' }, ORG_A);
      });

      it('and the answer says why, when that fails', async () => {
        const { svc, secretRefService, renewStoredToken, run } = setUp();
        (secretRefService.resolve as jest.Mock).mockResolvedValue(stored('old'));
        renewStoredToken.mockRejectedValue(new ReconnectException(`token mint failed for ConnectorInstance ${INSTANCE_ID}: HTTP 400`, 'Sign in again.'));
        const refused = await svc.testInstance(ORG_A, INSTANCE_ID, {});
        expect(refused).toMatchObject({ status: CredentialTestStatusENUM.FAILED, reason: expect.stringMatching(/^The Stripe connection ".+" cannot be used\. Sign in again\.$/) as string });
        // Neither the answer of the vendor nor an id (svc-1009-07).
        renewStoredToken.mockRejectedValue(new ServiceUnavailableException(`token mint temporarily unavailable for ConnectorInstance ${INSTANCE_ID}: HTTP 503`));
        const later = await svc.testInstance(ORG_A, INSTANCE_ID, {});
        expect(later.reason).toBe('The access to Stripe could not be renewed just now. Try again in a moment.');
        expect(run).not.toHaveBeenCalled();
      });

      it('but what is entered now is tried all the same', async () => {
        const { svc, secretRefService, renewStoredToken, run } = setUp();
        (secretRefService.resolve as jest.Mock).mockResolvedValue(stored('old'));
        renewStoredToken.mockRejectedValue(new BadRequestException('Sign in again'));
        await svc.testInstance(ORG_A, INSTANCE_ID, { apiKey: 'entered' });
        expect(run).toHaveBeenCalledWith('stripe', { apiKey: 'entered' }, ORG_A);
      });

      it('and a fault of our own is none of the connection', async () => {
        const { svc, secretRefService, renewStoredToken } = setUp();
        (secretRefService.resolve as jest.Mock).mockResolvedValue(stored('old'));
        const fault = new Error('database down');
        renewStoredToken.mockRejectedValue(fault);
        await expect(svc.testInstance(ORG_A, INSTANCE_ID, {})).rejects.toBe(fault);
      });
    });

    it('new credentials can be tried when the stored ones are gone (svc-994-01)', async () => {
      const { svc, secretRefService, connectorRegistry } = build([buildStripeInstance()], [buildStripeConnector()]);
      (secretRefService.resolve as jest.Mock).mockRejectedValueOnce(new NotFoundException('SecretRef x not found or inactive'));
      const run = jest.spyOn(connectorRegistry, 'validateAndRun').mockResolvedValue({ status: CredentialTestStatusENUM.VERIFIED, durationMs: 1 });
      await svc.testInstance(ORG_A, INSTANCE_ID, { apiKey: 'sk_test_new' });
      expect(run).toHaveBeenCalledWith('stripe', expect.objectContaining({ apiKey: 'sk_test_new' }), ORG_A);
    });

    it('non-404 Vault errors (e.g. 503) propagate as-is — not swallowed', async () => {
      // Only "secret missing" (404) is mapped to NotFoundException. A 503 outage
      // or auth failure must still propagate so the caller sees the real error.
      const stripeInstance = buildStripeInstance();
      const { svc, secretRefService } = build([stripeInstance], [buildStripeConnector()]);

      const vaultErr = new VaultOperationError('Vault READ failed (503)', 503);
      (secretRefService.resolve as jest.Mock).mockRejectedValueOnce(vaultErr);

      await expect(svc.testInstance(ORG_A, INSTANCE_ID, {})).rejects.toBe(vaultErr);
    });

    it('vaultless NONE-mode instance: no vault resolve, merges metadata + patch', async () => {
      // generic_http/NONE instances have secretRefId=null — no vault to load.
      // authType must be set on multi-auth connector instances.
      const noneInstance = buildInstance({
        connectorId: GENERIC_HTTP_CONNECTOR_ID,
        authType: ConnectorAuthTypeENUM.NONE,
        secretRefId: null,
        metadata: { baseUrl: 'https://api.example.com' },
      });
      const { svc, secretRefService, connectorRegistry } = build([noneInstance], [buildGenericHttpConnector()]);

      const validateAndRunSpy = jest.spyOn(connectorRegistry, 'validateAndRun').mockResolvedValueOnce({
        status: CredentialTestStatusENUM.VERIFIED,
        durationMs: 3,
      });

      await svc.testInstance(ORG_A, INSTANCE_ID, { baseUrl: 'https://override.example.com' });

      // No vault resolve for NONE-mode
      expect(secretRefService.resolve).not.toHaveBeenCalled();
      // Patch wins over metadata
      expect(validateAndRunSpy).toHaveBeenCalledWith('generic_http', { baseUrl: 'https://override.example.com' }, ORG_A);

      validateAndRunSpy.mockRestore();
    });

    it('propagates BadRequestException from validateAndRun (shape validation failure)', async () => {
      const stripeInstance = buildStripeInstance();
      const { svc, secretRefService, connectorRegistry } = build([stripeInstance], [buildStripeConnector()]);

      (secretRefService.resolve as jest.Mock).mockResolvedValueOnce(JSON.stringify({ apiKey: 'sk_test_stored' }));

      const validateAndRunSpy = jest.spyOn(connectorRegistry, 'validateAndRun').mockRejectedValueOnce(new BadRequestException('Invalid credential shape'));

      await expect(svc.testInstance(ORG_A, INSTANCE_ID, {})).rejects.toBeInstanceOf(BadRequestException);

      validateAndRunSpy.mockRestore();
    });
  });

  // ---------------------------------------------------------------------------
  // delete() + OAuth token revocation (S10)
  // ---------------------------------------------------------------------------

  describe('delete — OAuth token revocation', () => {
    const SLACK_CONNECTOR_ID = 'cccccccc-1111-1111-1111-111111111111';
    const GOOGLE_CONNECTOR_ID = 'cccccccc-2222-2222-2222-222222222222';
    const AIRTABLE_CONNECTOR_ID = 'cccccccc-3333-3333-3333-333333333333';
    const API_KEY_CONNECTOR_ID = 'cccccccc-4444-4444-4444-444444444444';

    function buildSlackConnector(): Connector {
      return {
        connectorId: SLACK_CONNECTOR_ID,
        vendor: 'slack',
        displayName: 'Slack',
        category: ConnectorCategoryENUM.COMMUNICATIONS,
        icon: 'slack',
        authType: ConnectorAuthTypeENUM.BOT_TOKEN,
        allowedAuthTypes: [ConnectorAuthTypeENUM.BOT_TOKEN],
        docsUrl: null,
        status: ConnectorStatusENUM.GA,
        deprecationNote: null,
        standardFields: EMPTY_STANDARD_FIELDS,
      };
    }

    function buildGoogleConnector(): Connector {
      return {
        connectorId: GOOGLE_CONNECTOR_ID,
        vendor: 'google',
        displayName: 'Google',
        category: ConnectorCategoryENUM.OTHER,
        icon: 'google',
        authType: ConnectorAuthTypeENUM.GOOGLE_OAUTH2,
        allowedAuthTypes: [ConnectorAuthTypeENUM.GOOGLE_OAUTH2],
        docsUrl: null,
        status: ConnectorStatusENUM.GA,
        deprecationNote: null,
        standardFields: EMPTY_STANDARD_FIELDS,
      };
    }

    function buildAirtableConnector(): Connector {
      return {
        connectorId: AIRTABLE_CONNECTOR_ID,
        vendor: 'airtable',
        displayName: 'Airtable',
        category: ConnectorCategoryENUM.OTHER,
        icon: 'airtable',
        authType: ConnectorAuthTypeENUM.AIRTABLE_OAUTH2,
        allowedAuthTypes: [ConnectorAuthTypeENUM.AIRTABLE_OAUTH2],
        docsUrl: null,
        status: ConnectorStatusENUM.GA,
        deprecationNote: null,
        standardFields: EMPTY_STANDARD_FIELDS,
      };
    }

    function buildApiKeyConnector(): Connector {
      return {
        connectorId: API_KEY_CONNECTOR_ID,
        vendor: 'stripe',
        displayName: 'Stripe',
        category: ConnectorCategoryENUM.OTHER,
        icon: 'stripe',
        authType: ConnectorAuthTypeENUM.API_KEY,
        allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
        docsUrl: null,
        status: ConnectorStatusENUM.GA,
        deprecationNote: null,
        standardFields: EMPTY_STANDARD_FIELDS,
      };
    }

    function buildSlackInstance(): ConnectorInstance {
      return buildInstance({
        connectorInstanceId: INSTANCE_ID,
        connectorId: SLACK_CONNECTOR_ID,
        secretRefId: SECRET_REF_ID,
        authType: null,
        connector: buildSlackConnector(),
      });
    }

    function buildGoogleInstance(): ConnectorInstance {
      return buildInstance({
        connectorInstanceId: INSTANCE_ID,
        connectorId: GOOGLE_CONNECTOR_ID,
        secretRefId: SECRET_REF_ID,
        authType: null,
        connector: buildGoogleConnector(),
      });
    }

    function buildAirtableInstance(): ConnectorInstance {
      return buildInstance({
        connectorInstanceId: INSTANCE_ID,
        connectorId: AIRTABLE_CONNECTOR_ID,
        secretRefId: SECRET_REF_ID,
        authType: null,
        connector: buildAirtableConnector(),
      });
    }

    function buildApiKeyInstance(): ConnectorInstance {
      return buildInstance({
        connectorInstanceId: INSTANCE_ID,
        connectorId: API_KEY_CONNECTOR_ID,
        secretRefId: SECRET_REF_ID,
        authType: null,
        connector: buildApiKeyConnector(),
      });
    }

    let fetchMock: jest.Mock;

    beforeEach(() => {
      // Mock the global fetch used for revocation calls.
      fetchMock = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ ok: true }),
      });
      (globalThis as { fetch?: unknown }).fetch = fetchMock;
    });

    afterEach(() => {
      delete (globalThis as { fetch?: unknown }).fetch;
    });

    // -------------------------------------------------------------------------
    // Slack: issues auth.revoke call with bot token
    // -------------------------------------------------------------------------

    it('Slack (BOT_TOKEN): issues auth.revoke call and completes delete', async () => {
      const slackInstance = buildSlackInstance();
      const { svc, secretRefService, instanceWrite, events } = build([slackInstance], [buildSlackConnector()]);

      (secretRefService.resolve as jest.Mock).mockResolvedValueOnce(JSON.stringify({ botToken: 'xoxb-slack-token' }));

      await svc.delete(ORG_A, INSTANCE_ID, ACTOR);

      // Revocation fetch was called once targeting Slack's auth.revoke endpoint.
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = (fetchMock.mock.calls[0] ?? []) as [string, RequestInit];
      expect(url).toBe('https://slack.com/api/auth.revoke');
      expect(init.method).toBe('POST');
      expect((init.headers as Record<string, string>)?.['Authorization']).toBe('Bearer xoxb-slack-token');

      // Row must still be removed and event emitted.
      expect(instanceWrite.remove).toHaveBeenCalledTimes(1);
      expect(events.emit).toHaveBeenCalledWith('connector_instance.deleted', expect.objectContaining({ connectorInstanceId: INSTANCE_ID }));
    });

    // -------------------------------------------------------------------------
    // Google: issues revocation call with refresh token
    // -------------------------------------------------------------------------

    it('Google (GOOGLE_OAUTH2): issues token revocation call and completes delete', async () => {
      const googleInstance = buildGoogleInstance();
      const { svc, secretRefService, instanceWrite } = build([googleInstance], [buildGoogleConnector()]);

      (secretRefService.resolve as jest.Mock).mockResolvedValueOnce(JSON.stringify({ refreshToken: 'google-refresh-token', accessToken: 'google-access-token' }));

      await svc.delete(ORG_A, INSTANCE_ID, ACTOR);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = (fetchMock.mock.calls[0] ?? []) as [string, RequestInit];
      expect(url).toContain('https://oauth2.googleapis.com/revoke');
      // CONNECTORINS-1-11: the token rides in the form body, not the URL.
      expect(init.body as string).toContain(encodeURIComponent('google-refresh-token'));

      expect(instanceWrite.remove).toHaveBeenCalledTimes(1);
    });

    // -------------------------------------------------------------------------
    // Airtable: issues DELETE token revocation call
    // -------------------------------------------------------------------------

    it('Airtable (AIRTABLE_OAUTH2): issues token revocation call and completes delete', async () => {
      const airtableInstance = buildAirtableInstance();
      const { svc, secretRefService, instanceWrite } = build([airtableInstance], [buildAirtableConnector()]);

      (secretRefService.resolve as jest.Mock).mockResolvedValueOnce(JSON.stringify({ accessToken: 'airtable-access-token', refreshToken: 'airtable-refresh-token' }));

      await svc.delete(ORG_A, INSTANCE_ID, ACTOR);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = (fetchMock.mock.calls[0] ?? []) as [string, RequestInit];
      expect(url).toBe('https://airtable.com/oauth2/v1/token/revoke');
      expect(init.method).toBe('DELETE');
      expect((init.headers as Record<string, string>)?.['Authorization']).toBe('Bearer airtable-access-token');

      expect(instanceWrite.remove).toHaveBeenCalledTimes(1);
    });

    // -------------------------------------------------------------------------
    // Non-OAuth connector: no revocation call issued
    // -------------------------------------------------------------------------

    it('API_KEY connector: no revocation fetch call issued', async () => {
      const apiKeyInstance = buildApiKeyInstance();
      const { svc, instanceWrite } = build([apiKeyInstance], [buildApiKeyConnector()]);

      await svc.delete(ORG_A, INSTANCE_ID, ACTOR);

      // fetch should never be called for non-OAuth connectors.
      expect(fetchMock).not.toHaveBeenCalled();
      expect(instanceWrite.remove).toHaveBeenCalledTimes(1);
    });

    // -------------------------------------------------------------------------
    // Revocation failure: swallowed, delete still completes
    // -------------------------------------------------------------------------

    it('revocation failure is swallowed — delete still removes row and emits event', async () => {
      const slackInstance = buildSlackInstance();
      const { svc, secretRefService, instanceWrite, events } = build([slackInstance], [buildSlackConnector()]);

      (secretRefService.resolve as jest.Mock).mockResolvedValueOnce(JSON.stringify({ botToken: 'xoxb-revoke-fails' }));

      // Simulate a network failure on revocation.
      fetchMock.mockRejectedValueOnce(new Error('Network error'));

      // Delete must still succeed despite the fetch failure.
      await expect(svc.delete(ORG_A, INSTANCE_ID, ACTOR)).resolves.toBeUndefined();

      // Row was removed and event was emitted even though revocation failed.
      expect(instanceWrite.remove).toHaveBeenCalledTimes(1);
      expect(events.emit).toHaveBeenCalledWith('connector_instance.deleted', expect.objectContaining({ connectorInstanceId: INSTANCE_ID }));
    });

    // -------------------------------------------------------------------------
    // Revocation 4xx from provider: still completes the delete
    // -------------------------------------------------------------------------

    it('revocation 4xx from provider is logged and delete still completes', async () => {
      const slackInstance = buildSlackInstance();
      const { svc, secretRefService, instanceWrite } = build([slackInstance], [buildSlackConnector()]);

      (secretRefService.resolve as jest.Mock).mockResolvedValueOnce(JSON.stringify({ botToken: 'xoxb-already-revoked' }));

      // Provider returns 400 (token already revoked).
      fetchMock.mockResolvedValueOnce({ ok: false, status: 400, json: () => Promise.resolve({ ok: false, error: 'token_revoked' }) });

      await expect(svc.delete(ORG_A, INSTANCE_ID, ACTOR)).resolves.toBeUndefined();
      expect(instanceWrite.remove).toHaveBeenCalledTimes(1);
    });

    // -------------------------------------------------------------------------
    // CONNECTORINS-1-1 (HIGH) — revocation must dispatch on (vendor, authType),
    // never on authType alone.
    //
    // The seed catalog registers FOUR vendor/authType pairs that touch a
    // revocable authType: google/GOOGLE_OAUTH2, slack/BOT_TOKEN,
    // airtable/AIRTABLE_OAUTH2 — and telegram/BOT_TOKEN, which has no
    // revocation endpoint of its own but DOES store its live token under the
    // same 'botToken' key Slack's arm reads. An authType-only switch therefore
    // POSTs a Telegram bot token to slack.com as a Bearer header: cross-vendor
    // credential egress to an unrelated third party.
    //
    // These are negative controls: each asserts that a vendor which shares a
    // revocable authType but is NOT the arm's owner produces ZERO egress. They
    // fail (fetch called with the foreign vendor's token) against the
    // authType-only dispatch.
    // -------------------------------------------------------------------------
    describe('vendor gating (CONNECTORINS-1-1)', () => {
      function buildVendorConnector(vendor: string, authType: ConnectorAuthTypeENUM, connectorId: string): Connector {
        return {
          connectorId,
          vendor,
          displayName: vendor,
          category: ConnectorCategoryENUM.OTHER,
          icon: vendor,
          authType,
          allowedAuthTypes: [authType],
          docsUrl: null,
          status: ConnectorStatusENUM.GA,
          deprecationNote: null,
          standardFields: EMPTY_STANDARD_FIELDS,
        };
      }

      const FOREIGN_CONNECTOR_ID = 'cccccccc-5555-5555-5555-555555555555';

      /** The live-credential vault envelope each revocable authType stores. */
      const VAULT_BY_AUTHTYPE: Record<string, Record<string, string>> = {
        [ConnectorAuthTypeENUM.BOT_TOKEN]: { botToken: 'telegram-live-bot-token' },
        [ConnectorAuthTypeENUM.GOOGLE_OAUTH2]: { refreshToken: 'foreign-refresh-token' },
        [ConnectorAuthTypeENUM.AIRTABLE_OAUTH2]: { accessToken: 'foreign-access-token' },
      };

      it.each([
        // The shipped bug: telegram is a seeded BOT_TOKEN vendor.
        { vendor: 'telegram', authType: ConnectorAuthTypeENUM.BOT_TOKEN, owner: 'slack' },
        // Same hazard class on the other two arms — a future vendor seeded with
        // a revocable authType must not inherit another vendor's endpoint.
        { vendor: 'some-other-oauth-vendor', authType: ConnectorAuthTypeENUM.GOOGLE_OAUTH2, owner: 'google' },
        { vendor: 'some-other-oauth-vendor', authType: ConnectorAuthTypeENUM.AIRTABLE_OAUTH2, owner: 'airtable' },
      ])('$vendor ($authType) sends NO revocation request to the $owner endpoint', async ({ vendor, authType }) => {
        const connector = buildVendorConnector(vendor, authType, FOREIGN_CONNECTOR_ID);
        const instance = buildInstance({
          connectorId: FOREIGN_CONNECTOR_ID,
          secretRefId: SECRET_REF_ID,
          authType: null,
          connector,
        });
        const { svc, secretRefService, instanceWrite } = build([instance], [connector]);

        (secretRefService.resolve as jest.Mock).mockResolvedValueOnce(JSON.stringify(VAULT_BY_AUTHTYPE[authType]));

        await svc.delete(ORG_A, INSTANCE_ID, ACTOR);

        // ZERO outbound requests: no vendor arm owns this (vendor, authType) pair.
        expect(fetchMock).not.toHaveBeenCalled();
        // The delete itself still completes.
        expect(instanceWrite.remove).toHaveBeenCalledTimes(1);
      });

      it('telegram bot token never appears in any outbound request body, URL, or header', async () => {
        const telegram = buildVendorConnector('telegram', ConnectorAuthTypeENUM.BOT_TOKEN, FOREIGN_CONNECTOR_ID);
        const instance = buildInstance({ connectorId: FOREIGN_CONNECTOR_ID, secretRefId: SECRET_REF_ID, authType: null, connector: telegram });
        const { svc, secretRefService } = build([instance], [telegram]);

        (secretRefService.resolve as jest.Mock).mockResolvedValueOnce(JSON.stringify({ botToken: 'telegram-live-bot-token' }));

        await svc.delete(ORG_A, INSTANCE_ID, ACTOR);

        const everySentByte = JSON.stringify(fetchMock.mock.calls);
        expect(everySentByte).not.toContain('telegram-live-bot-token');
        expect(everySentByte).not.toContain('slack.com');
      });

      it('warns (rather than silently skipping) when a revocable authType has no vendor arm', async () => {
        const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        try {
          const telegram = buildVendorConnector('telegram', ConnectorAuthTypeENUM.BOT_TOKEN, FOREIGN_CONNECTOR_ID);
          const instance = buildInstance({ connectorId: FOREIGN_CONNECTOR_ID, secretRefId: SECRET_REF_ID, authType: null, connector: telegram });
          const { svc } = build([instance], [telegram]);

          await svc.delete(ORG_A, INSTANCE_ID, ACTOR);

          const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
          expect(warned).toContain('telegram');
        } finally {
          warnSpy.mockRestore();
        }
      });

      it('still revokes for the arm-owning vendor when the instance overrides authType (slack)', async () => {
        // Multi-auth slack instance whose instance.authType pins BOT_TOKEN.
        const slack = buildVendorConnector('slack', ConnectorAuthTypeENUM.BOT_TOKEN, SLACK_CONNECTOR_ID);
        const instance = buildInstance({
          connectorId: SLACK_CONNECTOR_ID,
          secretRefId: SECRET_REF_ID,
          authType: ConnectorAuthTypeENUM.BOT_TOKEN,
          connector: slack,
        });
        const { svc, secretRefService } = build([instance], [slack]);
        (secretRefService.resolve as jest.Mock).mockResolvedValueOnce(JSON.stringify({ botToken: 'xoxb-real-slack' }));

        await svc.delete(ORG_A, INSTANCE_ID, ACTOR);

        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url] = (fetchMock.mock.calls[0] ?? []) as [string];
        expect(url).toBe('https://slack.com/api/auth.revoke');
      });
    });

    // -------------------------------------------------------------------------
    // CONNECTORINS-1-11 (LOW) — the Google refresh token must not ride in the
    // request URL (proxy/access-log exposure); Google accepts it form-encoded.
    // -------------------------------------------------------------------------
    it('Google revocation carries the token in the POST body, not the URL query string', async () => {
      const googleInstance = buildGoogleInstance();
      const { svc, secretRefService } = build([googleInstance], [buildGoogleConnector()]);

      (secretRefService.resolve as jest.Mock).mockResolvedValueOnce(JSON.stringify({ refreshToken: 'google-refresh-token' }));

      await svc.delete(ORG_A, INSTANCE_ID, ACTOR);

      const [url, init] = (fetchMock.mock.calls[0] ?? []) as [string, RequestInit];
      expect(url).toBe('https://oauth2.googleapis.com/revoke');
      expect(url).not.toContain('google-refresh-token');
      expect(url).not.toContain('token=');
      expect(init.body as string).toBe(`token=${encodeURIComponent('google-refresh-token')}`);
      expect((init.headers as Record<string, string>)?.['Content-Type']).toBe('application/x-www-form-urlencoded');
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // CONNECTORINS-1-2 (HIGH) — delete() must retire the instance's SecretRef.
  //
  // For the ~40 non-revocable auth types nothing else ever retires it: the
  // credential stays decryptable in Vault indefinitely, and the row stays
  // isActive=true under the partial unique index UQ_secret_refs_org_name, so
  // re-creating an instance with the same name 409s on the SECRET name.
  // ───────────────────────────────────────────────────────────────────────────
  describe('delete — SecretRef retirement (CONNECTORINS-1-2)', () => {
    /** A ref this service minted to back the instance — the one delete owns. */
    function ownedRef() {
      return buildSecretRefRow({ secretRefId: SECRET_REF_ID, name: 'connector-instance:Production ADP' });
    }

    it('soft-deletes the backing SecretRef so the Vault credential stops being resolvable', async () => {
      const { svc, secretRefService } = build([buildInstance({ secretRefId: SECRET_REF_ID })]);
      (secretRefService.findActiveInOrg as jest.Mock).mockResolvedValue(ownedRef());

      await svc.delete(ORG_A, INSTANCE_ID, ACTOR);

      expect(secretRefService.softDelete).toHaveBeenCalledWith(ORG_A, SECRET_REF_ID, ACTOR);
    });

    it('retires the ref AFTER removing the instance row (FK connector_instances.secretRefId is ON DELETE RESTRICT)', async () => {
      const order: string[] = [];
      const { svc, secretRefService, instanceWrite } = build([buildInstance({ secretRefId: SECRET_REF_ID })]);
      (secretRefService.findActiveInOrg as jest.Mock).mockResolvedValue(ownedRef());
      instanceWrite.remove.mockImplementation(() => {
        order.push('remove');
        return Promise.resolve(undefined);
      });
      (secretRefService.softDelete as jest.Mock).mockImplementation(() => {
        order.push('softDelete');
        return Promise.resolve({ hardDeleted: true });
      });

      await svc.delete(ORG_A, INSTANCE_ID, ACTOR);

      expect(order).toEqual(['remove', 'softDelete']);
    });

    it('does not call softDelete for a vaultless instance (secretRefId null)', async () => {
      const { svc, secretRefService, instanceWrite } = build([buildInstance({ secretRefId: null })]);

      await svc.delete(ORG_A, INSTANCE_ID, ACTOR);

      expect(secretRefService.softDelete).not.toHaveBeenCalled();
      expect(instanceWrite.remove).toHaveBeenCalledTimes(1);
    });

    // A USER-OWNED ref — one the caller created in the secrets UI and linked via
    // dto.secretRefId (the path credentialValidation REQUIRES for BEARER /
    // BASIC_AUTH / NONE, and one the Assist create_connector_instance tool takes)
    // — must never be destroyed by an instance delete. It is not ours.
    //
    // SecretRefService.softDelete is NOT a sufficient guard here despite being
    // "binding-aware": its retain branch counts FlowSecretBinding rows, whose
    // only writer is flow.service.ts (flow → secret VARIABLE bindings). A
    // connector instance pointing at a ref creates no binding row, so a
    // user-owned ref referenced only by this instance counts 0 and takes the
    // HARD branch — m.remove(SecretRef) plus kvDeleteMetadata, the deliberately
    // irreversible all-versions Vault purge. Ownership must be decided HERE.
    it('never retires a user-owned ref — softDelete is not reached at all', async () => {
      const { svc, secretRefService, instanceWrite } = build([buildInstance({ secretRefId: SECRET_REF_ID })]);
      (secretRefService.findActiveInOrg as jest.Mock).mockResolvedValue(buildSecretRefRow({ secretRefId: SECRET_REF_ID, name: 'my-shared-api-key' }));

      await expect(svc.delete(ORG_A, INSTANCE_ID, ACTOR)).resolves.toBeUndefined();

      expect(secretRefService.softDelete).not.toHaveBeenCalled();
      expect(instanceWrite.remove).toHaveBeenCalledTimes(1);
    });

    it('retires a ref stranded under an OLD instance name (pre-rename-fix orphan)', async () => {
      // Instances renamed before the rename fix shipped still point at a ref
      // named for the old instance. It is service-owned and must still be
      // retired, so ownership is decided on the reserved-name PREFIX.
      const { svc, secretRefService } = build([buildInstance({ name: 'Current Name', secretRefId: SECRET_REF_ID })]);
      (secretRefService.findActiveInOrg as jest.Mock).mockResolvedValue(buildSecretRefRow({ secretRefId: SECRET_REF_ID, name: 'connector-instance:Some Older Name' }));

      await svc.delete(ORG_A, INSTANCE_ID, ACTOR);

      expect(secretRefService.softDelete).toHaveBeenCalledWith(ORG_A, SECRET_REF_ID, ACTOR);
    });

    it('does not retire when the ref cannot be read back (ownership unknown — fail safe)', async () => {
      const { svc, secretRefService, instanceWrite } = build([buildInstance({ secretRefId: SECRET_REF_ID })]);
      (secretRefService.findActiveInOrg as jest.Mock).mockResolvedValueOnce(null);

      await expect(svc.delete(ORG_A, INSTANCE_ID, ACTOR)).resolves.toBeUndefined();

      expect(secretRefService.softDelete).not.toHaveBeenCalled();
      expect(instanceWrite.remove).toHaveBeenCalledTimes(1);
    });

    it('an ownership lookup failure does not fail the delete, and retires nothing', async () => {
      const { svc, secretRefService, instanceWrite } = build([buildInstance({ secretRefId: SECRET_REF_ID })]);
      (secretRefService.findActiveInOrg as jest.Mock).mockRejectedValueOnce(new Error('replica down'));

      await expect(svc.delete(ORG_A, INSTANCE_ID, ACTOR)).resolves.toBeUndefined();

      expect(secretRefService.softDelete).not.toHaveBeenCalled();
      expect(instanceWrite.remove).toHaveBeenCalledTimes(1);
    });

    it('a softDelete failure is swallowed — the instance delete still completes and emits', async () => {
      const { svc, secretRefService, instanceWrite, events } = build([buildInstance({ secretRefId: SECRET_REF_ID })]);
      (secretRefService.findActiveInOrg as jest.Mock).mockResolvedValue(ownedRef());
      (secretRefService.softDelete as jest.Mock).mockRejectedValueOnce(new Error('vault unreachable'));

      await expect(svc.delete(ORG_A, INSTANCE_ID, ACTOR)).resolves.toBeUndefined();

      expect(instanceWrite.remove).toHaveBeenCalledTimes(1);
      expect(events.emit).toHaveBeenCalledWith('connector_instance.deleted', expect.objectContaining({ connectorInstanceId: INSTANCE_ID }));
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // Same ownership hazard on the ROTATION path, found while fixing 1-2.
  //
  // An instance can be created against a user's own secret (dto.secretRefId),
  // then have credsJson PATCHed onto it — which rotates to a freshly-minted
  // service ref and retires the old one. Retiring here meant markInactive
  // (the user's secret vanishes from the secrets UI) followed by softDelete,
  // whose hard branch purges it from Vault irreversibly. Neither may touch a
  // ref we did not mint.
  // ───────────────────────────────────────────────────────────────────────────
  describe('update — rotation never retires a caller-supplied SecretRef', () => {
    const OTHER_REF_ID = '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f';

    function s3InstanceOnUserRef(): ConnectorInstance {
      return {
        ...buildInstance({ connectorId: S3_CONNECTOR_ID, secretRefId: SECRET_REF_ID }),
        metadata: { region: 'us-east-1', bucket: 'my-data', accessKeyId: 'AKIA' + 'X'.repeat(16) },
      };
    }

    const fullCreds = { accessKeyId: 'AKIA' + 'Y'.repeat(16), secretAccessKey: 'y'.repeat(40), region: 'us-east-1', bucket: 'my-data' };

    it('does not deactivate or destroy a user-owned ref when rotating away from it', async () => {
      const { svc, secretRefService } = build([s3InstanceOnUserRef()], [buildS3Connector()]);
      (secretRefService.findActiveInOrg as jest.Mock).mockResolvedValue(buildSecretRefRow({ secretRefId: SECRET_REF_ID, name: 'my-shared-api-key' }));

      await svc.update(ORG_A, INSTANCE_ID, { credsJson: fullCreds }, ACTOR);

      expect(secretRefService.markInactive).not.toHaveBeenCalled();
      expect(secretRefService.softDelete).not.toHaveBeenCalled();
      // The rotation itself still happens — the instance moves to a ref of ours.
      expect(secretRefService.create).toHaveBeenCalled();
    });

    it.each([
      ['credentials typed by hand', { credsJson: fullCreds }],
      ['another secret', { secretRefId: OTHER_REF_ID }],
    ])('retires the secret of a sign-in when it is replaced by %s (svc-034-06, svc-033-04, svc-1003-03)', async (_by, dto) => {
      const { svc, secretRefService } = build([s3InstanceOnUserRef()], [buildS3Connector()]);
      secretRefService.findActiveInOrg.mockImplementation((_org: string, id: string) =>
        Promise.resolve(id === SECRET_REF_ID ? { ...buildSecretRefRow({ secretRefId: id, name: 'Zendesk OAuth' }), madeFor: SecretMadeForENUM.OAUTH } : buildSecretRefRow({ secretRefId: id, name: 'my-key' })),
      );

      await svc.update(ORG_A, INSTANCE_ID, dto, ACTOR, { managesSecrets: true });

      expect(secretRefService.markInactive).toHaveBeenCalledWith(expect.anything(), ORG_A, SECRET_REF_ID, ACTOR);
      expect(secretRefService.softDelete).toHaveBeenCalledWith(ORG_A, SECRET_REF_ID, ACTOR);
    });

    it('another secret does not retire one that a person made (svc-033-04)', async () => {
      const { svc, secretRefService } = build([s3InstanceOnUserRef()], [buildS3Connector()]);
      secretRefService.findActiveInOrg.mockImplementation((_org: string, id: string) => Promise.resolve(buildSecretRefRow({ secretRefId: id, name: 'my-key' })));

      await svc.update(ORG_A, INSTANCE_ID, { secretRefId: OTHER_REF_ID }, ACTOR, { managesSecrets: true });

      expect(secretRefService.markInactive).not.toHaveBeenCalled();
      expect(secretRefService.softDelete).not.toHaveBeenCalled();
    });

    it('still retires a service-owned ref when rotating away from it', async () => {
      const { svc, secretRefService } = build([s3InstanceOnUserRef()], [buildS3Connector()]);
      (secretRefService.findActiveInOrg as jest.Mock).mockResolvedValue(buildSecretRefRow({ secretRefId: SECRET_REF_ID, name: 'connector-instance:Production ADP' }));

      await svc.update(ORG_A, INSTANCE_ID, { credsJson: fullCreds }, ACTOR);

      expect(secretRefService.markInactive).toHaveBeenCalled();
      expect(secretRefService.softDelete).toHaveBeenCalledWith(ORG_A, SECRET_REF_ID, ACTOR);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // CONNECTORINS-1-3 (MED) — the rotate arm's `instance.secretRefId!`
  // ───────────────────────────────────────────────────────────────────────────
  describe('update — credsJsonPatch rotate on a credential-less instance (CONNECTORINS-1-3)', () => {
    it('rotates from an empty envelope instead of 404ing when secretRefId is null', async () => {
      // create() legally persists secretRefId=null when the caller supplies
      // neither credsJson nor secretRefId (the Assist create_connector_instance
      // tool does exactly this). Patching a secret in later must work.
      const bare = {
        ...buildInstance({ connectorId: SFTP_CONNECTOR_ID }),
        secretRefId: null,
        metadata: { host: 'sftp.example.com', username: 'svc', authMode: 'password' },
      } as ConnectorInstance;
      const { svc, secretRefService } = build([bare], [buildSftpConnector()]);
      // Faithful stand-in for the real SecretRefService.resolve, which throws
      // NotFoundException('SecretRef null not found or inactive') for a
      // non-existent id — the default '{}' stub would hide the defect entirely.
      (secretRefService.resolve as jest.Mock).mockImplementation((_org: string, id: unknown) => (typeof id === 'string' ? Promise.resolve('{}') : Promise.reject(new NotFoundException(`SecretRef ${String(id)} not found or inactive`))));

      await expect(svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { password: 'hunter2' } }, ACTOR)).resolves.toBeDefined();

      // No vault read was attempted for a null ref…
      expect(secretRefService.resolve).not.toHaveBeenCalled();
      // …and the patch landed in a freshly-created envelope.
      const created = callArg<{ value: string }>(secretRefService.create, 1);
      expect(JSON.parse(created.value)).toEqual({ password: 'hunter2' });
    });

    it('does not attempt markInactive when there was no previous ref', async () => {
      const bare = {
        ...buildInstance({ connectorId: SFTP_CONNECTOR_ID }),
        secretRefId: null,
        metadata: { host: 'sftp.example.com', username: 'svc', authMode: 'password' },
      } as ConnectorInstance;
      const { svc, secretRefService } = build([bare], [buildSftpConnector()]);

      await svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { password: 'hunter2' } }, ACTOR);

      expect(secretRefService.markInactive).not.toHaveBeenCalled();
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // CONNECTORINS-1-4 (MED) — create() atomicity
  // ───────────────────────────────────────────────────────────────────────────
  describe('create — SecretRef/instance atomicity (CONNECTORINS-1-4)', () => {
    function s3Dto(name = 'Prod S3'): CreateConnectorInstanceDTO {
      return {
        connectorId: S3_CONNECTOR_ID,
        name,
        credsJson: { accessKeyId: 'AKIA' + 'X'.repeat(16), secretAccessKey: 'x'.repeat(40), region: 'us-east-1', bucket: 'my-data' },
        environment: ConnectorEnvironmentENUM.PRODUCTION,
      };
    }

    it('writes the SecretRef and the instance row inside ONE transaction', async () => {
      const { svc, instanceWrite, secretRefService, transactionMock } = build([], [buildS3Connector()]);
      instanceWrite.findOne.mockResolvedValue(null);

      await svc.create(ORG_A, s3Dto(), ACTOR);

      expect(transactionMock).toHaveBeenCalledTimes(1);
      // It is the one that inserts the SecretRef, so a later instance-save
      // failure rolls the ref row back with it.
      expect(secretRefService.transactionWithNewSecrets).toHaveBeenCalledTimes(1);
      expect(secretRefService.create.mock.invocationCallOrder[0]).toBeGreaterThan(transactionMock.mock.invocationCallOrder[0]);
      expect(secretRefService.create.mock.invocationCallOrder[0]).toBeLessThan(instanceWrite.save.mock.invocationCallOrder[0]);
    });

    it('maps a UQ_connector_instances_org_name violation to the documented 409 (not a raw 500)', async () => {
      const { svc, instanceWrite } = build([], [buildS3Connector()]);
      instanceWrite.findOne.mockResolvedValue(null);
      // Replica lag / concurrent create: the name pre-check passed on the read
      // replica, the writer rejects.
      instanceWrite.save.mockRejectedValueOnce(Object.assign(new QueryFailedError('INSERT INTO connector_instances', [], new Error('duplicate key value violates unique constraint')), { code: '23505', constraint: 'UQ_connector_instances_org_name' }));

      const err = await svc.create(ORG_A, s3Dto(), ACTOR).then(
        () => {
          throw new Error('expected rejection');
        },
        (e: unknown) => e,
      );

      expect(err).toBeInstanceOf(ConflictException);
      expect((err as { response?: { code?: string } }).response?.code).toBe('CONNECTOR_INSTANCE_NAME_CONFLICT');
    });

    it.each(VAULT_REFUSALS)('svc-910-05: answers 503 when Vault refuses the credentials, and saves nothing: %s', async (_label, vaultErr) => {
      const { svc, instanceWrite, secretRefService } = build([], [buildS3Connector()]);
      instanceWrite.findOne.mockResolvedValue(null);
      (secretRefService.create as jest.Mock).mockRejectedValueOnce(vaultErr);
      await expect(svc.create(ORG_A, s3Dto(), ACTOR)).rejects.toMatchObject(CREDENTIALS_503('CREDENTIALS_NOT_STORED'));
      expect(instanceWrite.save).not.toHaveBeenCalled();
    });

    it.each([
      ['a locked vault', new ConflictException('VAULT_LOCKED')],
      ['a database error', new QueryFailedError('INSERT INTO secret_refs', [], new Error('deadlock detected'))],
    ])('svc-910-05: passes on %s', async (_label, cause) => {
      const { svc, instanceWrite, secretRefService } = build([], [buildS3Connector()]);
      instanceWrite.findOne.mockResolvedValue(null);
      (secretRefService.create as jest.Mock).mockRejectedValueOnce(cause);
      await expect(svc.create(ORG_A, s3Dto(), ACTOR)).rejects.toBe(cause);
    });

    it('propagates a non-uniqueness save failure unchanged', async () => {
      const { svc, instanceWrite } = build([], [buildS3Connector()]);
      instanceWrite.findOne.mockResolvedValue(null);
      instanceWrite.save.mockRejectedValueOnce(new Error('connection terminated'));

      await expect(svc.create(ORG_A, s3Dto(), ACTOR)).rejects.toThrow('connection terminated');
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // CONNECTORINS-1-5 (MED) — an authType-only PATCH must not silently no-op
  // CONNECTORINS-1-8 (LOW) — metadata + credsJsonPatch must not clobber
  // ───────────────────────────────────────────────────────────────────────────
  describe('update — authType and metadata guards (CONNECTORINS-1-5 / 1-8)', () => {
    function httpInstance(authType: ConnectorAuthTypeENUM): ConnectorInstance {
      return {
        ...buildInstance({ connectorId: GENERIC_HTTP_CONNECTOR_ID }),
        authType,
        metadata: { authType: 'NONE' },
        secretRefId: null,
      };
    }

    it('rejects a PATCH that changes authType without a full credsJson', async () => {
      const { svc, instanceWrite, events } = build([httpInstance(ConnectorAuthTypeENUM.NONE)], [buildGenericHttpConnector()]);

      await expect(svc.update(ORG_A, INSTANCE_ID, { authType: ConnectorAuthTypeENUM.BEARER }, ACTOR)).rejects.toBeInstanceOf(BadRequestException);

      // The silent-success symptom: no row save, no `updated` event.
      expect(instanceWrite.save).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('accepts an authType echo that matches the instance (no mode change)', async () => {
      const { svc } = build([httpInstance(ConnectorAuthTypeENUM.NONE)], [buildGenericHttpConnector()]);

      await expect(svc.update(ORG_A, INSTANCE_ID, { authType: ConnectorAuthTypeENUM.NONE, enabled: false }, ACTOR)).resolves.toBeDefined();
    });

    it('still rejects authType alongside credsJsonPatch with the credsJsonPatch-specific message', async () => {
      const { svc } = build([httpInstance(ConnectorAuthTypeENUM.NONE)], [buildGenericHttpConnector()]);

      await expect(svc.update(ORG_A, INSTANCE_ID, { authType: ConnectorAuthTypeENUM.BEARER, credsJsonPatch: { headerName: 'X-Key' } }, ACTOR)).rejects.toThrow(/credsJsonPatch cannot change auth mode/);
    });

    it('rejects metadata combined with credsJsonPatch instead of silently clobbering the validated merge', async () => {
      const { svc, instanceWrite } = build([httpInstance(ConnectorAuthTypeENUM.NONE)], [buildGenericHttpConnector()]);

      await expect(svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { headerName: 'X-Key' }, metadata: { headerName: 'clobbered', injected: true } }, ACTOR)).rejects.toBeInstanceOf(BadRequestException);

      expect(instanceWrite.save).not.toHaveBeenCalled();
    });

    it('metadata alone (no credsJsonPatch) still replaces metadata as before', async () => {
      const { svc, instanceWrite } = build([httpInstance(ConnectorAuthTypeENUM.NONE)], [buildGenericHttpConnector()]);

      await svc.update(ORG_A, INSTANCE_ID, { metadata: { region: 'eu-west-1' } }, ACTOR);

      const saveArg = callArg<ConnectorInstance>(instanceWrite.save);
      expect(saveArg.metadata).toEqual({ region: 'eu-west-1' });
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // CONNECTORINS-1-6 (MED) — a caller-supplied secretRefId must exist in :orgId
  // ───────────────────────────────────────────────────────────────────────────
  describe('secretRefId ownership validation (CONNECTORINS-1-6)', () => {
    const FOREIGN_REF_ID = '99999999-8888-7777-6666-555555555555';

    it('create rejects a secretRefId that does not resolve within the org', async () => {
      const { svc, instanceWrite, secretRefService } = build([], [buildS3Connector()]);
      instanceWrite.findOne.mockResolvedValue(null);
      // Org-scoped lookup misses → the ref belongs to another org (or is gone).
      (secretRefService.findActiveInOrg as jest.Mock).mockResolvedValueOnce(null);

      await expect(svc.create(ORG_A, { connectorId: S3_CONNECTOR_ID, name: 'Borrowed', secretRefId: FOREIGN_REF_ID, environment: ConnectorEnvironmentENUM.PRODUCTION }, ACTOR, { managesSecrets: true })).rejects.toBeInstanceOf(NotFoundException);

      expect(instanceWrite.save).not.toHaveBeenCalled();
    });

    it('create validates the ref against the REQUEST org, never the caller-supplied one', async () => {
      const { svc, instanceWrite, secretRefService } = build([], [buildS3Connector()]);
      instanceWrite.findOne.mockResolvedValue(null);
      (secretRefService.findActiveInOrg as jest.Mock).mockResolvedValue(buildSecretRefRow({ secretRefId: SECRET_REF_ID, name: 'my-shared-api-key' }));

      await svc.create(ORG_A, { connectorId: S3_CONNECTOR_ID, name: 'Own ref', secretRefId: SECRET_REF_ID, environment: ConnectorEnvironmentENUM.PRODUCTION }, ACTOR, { managesSecrets: true });

      expect(secretRefService.findActiveInOrg).toHaveBeenCalledWith(ORG_A, SECRET_REF_ID);
    });

    it('update rejects a cross-org secretRefId', async () => {
      const { svc, instanceWrite, secretRefService } = build();
      (secretRefService.findActiveInOrg as jest.Mock).mockResolvedValueOnce(null);

      await expect(svc.update(ORG_A, INSTANCE_ID, { secretRefId: FOREIGN_REF_ID }, ACTOR, { managesSecrets: true })).rejects.toBeInstanceOf(NotFoundException);

      expect(instanceWrite.save).not.toHaveBeenCalled();
    });

    describe('svc-994-04: who may not manage secrets cannot link one', () => {
      const REFUSED = { status: 403, response: { code: 'SECRET_MANAGE_REQUIRED' } };

      it('to a new connection, and learns nothing about it', async () => {
        const { svc, instanceWrite, secretRefService } = build([], [buildS3Connector()]);
        instanceWrite.findOne.mockResolvedValue(null);
        await expect(svc.create(ORG_A, { connectorId: S3_CONNECTOR_ID, name: 'Own ref', secretRefId: SECRET_REF_ID, environment: ConnectorEnvironmentENUM.PRODUCTION }, ACTOR)).rejects.toMatchObject(REFUSED);
        expect(secretRefService.findActiveInOrg).not.toHaveBeenCalled();
        expect(instanceWrite.save).not.toHaveBeenCalled();
      });

      it('to a connection that is there, but may send the one that it has', async () => {
        const { svc, instanceWrite, secretRefService } = build([buildInstance({ secretRefId: SECRET_REF_ID })]);
        secretRefService.findActiveInOrg.mockResolvedValue(buildSecretRefRow({ secretRefId: SECRET_REF_ID, name: 'mine' }));
        await expect(svc.update(ORG_A, INSTANCE_ID, { secretRefId: FOREIGN_REF_ID }, ACTOR)).rejects.toMatchObject(REFUSED);
        expect(instanceWrite.save).not.toHaveBeenCalled();
        await svc.update(ORG_A, INSTANCE_ID, { secretRefId: SECRET_REF_ID, enabled: false }, ACTOR);
        expect(instanceWrite.save).toHaveBeenCalledTimes(1);
      });
    });

    it('create without a caller-supplied secretRefId performs no ref lookup', async () => {
      const { svc, instanceWrite, secretRefService } = build([], [buildS3Connector()]);
      instanceWrite.findOne.mockResolvedValue(null);

      await svc.create(ORG_A, { connectorId: S3_CONNECTOR_ID, name: 'Vaultless', environment: ConnectorEnvironmentENUM.PRODUCTION }, ACTOR);

      expect(secretRefService.findActiveInOrg).not.toHaveBeenCalled();
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // CONNECTORINS-1-7 (LOW) — listUsage id-filter semantics
  // ───────────────────────────────────────────────────────────────────────────
  describe('listUsage — explicit-but-empty id filter (CONNECTORINS-1-7)', () => {
    it('returns [] for an explicitly empty ids list rather than every instance in the org', async () => {
      // `?ids=,,` parses to [] in the controller. Falling back to "all of org"
      // is the opposite of what the caller asked for.
      const { svc } = build([buildInstance(), buildInstance({ connectorInstanceId: INSTANCE_ID_2, name: 'Second' })]);

      await expect(svc.listUsage(ORG_A, [])).resolves.toEqual([]);
    });

    it('omitted ids (undefined) still reports every instance in the org', async () => {
      const { svc } = build([buildInstance(), buildInstance({ connectorInstanceId: INSTANCE_ID_2, name: 'Second' })]);

      const result = await svc.listUsage(ORG_A);
      expect(result).toHaveLength(2);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // CONNECTORINS-1-9 (LOW) — a rename must carry the backing SecretRef's name
  // ───────────────────────────────────────────────────────────────────────────
  describe('update — rename carries the backing SecretRef name (CONNECTORINS-1-9)', () => {
    it('renames the service-created ref so the old instance name is reusable', async () => {
      const instance = buildInstance({ name: 'Old Name', secretRefId: SECRET_REF_ID });
      const { svc, secretRefService } = build([instance]);
      (secretRefService.findActiveInOrg as jest.Mock).mockResolvedValue(buildSecretRefRow({ secretRefId: SECRET_REF_ID, name: 'connector-instance:Old Name' }));

      await svc.update(ORG_A, INSTANCE_ID, { name: 'New Name' }, ACTOR);

      expect(secretRefService.update).toHaveBeenCalledWith(ORG_A, SECRET_REF_ID, { name: 'connector-instance:New Name' }, ACTOR);
    });

    it('leaves a user-owned / shared ref alone (name does not follow the service convention)', async () => {
      const instance = buildInstance({ name: 'Old Name', secretRefId: SECRET_REF_ID });
      const { svc, secretRefService } = build([instance]);
      (secretRefService.findActiveInOrg as jest.Mock).mockResolvedValue(buildSecretRefRow({ secretRefId: SECRET_REF_ID, name: 'my-shared-api-key' }));

      await svc.update(ORG_A, INSTANCE_ID, { name: 'New Name' }, ACTOR);

      expect(secretRefService.update).not.toHaveBeenCalled();
    });

    it('a failing ref rename does not fail the instance rename', async () => {
      const instance = buildInstance({ name: 'Old Name', secretRefId: SECRET_REF_ID });
      const { svc, secretRefService, instanceWrite } = build([instance]);
      (secretRefService.findActiveInOrg as jest.Mock).mockResolvedValue(buildSecretRefRow({ secretRefId: SECRET_REF_ID, name: 'connector-instance:Old Name' }));
      (secretRefService.update as jest.Mock).mockRejectedValueOnce(new ConflictException('A secret with that name already exists in this organization'));

      await expect(svc.update(ORG_A, INSTANCE_ID, { name: 'New Name' }, ACTOR)).resolves.toBeDefined();
      expect(instanceWrite.save).toHaveBeenCalled();
    });

    it('an update that does not rename never touches the ref', async () => {
      const { svc, secretRefService } = build([buildInstance({ name: 'Same', secretRefId: SECRET_REF_ID })]);

      await svc.update(ORG_A, INSTANCE_ID, { enabled: false }, ACTOR);

      expect(secretRefService.update).not.toHaveBeenCalled();
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // CONNECTORINS-1-10 (LOW) — the no-op comparison must be order-independent
  // for nested objects, as its docblock claims.
  // ───────────────────────────────────────────────────────────────────────────
  describe('update — no-op detection is structural for nested metadata (CONNECTORINS-1-10)', () => {
    function ollamaInstanceWith(metadata: Record<string, unknown>): ConnectorInstance {
      return {
        ...buildInstance({ connectorId: OLLAMA_CONNECTOR_ID }),
        authType: ConnectorAuthTypeENUM.OLLAMA_CONNECTION,
        metadata,
        secretRefId: null,
      };
    }

    it('a nested object whose keys arrive in a different order is still a no-op', async () => {
      // jsonb round-trips object keys in storage order; the client sends its own.
      const stored = { baseUrl: 'https://ollama.example.com', options: { temperature: 0.2, topP: 0.9 } };
      const { svc, instanceWrite, events } = build([ollamaInstanceWith(stored)], [buildOllamaConnector()]);

      await svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { options: { topP: 0.9, temperature: 0.2 } } }, ACTOR);

      expect(instanceWrite.save).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('a genuinely different nested value is still detected as a change', async () => {
      const stored = { baseUrl: 'https://ollama.example.com', options: { temperature: 0.2, topP: 0.9 } };
      const { svc, instanceWrite } = build([ollamaInstanceWith(stored)], [buildOllamaConnector()]);

      await svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { options: { topP: 0.9, temperature: 0.7 } } }, ACTOR);

      expect(instanceWrite.save).toHaveBeenCalled();
    });

    it('array order remains significant (arrays are ordered values, not bags)', async () => {
      const stored = { baseUrl: 'https://ollama.example.com', stop: ['a', 'b'] };
      const { svc, instanceWrite } = build([ollamaInstanceWith(stored)], [buildOllamaConnector()]);

      await svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { stop: ['b', 'a'] } }, ACTOR);

      expect(instanceWrite.save).toHaveBeenCalled();
    });
  });
});

// ─── SSRF host extraction parsers (Bug C follow-up) ──────────────────────────
describe('credential host parsers', () => {
  describe('parseHostPort', () => {
    it('strips the port from host:port', () => {
      expect(parseHostPort('db.example.com:5432')).toBe('db.example.com');
    });
    it('returns the host unchanged when there is no port', () => {
      expect(parseHostPort('db.example.com')).toBe('db.example.com');
    });
    it('handles an IPv4 literal with a port', () => {
      expect(parseHostPort('10.0.0.1:27017')).toBe('10.0.0.1');
    });
    it('keeps the brackets for an IPv6 literal so https://${host} stays valid', () => {
      expect(parseHostPort('[::1]:27017')).toBe('[::1]');
    });
    it('trims surrounding whitespace', () => {
      expect(parseHostPort('  host:1  ')).toBe('host');
    });
    it('returns null for an empty token', () => {
      expect(parseHostPort('   ')).toBeNull();
    });
  });

  describe('parseMongoConnectionHosts', () => {
    it('extracts a single host', () => {
      expect(parseMongoConnectionHosts('mongodb://10.0.0.1:27017/app')).toEqual(['10.0.0.1']);
    });
    it('extracts every host from a comma-separated replica-set list', () => {
      expect(parseMongoConnectionHosts('mongodb://h1:27017,h2:27017,h3/app')).toEqual(['h1', 'h2', 'h3']);
    });
    it('strips embedded user:pass credentials before the host', () => {
      expect(parseMongoConnectionHosts('mongodb://user:p%40ss@169.254.169.254:27017/app')).toEqual(['169.254.169.254']);
    });
    it('handles mongodb+srv (single host, no port)', () => {
      expect(parseMongoConnectionHosts('mongodb+srv://cluster.example.com/app?retryWrites=true')).toEqual(['cluster.example.com']);
    });
    it('returns [] for a non-mongodb URI (does not fail open)', () => {
      expect(parseMongoConnectionHosts('https://evil.example.com/')).toEqual([]);
    });
    it('returns [] for garbage', () => {
      expect(parseMongoConnectionHosts('not a uri')).toEqual([]);
    });
    it('strips userinfo via the LAST @ — a double-@ decoy cannot mask the real host (SSRF bypass regression)', () => {
      expect(parseMongoConnectionHosts('mongodb://decoy@public.host:27017@169.254.169.254/db')).toEqual(['169.254.169.254']);
    });
    it('strips a single userinfo @ correctly', () => {
      expect(parseMongoConnectionHosts('mongodb://user:p%40ss@10.0.0.1:27017/db')).toEqual(['10.0.0.1']);
    });
  });
});

// ─── SSRF dispatcher for schema-registered host / URL / connection-string vendors ──
// These vendors reach the runner with a user-supplied host/URL. The dispatcher is
// `enforceSchemaRegisteredUrlSsrfGuard`; assertPublicUrlAsync is the DNS-resolving
// check (mocked here to simulate a private/metadata resolution).
//
// CONNSAVE-SSRF: this block used to drive the dispatcher through `svc.create()`,
// because create was where it ran. Save no longer runs it — the dispatcher now runs
// at EGRESS (resolveCredentialsEnvelope → guardEgress, covered in
// connectorInstanceInternal.service.spec.ts) and on the two probe surfaces. The
// per-vendor host-EXTRACTION coverage below (mongodb connection strings and their
// bypass shapes, SRV resolution, kafka broker lists, subdomain-built hosts) is
// unchanged and independent of the entry point, so each test now calls the
// dispatcher directly with the same vendor + creds the save path would have handed it.
describe('schema-registered host/URL SSRF dispatcher (egress gate)', () => {
  beforeEach(() => {
    assertPublicUrlAsync.mockReset();
    // enforceUrlSsrfGuard uses assertPublicUrlSync in non-production. Reset both.
    assertPublicUrlSync.mockReset();
    // Reset the SRV mock: default to empty array (no SRV targets) so existing
    // tests that use mongodb:// (not mongodb+srv://) are unaffected.
    mockResolveSrv.mockReset();
    mockResolveSrv.mockResolvedValue([]);
  });

  /** The dispatcher under test, wired exactly as the egress path wires it. */
  function guard() {
    return build([], []).ssrfGuard;
  }

  it('rejects a mongodb connectionString whose host resolves to a private/metadata address', async () => {
    assertPublicUrlAsync.mockRejectedValue(new Error('blocked'));
    assertPublicUrlSync.mockImplementation(() => {
      throw new Error('host not allowed');
    });
    await expect(guard().enforceSchemaRegisteredUrlSsrfGuard('mongodb', { connectionString: 'mongodb://169.254.169.254:27017/app' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects an unparseable mongodb connectionString (fails closed, never reaches the runner)', async () => {
    assertPublicUrlAsync.mockResolvedValue(undefined);
    await expect(guard().enforceSchemaRegisteredUrlSsrfGuard('mongodb', { connectionString: 'http://evil.example.com/' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('guards EVERY kafka broker — a private host later in the list is still rejected', async () => {
    // First broker public (resolves), second broker private (rejects).
    assertPublicUrlAsync.mockImplementation((url: string) => (url.includes('10.0.0.5') ? Promise.reject(new Error('blocked')) : Promise.resolve(undefined)));
    // In non-production, assertPublicUrlSync is used; mirror the async mock.
    assertPublicUrlSync.mockImplementation((url: string) => {
      if (url.includes('10.0.0.5')) throw new Error('host not allowed');
    });
    await expect(guard().enforceSchemaRegisteredUrlSsrfGuard('kafka', { brokers: 'public.example.com:9092,10.0.0.5:9092', saslMechanism: 'PLAIN', username: 'u', password: 'p' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a redis-streams private host (bare-host case)', async () => {
    assertPublicUrlAsync.mockRejectedValue(new Error('blocked'));
    assertPublicUrlSync.mockImplementation(() => {
      throw new Error('host not allowed');
    });
    await expect(guard().enforceSchemaRegisteredUrlSsrfGuard('redis-streams', { host: '10.0.0.1', port: 6379 })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a salesforce myDomainUrl that resolves to a private address (URL case, was @IsUrl-only)', async () => {
    // enforceUrlSsrfGuard uses assertPublicUrlAsync in production and assertPublicUrlSync
    // in non-production. Set up both so the guard fires in the test environment.
    assertPublicUrlAsync.mockRejectedValue(new Error('blocked'));
    assertPublicUrlSync.mockImplementation(() => {
      throw new Error('host not allowed');
    });
    await expect(guard().enforceSchemaRegisteredUrlSsrfGuard('salesforce', { myDomainUrl: 'https://10.0.0.1/', consumerKey: 'k', consumerSecret: 's' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a mongodb double-@ bypass attempt — the gate checks the REAL host, not the decoy', async () => {
    // Reject ONLY the real private host. If the parser were bypassable it would check the
    // public decoy `public.host`, which resolves, and the guard would wrongly pass.
    assertPublicUrlAsync.mockImplementation((url: string) => (url.includes('169.254.169.254') ? Promise.reject(new Error('blocked')) : Promise.resolve(undefined)));
    await expect(guard().enforceSchemaRegisteredUrlSsrfGuard('mongodb', { connectionString: 'mongodb://decoy@public.host:27017@169.254.169.254/db' })).rejects.toBeInstanceOf(BadRequestException);
  });

  // ─── mongodb+srv:// SRV-target SSRF guard (runner-26-F1 / H27) ──────────────
  // The seed host in a mongodb+srv:// URI may be public while SRV records for
  // _mongodb._tcp.<seed> resolve to internal/metadata targets. The guard MUST
  // resolve the SRV records and reject if any target resolves to a blocked address.

  it('rejects mongodb+srv:// when the SRV target host resolves to a private address (link-local)', async () => {
    // Seed host check passes (public), but the SRV target is an internal host
    // that assertPublicUrlAsync will reject.
    mockResolveSrv.mockResolvedValueOnce([{ name: 'internal.corp.example.com', port: 27017, priority: 0, weight: 0 }]);
    assertPublicUrlAsync.mockImplementation((url: string) => (url.includes('internal.corp.example.com') ? Promise.reject(new Error('host not allowed')) : Promise.resolve(undefined)));
    await expect(guard().enforceSchemaRegisteredUrlSsrfGuard('mongodb', { connectionString: 'mongodb+srv://seed.example.com/db' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects mongodb+srv:// when ANY SRV target is private (not just the first)', async () => {
    // Two SRV targets; the second is private.
    mockResolveSrv.mockResolvedValueOnce([
      { name: 'public-node.example.com', port: 27017, priority: 0, weight: 10 },
      { name: '169.254.169.254.evil.com', port: 27017, priority: 0, weight: 10 },
    ]);
    assertPublicUrlAsync.mockImplementation((url: string) => (url.includes('169.254.169.254.evil.com') ? Promise.reject(new Error('host not allowed')) : Promise.resolve(undefined)));
    await expect(guard().enforceSchemaRegisteredUrlSsrfGuard('mongodb', { connectionString: 'mongodb+srv://cluster.example.com/db' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects mongodb+srv:// when resolveSrv itself fails (fail closed — SRV lookup error)', async () => {
    // If DNS SRV lookup fails entirely, the guard must reject rather than pass
    // (fail-closed). A network error / SERVFAIL is treated as a blocked host.
    mockResolveSrv.mockRejectedValueOnce(new Error('ENOTFOUND'));
    assertPublicUrlAsync.mockResolvedValue(undefined); // seed host check passes
    await expect(guard().enforceSchemaRegisteredUrlSsrfGuard('mongodb', { connectionString: 'mongodb+srv://unresolvable.example.com/db' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('allows mongodb+srv:// with the REAL Atlas DNS shape — seed unresolvable, SRV targets public', async () => {
    // De-masked (roulette credssrf F1). This used to resolve assertPublicUrlAsync
    // for EVERY host including the seed, which is not a shape that occurs: an
    // Atlas seedlist name publishes SRV/TXT and no A/AAAA, so a DNS-resolving
    // check on it ENOTFOUNDs. Mocking the seed as resolvable is what hid the fact
    // that every legitimate +srv URI was being 400'd in deployed envs.
    mockResolveSrv.mockResolvedValueOnce([
      { name: 'rs0-0.example.com', port: 27017, priority: 0, weight: 0 },
      { name: 'rs0-1.example.com', port: 27017, priority: 0, weight: 0 },
    ]);
    assertPublicUrlAsync.mockImplementation((url: string) => (url.includes('cluster.atlas.example.com') ? Promise.reject(new Error('connectionString: host not allowed')) : Promise.resolve(undefined)));
    await expect(guard().enforceSchemaRegisteredUrlSsrfGuard('mongodb', { connectionString: 'mongodb+srv://cluster.atlas.example.com/db' })).resolves.toBeUndefined();
  });

  it('rejects a mongodb+srv:// seed that is a literal private IP (no-DNS shape check kept)', async () => {
    // The F1 relaxation drops only the seed's A/AAAA lookup. The shape checks
    // that need no DNS still run, via the REAL assertPublicUrlSync — so this must
    // reject even though assertPublicUrlAsync resolves everything and the SRV
    // answer is clean.
    assertPublicUrlSync.mockImplementation((url: string) => {
      if (url.includes('10.0.0.1')) throw new Error('connectionString: host not allowed');
    });
    mockResolveSrv.mockResolvedValueOnce([{ name: 'rs0-0.example.com', port: 27017, priority: 0, weight: 0 }]);
    assertPublicUrlAsync.mockResolvedValue(undefined);
    await expect(guard().enforceSchemaRegisteredUrlSsrfGuard('mongodb', { connectionString: 'mongodb+srv://10.0.0.1/db' })).rejects.toBeInstanceOf(BadRequestException);
    expect(mockResolveSrv).not.toHaveBeenCalled();
  });

  it('rejects a kafka broker entry containing "@" (no userinfo allowed; fails closed)', async () => {
    // assertPublicUrlAsync resolves everything — rejection must come from the @ pre-check.
    assertPublicUrlAsync.mockResolvedValue(undefined);
    await expect(guard().enforceSchemaRegisteredUrlSsrfGuard('kafka', { brokers: '10.0.0.1@safe.com:9092', saslMechanism: 'PLAIN', username: 'u', password: 'p' })).rejects.toBeInstanceOf(BadRequestException);
  });

  // ─── P0.1 defense-in-depth: vendors added in Task 1.1 ────────────────────

  it('rejects an activecampaign accountUrl that resolves to a private address (URL case)', async () => {
    assertPublicUrlAsync.mockRejectedValue(new Error('blocked'));
    assertPublicUrlSync.mockImplementation(() => {
      throw new Error('host not allowed');
    });
    await expect(guard().enforceSchemaRegisteredUrlSsrfGuard('activecampaign', { accountUrl: 'https://10.0.0.1/', apiKey: 'k' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects an allowlisted datadog site whose api.${site} resolves to a private address (host case)', async () => {
    // ssrf-2: datadog now gates `site` on a closed allowlist and DNS-guards
    // api.${site}. Use a REAL allowlisted site so the DNS layer (assertPublicUrlAsync)
    // is what rejects here — the OFF-allowlist rejection path (e.g. 169.254.169.254)
    // is covered in the realResolver spec.
    assertPublicUrlAsync.mockRejectedValue(new Error('blocked'));
    await expect(guard().enforceSchemaRegisteredUrlSsrfGuard('datadog', { site: 'us3.datadoghq.com', apiKey: 'k', appKey: 'ak' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a freshdesk subdomain that constructs a privately-resolving host', async () => {
    assertPublicUrlAsync.mockRejectedValue(new Error('blocked'));
    await expect(guard().enforceSchemaRegisteredUrlSsrfGuard('freshdesk', { subdomain: 'internal', apiKey: 'k' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a freshservice domain that constructs a privately-resolving host', async () => {
    assertPublicUrlAsync.mockRejectedValue(new Error('blocked'));
    await expect(guard().enforceSchemaRegisteredUrlSsrfGuard('freshservice', { domain: 'internal', apiKey: 'k' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a servicenow instance that constructs a privately-resolving host', async () => {
    assertPublicUrlAsync.mockRejectedValue(new Error('blocked'));
    await expect(guard().enforceSchemaRegisteredUrlSsrfGuard('servicenow', { instance: 'internal', username: 'u', password: 'p' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a chargebee site that constructs a privately-resolving host', async () => {
    assertPublicUrlAsync.mockRejectedValue(new Error('blocked'));
    await expect(guard().enforceSchemaRegisteredUrlSsrfGuard('chargebee', { site: 'internal', apiKey: 'k' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a maxio subdomain that constructs a privately-resolving host', async () => {
    assertPublicUrlAsync.mockRejectedValue(new Error('blocked'));
    await expect(guard().enforceSchemaRegisteredUrlSsrfGuard('maxio', { subdomain: 'internal', apiKey: 'k' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a wufoo subdomain that constructs a privately-resolving host', async () => {
    assertPublicUrlAsync.mockRejectedValue(new Error('blocked'));
    await expect(guard().enforceSchemaRegisteredUrlSsrfGuard('wufoo', { subdomain: 'internal', apiKey: 'k' })).rejects.toBeInstanceOf(BadRequestException);
  });

  // ─── P0.1 allow-path (paired with each reject above) ─────────────────────
  // Each test resets assertPublicUrlAsync to resolve (public host), verifying the
  // guard PASSES THROUGH — a future regression that always-throws is caught here.

  it('allows activecampaign with a public-resolving accountUrl', async () => {
    assertPublicUrlAsync.mockResolvedValue(undefined);
    await expect(guard().enforceSchemaRegisteredUrlSsrfGuard('activecampaign', { accountUrl: 'https://myco.api-us1.com', apiKey: 'k' })).resolves.toBeUndefined();
  });

  it('allows datadog with a public-resolving site', async () => {
    assertPublicUrlAsync.mockResolvedValue(undefined);
    await expect(guard().enforceSchemaRegisteredUrlSsrfGuard('datadog', { site: 'datadoghq.com', apiKey: 'k', appKey: 'ak' })).resolves.toBeUndefined();
  });

  it('allows freshdesk with a public-resolving subdomain', async () => {
    assertPublicUrlAsync.mockResolvedValue(undefined);
    await expect(guard().enforceSchemaRegisteredUrlSsrfGuard('freshdesk', { subdomain: 'mycompany', apiKey: 'k' })).resolves.toBeUndefined();
  });

  it('allows freshservice with a public-resolving domain', async () => {
    assertPublicUrlAsync.mockResolvedValue(undefined);
    await expect(guard().enforceSchemaRegisteredUrlSsrfGuard('freshservice', { domain: 'mycompany', apiKey: 'k' })).resolves.toBeUndefined();
  });

  it('allows servicenow with a public-resolving instance', async () => {
    assertPublicUrlAsync.mockResolvedValue(undefined);
    await expect(guard().enforceSchemaRegisteredUrlSsrfGuard('servicenow', { instance: 'dev12345', username: 'u', password: 'p' })).resolves.toBeUndefined();
  });

  it('allows chargebee with a public-resolving site', async () => {
    assertPublicUrlAsync.mockResolvedValue(undefined);
    await expect(guard().enforceSchemaRegisteredUrlSsrfGuard('chargebee', { site: 'mycompany', apiKey: 'k' })).resolves.toBeUndefined();
  });

  it('allows maxio with a public-resolving subdomain', async () => {
    assertPublicUrlAsync.mockResolvedValue(undefined);
    await expect(guard().enforceSchemaRegisteredUrlSsrfGuard('maxio', { subdomain: 'mycompany', apiKey: 'k' })).resolves.toBeUndefined();
  });

  it('allows wufoo with a public-resolving subdomain', async () => {
    assertPublicUrlAsync.mockResolvedValue(undefined);
    await expect(guard().enforceSchemaRegisteredUrlSsrfGuard('wufoo', { subdomain: 'mycompany', apiKey: 'k' })).resolves.toBeUndefined();
  });
});

// ─── Task 1.1: SSRF guarded on ALL THREE surfaces for EVERY URL/host vendor ──
// PATTERN-SSRF: create-save, fast-path metadata PATCH, and credential-test must
// ALL route a user/admin-supplied URL/host through the single DNS-resolving
// dispatcher (enforceSchemaRegisteredUrlSsrfGuard). This table-driven test pins
// that a private-IP value is rejected — and a public value passes — through the
// credential-test entry point (enforceCredentialFieldsSsrfGuard) for every
// guarded vendor, then proves the create + fast-patch surfaces wire to the same
// guard for a representative URL-field vendor and host-field vendor. A new
// URL/host vendor added to the switch without a row here keeps the coverage
// honest only if the author mirrors it — the exhaustiveness note below flags it.
// (vendor, field, privateValue, publicValue). Mirrors the URL/host arms of
// enforceSchemaRegisteredUrlSsrfGuard. Subdomain/instance-style vendors build
// a host from the value, so a bare token is fine — the guard's
// assertPublicUrlAsync mock decides pass/fail.
const GUARDED: ReadonlyArray<{ vendor: string; field: string; priv: string; pub: string }> = [
  { vendor: 'elasticsearch', field: 'baseUrl', priv: 'https://10.0.0.1/', pub: 'https://es.public.example' },
  // siteUrl is a bare hostname (D3 SSRF swap: enforceHostSsrfGuard, not enforceUrlSsrfGuard)
  { vendor: 'connectwise', field: 'siteUrl', priv: '10.0.0.1', pub: 'api-na.myconnectwise.net' },
  { vendor: 'woocommerce', field: 'storeUrl', priv: 'https://10.0.0.1/', pub: 'https://store.public.example' },
  { vendor: 'splunk', field: 'baseUrl', priv: 'https://10.0.0.1/', pub: 'https://splunk.public.example' },
  { vendor: 'gitlab', field: 'baseUrl', priv: 'https://10.0.0.1/', pub: 'https://gitlab.public.example' },
  { vendor: 'zuora', field: 'baseUrl', priv: 'https://10.0.0.1/', pub: 'https://zuora.public.example' },
  { vendor: 'shopware', field: 'baseUrl', priv: 'https://10.0.0.1/', pub: 'https://shop.public.example' },
  { vendor: 'mcp', field: 'serverUrl', priv: 'https://10.0.0.1/', pub: 'https://mcp.public.example' },
  { vendor: 'azure-openai', field: 'endpoint', priv: 'https://10.0.0.1/', pub: 'https://aoai.public.example' },
  { vendor: 'docusign', field: 'baseUrl', priv: 'https://10.0.0.1/', pub: 'https://ds.public.example' },
  { vendor: 'sugarcrm', field: 'instanceUrl', priv: 'https://10.0.0.1/', pub: 'https://sugar.public.example' },
  // zoho-crm / zoho-books / zoho-desk: no user-supplied URL fields in the new
  // Self-Client refresh-token schema. SSRF guard removed (2026-06-11, token-refresh migration).
  { vendor: 'tableau', field: 'serverUrl', priv: 'https://10.0.0.1/', pub: 'https://tableau.public.example' },
  { vendor: 'ortto', field: 'apiHost', priv: 'https://10.0.0.1/', pub: 'https://ortto.public.example' },
  { vendor: 'dynamics365', field: 'dataverseUrl', priv: 'https://10.0.0.1/', pub: 'https://contoso.crm.dynamics.com' },
  { vendor: 'salesforce', field: 'myDomainUrl', priv: 'https://10.0.0.1/', pub: 'https://acme.my.salesforce.com' },
  { vendor: 'activecampaign', field: 'accountUrl', priv: 'https://10.0.0.1/', pub: 'https://myco.api-us1.com' },
  // host-field vendors
  { vendor: 'magento', field: 'domain', priv: '10.0.0.1', pub: 'shop.public.example' },
  { vendor: 'okta', field: 'domain', priv: '10.0.0.1', pub: 'acme.okta.com' },
  { vendor: 'databricks', field: 'host', priv: '10.0.0.1', pub: 'dbc.cloud.databricks.com' },
  { vendor: 'canvas', field: 'domain', priv: '10.0.0.1', pub: 'school.instructure.com' },
  // ssrf-2: datadog now allowlists `site` and DNS-guards api.${site}. Both priv
  // and pub are REAL allowlisted sites so this shared table still exercises the
  // DNS-guard layer (an allowlisted site whose api.${site} resolves private is
  // rejected via assertPublicUrlAsync). The allowlist-rejection path (a site OFF
  // the allowlist, incl. 169.254.169.254) is covered in the realResolver spec.
  { vendor: 'datadog', field: 'site', priv: 'us3.datadoghq.com', pub: 'datadoghq.com' },
  { vendor: 'sftp', field: 'host', priv: '10.0.0.1', pub: 'sftp.public.example' },
  { vendor: 'postgres', field: 'host', priv: '10.0.0.1', pub: 'pg.public.example' },
  { vendor: 'mysql', field: 'host', priv: '10.0.0.1', pub: 'mysql.public.example' },
  { vendor: 'mssql', field: 'server', priv: '10.0.0.1', pub: 'mssql.public.example' },
  { vendor: 'rabbitmq', field: 'host', priv: '10.0.0.1', pub: 'mq.public.example' },
  { vendor: 'redis-streams', field: 'host', priv: '10.0.0.1', pub: 'redis.public.example' },
  { vendor: 'smtp', field: 'host', priv: '10.0.0.1', pub: 'smtp.public.example' },
  { vendor: 'auth0', field: 'domain', priv: '10.0.0.1', pub: 'acme.us.auth0.com' },
  // subdomain/instance-built host vendors (guard builds ${value}.<suffix>)
  { vendor: 'freshdesk', field: 'subdomain', priv: 'internal', pub: 'mycompany' },
  { vendor: 'freshservice', field: 'domain', priv: 'internal', pub: 'mycompany' },
  { vendor: 'servicenow', field: 'instance', priv: 'internal', pub: 'dev12345' },
  { vendor: 'chargebee', field: 'site', priv: 'internal', pub: 'mycompany' },
  { vendor: 'maxio', field: 'subdomain', priv: 'internal', pub: 'mycompany' },
  { vendor: 'wufoo', field: 'subdomain', priv: 'internal', pub: 'mycompany' },
  // Added in security-review follow-up (BLOCKER 1–3)
  { vendor: 'workable', field: 'subdomain', priv: 'internal', pub: 'mycompany' },
  { vendor: 'sqs', field: 'queueUrl', priv: 'https://10.0.0.1/123/q', pub: 'https://sqs.us-east-1.amazonaws.com/123/q' },
  { vendor: 'ollama', field: 'baseUrl', priv: 'https://10.0.0.1/', pub: 'http://ollama.public.example' },
  // Additional vendors with URL/host fields dispatched in follow-up
  { vendor: 'zendesk', field: 'subdomain', priv: 'internal', pub: 'mycompany' },
  { vendor: 'azure-blob', field: 'accountName', priv: 'internal', pub: 'mystorageaccount' },
  { vendor: 'generic_http', field: 'tokenUrl', priv: 'https://10.0.0.1/token', pub: 'https://auth.public.example/token' },
  // SVC-SEC-002: s3.endpoint (Minio/R2/custom S3-compatible host). Guard only
  // fires when endpoint is present — unset means real AWS S3.
  { vendor: 's3', field: 'endpoint', priv: 'https://10.0.0.1/', pub: 'https://s3.public.example' },
  { vendor: 'qdrant', field: 'baseUrl', priv: 'https://10.0.0.1/', pub: 'https://qdrant.public.example' },
  { vendor: 'weaviate', field: 'baseUrl', priv: 'https://10.0.0.1/', pub: 'https://weaviate.public.example' },
  { vendor: 'ldap', field: 'url', priv: 'ldaps://10.0.0.1:636', pub: 'ldaps://ldap.public.example:636' },
  { vendor: 'onelogin', field: 'subdomain', priv: 'internal', pub: 'mycompany' },
  { vendor: 'mongodb', field: 'connectionString', priv: 'mongodb://10.0.0.1/app', pub: 'mongodb://db.public.example/app' },
  { vendor: 'kafka', field: 'brokers', priv: '10.0.0.1:9092', pub: 'kafka.public.example:9092' },
];

describe('SSRF guarded on every surface for URL/host vendors (Task 1.1)', () => {
  beforeEach(() => {
    assertPublicUrlAsync.mockReset();
    assertPublicUrlAsync.mockResolvedValue(undefined);
  });

  describe.each(GUARDED)('credential-test surface — $vendor.$field', ({ vendor, field, priv, pub }) => {
    it('rejects a private-resolving value', async () => {
      assertPublicUrlAsync.mockRejectedValue(new Error('blocked'));
      const { ssrfGuard } = build([], []);
      await expect(ssrfGuard.enforceCredentialFieldsSsrfGuard(vendor, { [field]: priv })).rejects.toBeInstanceOf(BadRequestException);
      expect(assertPublicUrlAsync).toHaveBeenCalled();
    });

    it('allows a public-resolving value', async () => {
      assertPublicUrlAsync.mockResolvedValue(undefined);
      const { ssrfGuard } = build([], []);
      await expect(ssrfGuard.enforceCredentialFieldsSsrfGuard(vendor, { [field]: pub })).resolves.toBeUndefined();
    });
  });

  // Surface wiring. CONNSAVE-SSRF retired the two SAVE surfaces this comment used to
  // enumerate (create-save and fast-path metadata PATCH) — see the
  // "save-time SSRF guard removed" describe below, which pins that they no longer
  // dispatch. The surviving surfaces are: credential-test (the table above + the
  // controller spec), the two probe entry points testInstance/previewTest (covered
  // in the ConnectorInstanceService describe), and EGRESS —
  // resolveCredentialsEnvelope, covered in connectorInstanceInternal.service.spec.ts.
  // The dispatcher's own per-vendor extraction logic is covered by the
  // "schema-registered host/URL SSRF dispatcher (egress gate)" block above.
  it('elasticsearch baseUrl dispatches through the guard (the field the fast-path PATCH writes)', async () => {
    assertPublicUrlAsync.mockRejectedValue(new Error('blocked'));
    const { ssrfGuard } = build([], []);
    await expect(ssrfGuard.enforceSchemaRegisteredUrlSsrfGuard('elasticsearch', { baseUrl: 'https://10.0.0.1/' })).rejects.toBeInstanceOf(BadRequestException);
    expect(assertPublicUrlAsync).toHaveBeenCalled();
  });
});

// ─── CONNSAVE-SSRF: save-time SSRF guard removed (enforcement moved to egress) ──
//
// Save/patch now persists any SHAPE-valid credential config, including one whose
// host resolves to a private/loopback/metadata address. SSRF is enforced at
// EGRESS instead — `resolveCredentialsEnvelope` (connectorInstanceInternal.service.ts,
// covered in its own spec) and the two probe surfaces that open a real socket
// (testInstance / previewTest, covered above). These tests pin the REMOVAL: the
// guard must not run on the save path, and a private-resolving host must land.
//
// NOTE on literal private IPs: shared-dto's `@IsPublicHost` DTO decorator used to
// reject them synchronously on the sftp/smtp/mysql/mssql/postgres/rabbitmq/redis
// host fields. T8 removed it (the validator is gone from shared-dto entirely), so
// literal IPs and privately-RESOLVING DNS names now behave identically at save:
// both persist, and both are rejected at egress in a deployed env.
describe('CONNSAVE-SSRF: save-time SSRF guard removed', () => {
  beforeEach(() => {
    assertPublicUrlAsync.mockReset();
    // Every host in this block resolves privately. If any save path still ran the
    // guard, the create/update under test would reject.
    assertPublicUrlAsync.mockRejectedValue(new Error('host not allowed (resolves to private/loopback/metadata address)'));
    assertPublicUrlSync.mockReset();
    assertPublicUrlSync.mockImplementation(() => {
      throw new Error('host not allowed');
    });
  });

  // Site #1 — validateCredsShape's schema-registered guard.
  it('create persists an SFTP host that resolves privately, without calling the guard', async () => {
    const { svc, instanceWrite, ssrfGuard } = build([], [buildSftpConnector()]);
    instanceWrite.findOne.mockResolvedValue(null);
    const guardSpy = jest.spyOn(ssrfGuard, 'enforceSchemaRegisteredUrlSsrfGuard');
    const sftpHostSpy = jest.spyOn(ssrfGuard, 'enforceSftpHostSsrfGuard');
    const dto: CreateConnectorInstanceDTO = {
      connectorId: SFTP_CONNECTOR_ID,
      name: 'Private SFTP',
      credsJson: { host: 'internal-rebind.example.com', username: 'svc', authMode: 'password', password: 'p' },
      environment: ConnectorEnvironmentENUM.PRODUCTION,
    };
    await expect(svc.create(ORG_A, dto, ACTOR)).resolves.toBeDefined();
    expect(guardSpy).not.toHaveBeenCalled();
    expect(sftpHostSpy).not.toHaveBeenCalled();
  });

  // Site #7 — the Postgres postValidate hook (and site #1 for the schema path).
  it('create persists a Postgres host that resolves privately, without calling the guard', async () => {
    const { svc, instanceWrite, ssrfGuard } = build([], [buildPostgresConnector()]);
    instanceWrite.findOne.mockResolvedValue(null);
    const guardSpy = jest.spyOn(ssrfGuard, 'enforceSchemaRegisteredUrlSsrfGuard');
    const hostSpy = jest.spyOn(ssrfGuard, 'enforceHostSsrfGuard');
    const dto: CreateConnectorInstanceDTO = {
      connectorId: POSTGRES_CONNECTOR_ID,
      name: 'Private PG',
      credsJson: { host: 'internal-db.example.com', port: '5432', database: 'app', username: 'svc', password: 'p', ssl: 'require' },
      environment: ConnectorEnvironmentENUM.PRODUCTION,
    };
    await expect(svc.create(ORG_A, dto, ACTOR)).resolves.toBeDefined();
    expect(guardSpy).not.toHaveBeenCalled();
    expect(hostSpy).not.toHaveBeenCalled();
  });

  // Site #6 — the Redis postValidate hook. A LITERAL private IP is the honest
  // fixture: redis-streams opts out of the format DTO entirely (`formatDto: null`),
  // and post-T8 no other vendor has a save-time host guard either.
  it('create persists a literal private-IP Redis host (no format-DTO backstop on this vendor)', async () => {
    const connector = buildConnector({
      connectorId: '0d0d0d0d-redi-redi-redi-0d0d0d0d0d0d',
      vendor: 'redis-streams',
      authType: ConnectorAuthTypeENUM.REDIS_CONNECTION,
      allowedAuthTypes: [ConnectorAuthTypeENUM.REDIS_CONNECTION],
    });
    const { svc, instanceWrite, ssrfGuard } = build([], [connector]);
    instanceWrite.findOne.mockResolvedValue(null);
    const guardSpy = jest.spyOn(ssrfGuard, 'enforceSchemaRegisteredUrlSsrfGuard');
    const dto: CreateConnectorInstanceDTO = {
      connectorId: connector.connectorId,
      name: 'Private Redis',
      credsJson: { host: '10.0.0.1', port: 6379 },
      environment: ConnectorEnvironmentENUM.PRODUCTION,
    };
    await expect(svc.create(ORG_A, dto, ACTOR)).resolves.toBeDefined();
    expect(guardSpy).not.toHaveBeenCalled();
  });

  // Site #2 — validateMetadataPatch's tail guard (fast-path metadata PATCH).
  it('fast-path metadata PATCH persists an elasticsearch baseUrl that resolves privately', async () => {
    const connector = buildConnector({
      connectorId: '6b6b6b6b-elas-elas-elas-6b6b6b6b6b6b',
      vendor: 'elasticsearch',
      authType: ConnectorAuthTypeENUM.API_KEY,
      allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    });
    const esInstance = {
      ...buildInstance({ connectorId: connector.connectorId }),
      authType: ConnectorAuthTypeENUM.API_KEY,
      secretRefId: SECRET_REF_ID,
      metadata: { baseUrl: 'https://old.public.example' },
      connector,
    };
    const { svc, instanceWrite, ssrfGuard } = build([esInstance], [connector]);
    const guardSpy = jest.spyOn(ssrfGuard, 'enforceSchemaRegisteredUrlSsrfGuard');
    await svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { baseUrl: 'https://internal-es.example.com/' } }, ACTOR);
    const saved = callArg<ConnectorInstance>(instanceWrite.save);
    expect((saved.metadata as Record<string, unknown>).baseUrl).toBe('https://internal-es.example.com/');
    expect(guardSpy).not.toHaveBeenCalled();
  });

  // Site #3 — the isNoneVaultlessMode merged-metadata guard in update().
  it('NONE-vaultless (Ollama) PATCH persists a baseUrl that resolves privately', async () => {
    const connector = buildConnector({
      connectorId: '7c7c7c7c-olla-olla-olla-7c7c7c7c7c7c',
      vendor: 'ollama',
      authType: ConnectorAuthTypeENUM.OLLAMA_CONNECTION,
      allowedAuthTypes: [ConnectorAuthTypeENUM.OLLAMA_CONNECTION],
    });
    const ollamaInstance = {
      ...buildInstance({ connectorId: connector.connectorId }),
      authType: ConnectorAuthTypeENUM.OLLAMA_CONNECTION,
      secretRefId: null,
      metadata: { baseUrl: 'https://ollama.public.example' },
      connector,
    } as ConnectorInstance;
    const { svc, instanceWrite, ssrfGuard } = build([ollamaInstance], [connector]);
    const guardSpy = jest.spyOn(ssrfGuard, 'enforceSchemaRegisteredUrlSsrfGuard');
    await svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { baseUrl: 'http://internal-ollama.example.com:11434' } }, ACTOR);
    const saved = callArg<ConnectorInstance>(instanceWrite.save);
    expect((saved.metadata as Record<string, unknown>).baseUrl).toBe('http://internal-ollama.example.com:11434');
    expect(guardSpy).not.toHaveBeenCalled();
  });

  // D1: removing the SSRF gate must NOT loosen shape validation. The format-DTO
  // 400 (`Invalid credentials for '<vendor>'`) and the schema gate both stand.
  // The host field kept its FORMAT rule (@Matches — a hostname charset check) after
  // T8 removed the publicness rule, so this still proves the format-DTO layer is
  // intact and that only the SSRF concern was withdrawn from save.
  it('format-DTO shape errors STILL block save (malformed host trips @Matches, not the SSRF guard)', async () => {
    const { svc, instanceWrite, ssrfGuard } = build([], [buildSftpConnector()]);
    instanceWrite.findOne.mockResolvedValue(null);
    const guardSpy = jest.spyOn(ssrfGuard, 'enforceSchemaRegisteredUrlSsrfGuard');
    const dto: CreateConnectorInstanceDTO = {
      connectorId: SFTP_CONNECTOR_ID,
      name: 'Malformed host SFTP',
      credsJson: { host: 'sftp server.example.com', username: 'svc', authMode: 'password', password: 'p' },
      environment: ConnectorEnvironmentENUM.PRODUCTION,
    };
    await expectRejectionResponse(svc.create(ORG_A, dto, ACTOR), {
      messagePattern: /Invalid credentials for 'sftp'/,
      property: 'host',
      constraintKey: 'matches',
    });
    expect(guardSpy).not.toHaveBeenCalled();
  });

  it('schema shape errors STILL block save (unknown field)', async () => {
    const { svc, instanceWrite } = build([], [buildSftpConnector()]);
    instanceWrite.findOne.mockResolvedValue(null);
    const dto: CreateConnectorInstanceDTO = {
      connectorId: SFTP_CONNECTOR_ID,
      name: 'Bad shape SFTP',
      credsJson: { host: 'sftp.partner.example.com', username: 'svc', authMode: 'password', password: 'p', bogusField: 'x' },
      environment: ConnectorEnvironmentENUM.PRODUCTION,
    };
    await expectRejectionResponse(svc.create(ORG_A, dto, ACTOR), { property: 'bogusField', constraintKey: 'unknown' });
  });

  it('fast-path metadata PATCH still rejects an unknown key', async () => {
    const connector = buildConnector({
      connectorId: '6b6b6b6b-elas-elas-elas-6b6b6b6b6b6b',
      vendor: 'elasticsearch',
      authType: ConnectorAuthTypeENUM.API_KEY,
      allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    });
    const esInstance = {
      ...buildInstance({ connectorId: connector.connectorId }),
      authType: ConnectorAuthTypeENUM.API_KEY,
      secretRefId: SECRET_REF_ID,
      metadata: { baseUrl: 'https://old.public.example' },
      connector,
    };
    const { svc } = build([esInstance], [connector]);
    await expectRejectionResponse(svc.update(ORG_A, INSTANCE_ID, { credsJsonPatch: { notAField: 'x' } }, ACTOR), { property: 'notAField', constraintKey: 'unknown' });
  });
});

// ─── Self-verifying SSRF coverage guard (fail-loud invariant) ────────────────
//
// This test enumerates EVERY credential schema registered in ConnectorRegistryService
// and extracts non-secret URL/host fields (matched by field key name). For each
// such vendor it asserts that EITHER:
//   (a) the field has a row in GUARDED, whose tests run the real dispatcher — cased in
//       enforceSchemaRegisteredUrlSsrfGuard's switch, OR
//   (b) the vendor appears in SSRF_COMPENSATING_CONTROL_VENDORS — an explicit
//       allow-list that names the verified compensating control preventing SSRF.
//
// This converts the fail-open `default: break` at the end of the dispatcher into
// a fail-loud-at-test-time invariant. Adding a new connector with a URL/host field
// WITHOUT also dispatching it will fail this test.
//
// Sibling invariant: connectorRegistry.service.spec.ts pins the OTHER SSRF layer —
// the adapter-level `SSRF_GATED_VENDORS` table — to the vendor schemas (field key
// and optionality) and to the registered adapters, both directions (CONNREG-1-2).
// This one is about the dispatcher's switch; that one is about the gate wrappers.
//
// CONNSAVE-SSRF: the invariant is about the DISPATCHER's switch coverage, not about
// where the dispatcher is called from — so it is unaffected by the save-time call
// sites being removed. The dispatcher now runs at egress (resolveCredentialsEnvelope)
// plus the credential-test and probe surfaces; a vendor missing from the switch is
// still unguarded on every one of them, which is exactly what this pins.
//
// URL/host field matching regex — covers the named patterns the security review
// flagged: url, host, baseUrl, serverUrl, instanceUrl, endpoint, domain, storeUrl,
// queueUrl, subdomain, realm, account, site, accountName, apiHost, dataverseUrl,
// loginUrl, accountUrl, siteUrl. Kept conservative: 'accountId', 'realmId',
// 'cloudId', 'accountKey' are intentionally NOT matched (they are OAuth org IDs or
// secret keys, not host-bearing fields). `myDomainUrl` added 2026-07-12: Salesforce
// SOAP->OAuth cutover renamed the field (loginUrl retired, kept in the list above
// as inert history — nothing registers it anymore). `server` / `brokers` /
// `connectionString` added 2026-07-25 (CONNSAVE-SSRF T9): all three are live
// host-bearing keys (mssql.server, kafka.brokers, mongodb.connectionString) that
// the regex did not match, so the invariant would have stayed SILENT if a new
// vendor adopted one of those names without a dispatcher case.
const URL_HOST_FIELD_RE =
  /^(url|host|baseUrl|serverUrl|instanceUrl|endpoint|domain|storeUrl|queueUrl|subdomain|realmHostname|accountName|apiHost|dataverseUrl|loginUrl|myDomainUrl|accountUrl|siteUrl|tokenUrl|instanceName|instance|site|server|brokers|connectionString)$/i;

/**
 * Vendors with a URL/host-bearing field whose SSRF is mitigated by a verified
 * compensating control in the runner (not by the svc dispatcher). EACH entry
 * must cite the exact code location + mechanism so a future auditor can verify it.
 */
const SSRF_COMPENSATING_CONTROL_VENDORS = new Map<string, string>([
  // jira/confluence: runner isValidJiraDomain() enforces "*.atlassian.net" regex
  // BEFORE building https://${domain}/rest/api/3/ — arbitrary hosts cannot be
  // injected because dots/slashes are rejected. File: runner/src/connectors/jira/_shared.ts:isValidJiraDomain
  ['jira', 'runner isValidJiraDomain() enforces *.atlassian.net suffix regex before URL construction'],
  ['confluence', 'runner isValidJiraDomain() (reused by confluence) enforces *.atlassian.net suffix regex'],
  // bamboohr: subdomain is used ONLY as a URL path segment:
  // `https://api.bamboohr.com/api/gateway.php/${encodeURIComponent(subdomain)}/v1`
  // The host is fixed (api.bamboohr.com); the subdomain is URL-encoded before
  // interpolation, so host injection is impossible. File: runner/src/connectors/bamboohr/_shared.ts:makeBambooHRClient
  ['bamboohr', 'runner encodeURIComponent(subdomain) in URL PATH only — fixed host api.bamboohr.com, no host injection possible'],
  // quickbase: realmHostname is sent as an HTTP *header* (QB-Realm-Hostname) to
  // the fixed endpoint https://api.quickbase.com/v1 — it is never used as the
  // connection host. File: runner/src/connectors/quickbase/_shared.ts:quickbaseFetch
  ['quickbase', 'runner sends realmHostname as QB-Realm-Hostname header to fixed https://api.quickbase.com/v1 — never used as connection host'],
  // azure-cosmos-db: endpoint validated by COSMOS_ENDPOINT_REGEX (/.documents.azure.com/)
  // in makeCosmosClient() before the SDK CosmosClient is instantiated. Blocks any
  // non-Azure host. File: runner/src/connectors/azure-cosmos-db/_shared.ts:validateEndpoint
  ['azure-cosmos-db', 'runner COSMOS_ENDPOINT_REGEX enforces https://<account>.documents.azure.com suffix before SDK construction'],
  // sfmc: isValidSfmcSubdomain() enforces /^mc[a-z0-9]+$/ — only lowercase
  // alphanumerics after the "mc" prefix. Dots, slashes, # etc. are impossible,
  // making host injection via the constructed https://${subdomain}.auth.marketingcloudapis.com
  // URL structurally impossible. File: runner/src/connectors/sfmc/_shared.ts:mintSfmcToken
  ['sfmc', 'runner isValidSfmcSubdomain() enforces /^mc[a-z0-9]+$/ — host injection structurally impossible in constructed URL'],
  // snowflake: account is passed to snowflake-sdk as an identifier (not a URL),
  // SDK constructs https://${account}.snowflakecomputing.com internally. SDK
  // validates account format; a LINK-LOCAL value (e.g. 169.254.169.254) would
  // construct 169.254.169.254.snowflakecomputing.com — a valid DNS name in the
  // snowflakecomputing.com namespace, not the metadata endpoint itself.
  ['snowflake', 'account is a Snowflake SDK identifier (not a raw URL); SDK appends .snowflakecomputing.com making LINK-LOCAL IP injection a benign subdomain label'],
  // coupa: instanceName is validated by runner isValidCoupaInstance()
  // (/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/i) BEFORE every fetch in both the test
  // adapter AND mintCoupaToken/coupaInstanceUrl — dots/slashes/# are rejected, so
  // host injection in the constructed https://${instanceName}.coupahost.com is
  // structurally impossible. File: runner/src/connectors/coupa/_shared.ts:isValidCoupaInstance
  ['coupa', 'runner isValidCoupaInstance() enforces /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/i before URL construction — host injection impossible'],
]);

describe('SSRF coverage invariant — every URL/host-field vendor must be dispatched or allow-listed', () => {
  it('has no unguarded URL/host vendors (fails if a new connector adds a URL/host field without a dispatcher case)', () => {
    const registry = new ConnectorRegistryService(new CredentialSsrfGuardService(), {} as never);

    const unguarded: Array<{ vendor: string; field: string; fieldType: string }> = [];

    for (const [vendor, registration] of registry.entries()) {
      const { schema } = registration;
      for (const field of schema.fields) {
        // Skip only opaque blob fields — a file upload or a PEM cert cannot BE a
        // hostname, so the dispatcher has nothing to guard. `password` is NOT
        // skipped (CONNSAVE-SSRF T9): the egress dispatch in
        // resolveCredentialsEnvelope hands the guard the VAULT payload merged with
        // metadata, so a secret-typed host field does reach it. mongodb's
        // `connectionString` is exactly that — password-typed, vault-resident, and
        // cased in the dispatcher — and skipping password types would leave the
        // `connectionString` alternative in the regex above permanently inert.
        if (field.type === 'file' || field.type === 'pem') {
          continue;
        }
        if (!URL_HOST_FIELD_RE.test(field.key)) continue;

        if (!GUARDED.some((row) => row.vendor === vendor && row.field === field.key) && !SSRF_COMPENSATING_CONTROL_VENDORS.has(vendor)) {
          unguarded.push({ vendor, field: field.key, fieldType: field.type });
        }
      }
    }

    if (unguarded.length > 0) {
      const detail = unguarded.map((u) => `  ${u.vendor}.${u.field} (type: ${u.fieldType})`).join('\n');
      throw new Error(
        `SSRF coverage gap: the following vendors have a URL/host-bearing credential field but are` +
          ` neither a row in GUARDED nor an entry in SSRF_COMPENSATING_CONTROL_VENDORS:\n${detail}\n\n` +
          `Fix: add a case to enforceSchemaRegisteredUrlSsrfGuard in credentialSsrfGuard.service.ts and a row to GUARDED, which runs it, ` +
          `OR add the vendor to SSRF_COMPENSATING_CONTROL_VENDORS with a verified control description.`,
      );
    }
  });

  // A credential BLOB whose contents select a URL for an SDK to dial is the same
  // SSRF class as a URL field, but URL_HOST_FIELD_RE cannot see it — the host is
  // inside the blob, not in the field key — and the loop above additionally skips
  // `file`-typed fields, which is exactly what serviceAccountJson is. So the four
  // Google vendors were invisible to the invariant above, and adding them to
  // GUARDED would have been a silent no-op. This second invariant
  // is keyed on the blob field name instead, so a NEW connector shipping a
  // serviceAccountJson without a shape-guard dispatch fails loudly at test time.
  //
  // The dispatch target is enforceGoogleServiceAccountShape (INVALID_GOOGLE_SERVICE_ACCOUNT),
  // called from enforceSchemaRegisteredUrlSsrfGuard BEFORE its isDeployedEnv gate.
  const SERVICE_ACCOUNT_BLOB_FIELD_RE = /^serviceAccountJson$/i;
  const GOOGLE_BLOB_DISPATCHED_VENDORS = new Set(['bigquery', 'gcs', 'pubsub', 'vertex-ai']);

  it('every vendor with a service-account blob field is dispatched to the shape guard', () => {
    const registry = new ConnectorRegistryService(new CredentialSsrfGuardService(), {} as never);

    const gaps: string[] = [];

    for (const [vendor, registration] of registry.entries()) {
      const { schema } = registration;
      for (const field of schema.fields) {
        if (!SERVICE_ACCOUNT_BLOB_FIELD_RE.test(field.key)) continue;
        if (GOOGLE_BLOB_DISPATCHED_VENDORS.has(vendor)) continue;
        gaps.push(`${vendor}.${field.key} (type: ${field.type})`);
      }
    }

    if (gaps.length > 0) {
      throw new Error(
        `Service-account blob SSRF coverage gap: the following vendors carry a credential blob whose` +
          ` contents select an egress URL, but are not dispatched to enforceGoogleServiceAccountShape:\n` +
          `${gaps.map((g) => `  ${g}`).join('\n')}\n\n` +
          `Fix: add the vendor to GOOGLE_SERVICE_ACCOUNT_VENDORS in credentialSsrfGuard.service.ts ` +
          `and to GOOGLE_BLOB_DISPATCHED_VENDORS here.`,
      );
    }
  });

  // Negative control on the invariant's own premise: if these four ever stopped
  // registering a serviceAccountJson field, the loop above would pass vacuously.
  it('actually sees a serviceAccountJson field on each of the four Google vendors', () => {
    const registry = new ConnectorRegistryService(new CredentialSsrfGuardService(), {} as never);
    const seen = new Set<string>();

    for (const [vendor, registration] of registry.entries()) {
      for (const field of registration.schema.fields) {
        if (SERVICE_ACCOUNT_BLOB_FIELD_RE.test(field.key)) seen.add(vendor);
      }
    }

    expect([...seen].sort()).toEqual([...GOOGLE_BLOB_DISPATCHED_VENDORS].sort());
  });
});

// ─── CONNECTORINS-1-1: OAuth revocation coverage invariant ───────────────────
// Revocation dispatch is keyed on (vendor, authType). A hardcoded vendor slug
// can drift from the seed catalog in two directions, and BOTH are silent:
//
//   - A new vendor seeded with a revocable authType inherits nothing but is
//     also revoked by nobody — or, under the pre-fix authType-only dispatch,
//     had its live token POSTed to ANOTHER vendor's endpoint. That is exactly
//     how telegram's bot token ended up addressed to slack.com.
//   - A seed vendor-slug rename ('slack' → 'slack-app') makes an arm match
//     nothing, so deletes stop revoking and no test notices.
//
// These two invariants read the real catalog rather than a fixture, so either
// drift fails here instead of in production.
describe('OAuth revocation coverage invariant (CONNECTORINS-1-1)', () => {
  const REVOCABLE = new Set(REVOCATION_ARMS.map((a) => a.authType));

  /**
   * Seeded vendors that carry a revocable authType but have NO provider-side
   * revocation endpoint we can call. Each entry is a deliberate "nothing to
   * call", not an oversight — adding a vendor here is a claim that must hold.
   */
  const NO_REVOCATION_ENDPOINT_VENDORS = new Map<string, string>([
    // The Telegram Bot API has no token-revoke method: a bot token is revoked
    // by its owner talking to @BotFather (/revoke), not by an API call bearing
    // the token. There is nothing for svc to POST.
    ['telegram', 'Bot API has no revoke endpoint — revocation is @BotFather /revoke, owner-driven'],
  ]);

  it('every seeded vendor carrying a revocable authType owns an arm or is allow-listed', () => {
    const gaps: string[] = [];

    for (const seed of KNOWN_CONNECTORS) {
      const authTypes = new Set<ConnectorAuthTypeENUM>([seed.authType, ...seed.allowedAuthTypes]);
      for (const authType of authTypes) {
        if (!REVOCABLE.has(authType)) continue;
        const hasArm = REVOCATION_ARMS.some((a) => a.vendor === seed.vendor && a.authType === authType);
        if (hasArm || NO_REVOCATION_ENDPOINT_VENDORS.has(seed.vendor)) continue;
        gaps.push(`  ${seed.vendor} (authType: ${authType})`);
      }
    }

    if (gaps.length > 0) {
      throw new Error(
        `OAuth revocation coverage gap: the following seeded vendors carry an authType that some OTHER` +
          ` vendor revokes, but own no revocation arm and are not allow-listed:\n${gaps.join('\n')}\n\n` +
          `Deleting one of their instances leaves a live credential at the provider. Fix: add a` +
          ` { vendor, authType } row to REVOCATION_ARMS with the vendor's OWN revoke endpoint, OR add the` +
          ` vendor to NO_REVOCATION_ENDPOINT_VENDORS with the reason it has none.` +
          ` NEVER widen an existing arm to match on authType alone — that is the cross-vendor token-egress bug.`,
      );
    }
  });

  it('every arm names a vendor the seed catalog actually registers with that authType', () => {
    const orphans = REVOCATION_ARMS.filter((arm) => !KNOWN_CONNECTORS.some((seed) => seed.vendor === arm.vendor && (seed.authType === arm.authType || seed.allowedAuthTypes.includes(arm.authType))));

    expect(orphans).toEqual([]);
  });
});

/** A yes to a test run holds for these connections as they are (svc-016-05). */
describe('ConnectorInstanceService.fingerprintOf (svc-1015-08)', () => {
  const saved = { connectorInstanceId: 'i-1', connectorId: 'c-1', secretRefId: 's-1', authType: ConnectorAuthTypeENUM.API_KEY, metadata: { host: 'a.example' } };
  type Log = { secretRefId: string; at: string; errorReason: string | null };
  const entered: Log = { secretRefId: 's-1', at: '2026-01-01', errorReason: VALUE_SET_BY_PERSON };

  function fingerprint(row: object = saved, logs: Log[] = [entered]): Promise<string> {
    const query = (sql: string, [, ids, reason]: [string, string[], string]) =>
      Promise.resolve(logs.filter((log) => ids.includes(log.secretRefId) && (!sql.includes('"errorReason" = $3') || log.errorReason === reason)).map(({ secretRefId, at }) => ({ secretRefId, at })));
    const service = Object.assign(Object.create(ConnectorInstanceService.prototype) as object, {
      instanceWrite: { find: () => Promise.resolve([row]) },
      // It can be behind.
      instanceRead: { find: () => Promise.resolve([saved]) },
      dataSource: { query },
    }) as unknown as InstanceType<typeof ConnectorInstanceService>;
    return service.fingerprintOf('org-1', ['i-1']);
  }

  it.each([
    ['another connector', { connectorId: 'c-2' }],
    ['another secret', { secretRefId: 's-2' }],
    ['another way to sign in', { authType: ConnectorAuthTypeENUM.BEARER }],
    ['another address', { metadata: { host: 'b.example' } }],
  ])('is another one with %s', async (_what, change) => {
    // Without entries in the log: that of the secret is by its id.
    expect(await fingerprint({ ...saved, ...change }, [])).not.toBe(await fingerprint(saved, []));
  });

  it('is another one when a person entered a new value, and the same when svc renewed a token or somebody read it', async () => {
    expect(await fingerprint(saved, [{ ...entered, at: '2026-01-02' }])).not.toBe(await fingerprint());
    expect(await fingerprint(saved, [entered, { ...entered, at: '2026-01-03', errorReason: null }, { ...entered, at: '2026-01-04', errorReason: 'renewed' }])).toBe(await fingerprint());
  });
});
