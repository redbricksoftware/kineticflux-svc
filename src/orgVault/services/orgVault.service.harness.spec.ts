/**
 * Test harness for OrgVaultService.
 *
 * This file ends in `.spec.ts` so it is:
 *   - Excluded from the production build (tsconfig.build.json: exclude **\/*spec.ts)
 *   - Picked up by Jest (testRegex: .*\.spec\.ts$) — but it contains no tests of its
 *     own, so Jest passes it vacuously.
 *
 * Downstream spec files (Phase 6.1–6.7) import createTestHarness from this file:
 *   import { createTestHarness, OrgVaultTestHarness } from './orgVault.service.harness.spec';
 */

import { Test, TestingModule } from '@nestjs/testing';
import { getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import type { Relation } from 'typeorm';
import { DataSource, FindOperator, ObjectLiteral, Repository, type UpdateResult } from 'typeorm';
import { FlowRun, OrganizationVault, OrgVaultRecoveryShare, OrgVaultStatusENUM, SecretAccessLog, SecretRef } from '@kineticflux/shared-dto';
import type { Organization } from '@kineticflux/shared-dto/auth/organization.entity';
import type { StandardFields } from '@kineticflux/shared-dto/shared/models/standardField.entity';
import { RunStatusENUM } from '@kineticflux/shared-dto/shared/enums/flowRun.enum';
import { SecretKindENUM } from '@kineticflux/shared-dto/enums/secretKind.enum';
import { SecretRefMigrationStateENUM } from '@kineticflux/shared-dto/enums/secretRefMigrationState.enum';
import { type OldValues, SecretValuePurgeService } from '../../secretRefs/services/secretValuePurge.service.js';
import { VaultClient } from '../../secretRefs/services/vault.client.js';
import { ResolvedSecretCacheService } from './resolvedSecretCache.service.js';
import { KDerivedCacheService } from './kDerivedCache.service.js';
import { type VaultHandover, VaultHandoverService } from './vaultHandover.service.js';
import { OldSecretPathService } from './oldSecretPath.service.js';
import { VaultOperationService } from './vaultOperation.service.js';
import { KekRetirementService } from './kekRetirement.service.js';
import { VaultLockService } from './vaultLock.service.js';
import { OrgVaultService } from './orgVault.service.js';
import { VaultEventBusService } from './vaultEventBus.service.js';
import { VaultUnlockAttemptTrackerService } from './vaultUnlockAttemptTracker.service.js';
import { OrgVaultUnsealService } from './orgVaultUnseal.service.js';

// Relations / embedded value objects the SUT never reads but the entity type
// requires. Declared `undefined` + widened to the real field type to keep the
// rest of each fixture literal type-checked (vs. a blanket `as any`).
const UNSET_ORG_RELATION = undefined as unknown as Relation<Organization>;
const UNSET_STANDARD_FIELDS = undefined as unknown as StandardFields;

// ---------------------------------------------------------------------------
// Typed mock helpers
// ---------------------------------------------------------------------------

/** A partial Repository<T> with only the methods OrgVaultService touches. */
type RepoMock<T extends ObjectLiteral> = {
  findOne: jest.MockedFunction<Repository<T>['findOne']>;
  find: jest.MockedFunction<Repository<T>['find']>;
  count: jest.MockedFunction<Repository<T>['count']>;
  save: jest.MockedFunction<Repository<T>['save']>;
  update: jest.MockedFunction<Repository<T>['update']>;
  delete: jest.MockedFunction<Repository<T>['delete']>;
};

function makeRepoMock<T extends ObjectLiteral>(): RepoMock<T> {
  return {
    findOne: jest.fn(),
    // Default find to [] so callers that immediately .length / .map the
    // result don't crash when a test forgets to seed a value (matches the
    // semantics of TypeORM's actual find — it never returns undefined).
    find: jest.fn().mockResolvedValue([]),
    count: jest.fn().mockResolvedValue(0),
    save: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
  };
}

/** Whether `row` matches a TypeORM `where` object, for the operators OrgVaultService uses. */
function matches(row: Record<string, unknown>, where: Record<string, unknown> = {}): boolean {
  return Object.entries(where).every(([key, want]) => {
    const value = row[key];
    if (!(want instanceof FindOperator)) return want === undefined || value === want;
    const operand = want.value as unknown;
    if (want.type === 'lessThan') return value != null && (value as number) < (operand as number);
    if (want.type === 'moreThanOrEqual') return value != null && (value as number) >= (operand as number);
    if (want.type === 'in') return (operand as unknown[]).includes(value);
    if (want.type === 'not') return value !== operand;
    throw new Error(`the harness does not know the operator ${want.type}`);
  });
}

/** Apply an UPDATE like Postgres would: \`() => 'NULL'\` clears, undefined leaves alone. */
function applyUpdate(row: Record<string, unknown>, changes: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(changes)) {
    if (typeof value === 'function') row[key] = undefined;
    else if (value !== undefined) row[key] = value;
  }
}

/** Full VaultClient mock — covers every method OrgVaultService may call. */
export type VaultClientMock = {
  transitCreateKey: jest.MockedFunction<VaultClient['transitCreateKey']>;
  transitEncrypt: jest.MockedFunction<VaultClient['transitEncrypt']>;
  transitDecrypt: jest.MockedFunction<VaultClient['transitDecrypt']>;
  transitDecryptServiceToken: jest.MockedFunction<VaultClient['transitDecryptServiceToken']>;
  transitRotateKey: jest.MockedFunction<VaultClient['transitRotateKey']>;
  transitReadLatestVersion: jest.MockedFunction<VaultClient['transitReadLatestVersion']>;
  transitConfigKey: jest.MockedFunction<VaultClient['transitConfigKey']>;
  kvWriteVersion: jest.MockedFunction<VaultClient['kvWriteVersion']>;
  kvReadVersion: jest.MockedFunction<VaultClient['kvReadVersion']>;
  kvCurrentVersion: jest.MockedFunction<VaultClient['kvCurrentVersion']>;
  kvRollback: jest.MockedFunction<VaultClient['kvRollback']>;
  kvDestroyVersions: jest.MockedFunction<VaultClient['kvDestroyVersions']>;
  kvWriteCustomMetadata: jest.MockedFunction<VaultClient['kvWriteCustomMetadata']>;
  kvReadCustomMetadata: jest.MockedFunction<VaultClient['kvReadCustomMetadata']>;
  identityCreateEntity: jest.MockedFunction<VaultClient['identityCreateEntity']>;
  tokenCreate: jest.MockedFunction<VaultClient['tokenCreate']>;
  // Legacy read/write/delete included for completeness.
  read: jest.MockedFunction<VaultClient['read']>;
  write: jest.MockedFunction<VaultClient['write']>;
  delete: jest.MockedFunction<VaultClient['delete']>;
};

function makeVaultClientMock(): VaultClientMock {
  // Vault — not `organization_vaults` — is the authority on the KEK version
  // (RW-SVC). The pair below is a real fake rather than two constants: rotate
  // BUMPS the version and read returns what rotate left, so a spec exercises the
  // service's read-back-and-target-the-actual-version logic instead of agreeing
  // with a hardcoded answer. Starts at 1, matching a freshly-seeded ACTIVE org's
  // kekVersion, so a first rotation still targets 2.
  //
  // A spec that needs Vault somewhere else (already rotated by an abandoned
  // attempt, say) overrides `transitReadLatestVersion` for that case.
  let transitVersion = 1;
  return {
    transitCreateKey: jest.fn().mockResolvedValue(undefined),
    transitEncrypt: jest.fn().mockResolvedValue('vault:v1:AAAA'),
    transitDecrypt: jest.fn().mockResolvedValue(Buffer.alloc(32, 0xab)),
    transitDecryptServiceToken: jest.fn().mockResolvedValue(Buffer.alloc(32, 0xab)),
    transitRotateKey: jest.fn().mockImplementation(() => {
      transitVersion++;
      return Promise.resolve(undefined);
    }),
    transitReadLatestVersion: jest.fn().mockImplementation(() => Promise.resolve(transitVersion)),
    transitConfigKey: jest.fn().mockResolvedValue(undefined),
    kvWriteVersion: jest.fn().mockResolvedValue({ version: 1 }),
    kvReadVersion: jest.fn().mockResolvedValue({ value: 'plaintext', version: 1 }),
    kvCurrentVersion: jest.fn().mockResolvedValue(1),
    kvRollback: jest.fn().mockResolvedValue(undefined),
    kvDestroyVersions: jest.fn().mockResolvedValue(undefined),
    kvWriteCustomMetadata: jest.fn().mockResolvedValue(undefined),
    kvReadCustomMetadata: jest.fn().mockResolvedValue({}),
    identityCreateEntity: jest.fn().mockResolvedValue({ entityId: 'vault-entity-id' }),
    tokenCreate: jest.fn().mockResolvedValue({ clientToken: 'test-child-token' }),
    read: jest.fn().mockResolvedValue('value'),
    write: jest.fn().mockResolvedValue(undefined),
    delete: jest.fn().mockResolvedValue(undefined),
  };
}

// ---------------------------------------------------------------------------
// Harness shape
// ---------------------------------------------------------------------------

export interface OrgVaultTestHarness {
  /** The service under test. */
  service: OrgVaultService;

  /** Real instance — pure heap, no external deps. */
  kDerivedCache: KDerivedCacheService;

  /** Real instance — short-TTL resolved-secret cache (RES-SVC-13r). */
  resolvedSecretCache: ResolvedSecretCacheService;

  /** Real instance — pure heap consecutive-failure tracker for verify-token lockout. */
  unlockAttemptTracker: VaultUnlockAttemptTrackerService;

  /** VaultEventBusService mock — use publish to track SSE events emitted by the service. */
  vaultEventBus: { publish: jest.MockedFunction<VaultEventBusService['publish']> };

  /** All repo mocks, addressable by name. */
  repos: {
    orgVaultWrite: RepoMock<OrganizationVault>;
    orgVaultRead: RepoMock<OrganizationVault>;
    recoveryShareWrite: RepoMock<OrgVaultRecoveryShare>;
    recoveryShareRead: RepoMock<OrgVaultRecoveryShare>;
    secretRefRead: RepoMock<SecretRef>;
    secretRefWrite: RepoMock<SecretRef>;
    secretAccessLogWrite: RepoMock<SecretAccessLog>;
    flowRunRead: RepoMock<FlowRun>;
    flowRunPrimary: RepoMock<FlowRun>;
  };

  /** VaultLockService mock: no run is in progress unless a test says so. */
  vaultLock: ReturnType<typeof makeVaultLockMock>;

  /** VaultHandoverService mock. */
  handovers: ReturnType<typeof makeHandoversMock>;

  /** SecretValuePurgeService mock. */
  values: ReturnType<typeof makeValuesMock>;

  /** KekRetirementService mock. */
  keks: ReturnType<typeof makeKeksMock>;

  /** VaultClient mock. */
  vaultClient: VaultClientMock;

  /**
   * DataSource mock — used by rotate for Postgres advisory locking and by
   * recover/rotateCommit for atomic share-metadata replacement.
   * By default, pg_try_advisory_lock returns [{ acquired: true }],
   * pg_advisory_unlock returns [{}], and transaction(cb) invokes cb with a
   * stub EntityManager whose delete() / save() succeed.
   * Override dataSource.query or dataSource.transaction for specific tests.
   */
  dataSource: {
    query: jest.MockedFunction<DataSource['query']>;
    transaction: jest.Mock;
    /**
     * SVC-BUG-143: the exclusive rotation lock now runs on a PINNED QueryRunner
     * (acquire + release on the SAME session). The fake runner's `query`
     * delegates to the SAME `query` mock above, so specs that assert on / override
     * `dataSource.query` for the advisory-lock SQL keep working unchanged.
     */
    createQueryRunner: jest.Mock;
  };

  // -------------------------------------------------------------------------
  // Fixture helpers
  // -------------------------------------------------------------------------

  /**
   * Build a fake OrganizationVault row with ACTIVE status and wire it into
   * both read + write repo findOne mocks.
   */
  seedActiveOrg(orgId: string, overrides?: Partial<OrganizationVault>): OrganizationVault;

  /**
   * Build a fake OrganizationVault with LOCKED status and wire it into repos.
   */
  seedLockedOrg(orgId: string, overrides?: Partial<OrganizationVault>): OrganizationVault;

  /**
   * Build a fake OrganizationVault with UNINITIALIZED status and wire it into repos.
   */
  seedUninitializedOrg(orgId: string, overrides?: Partial<OrganizationVault>): OrganizationVault;

  /**
   * Build a fake SecretRef row and append it to what secretRefRead.find resolves with.
   */
  seedSecretRef(orgId: string, overrides?: Partial<SecretRef>): SecretRef;

  /**
   * Build a fake FlowRun row and wire it into the flowRunRead.findOne mock.
   */
  seedFlowRun(overrides: { flowRunId: string; organizationId: string } & Partial<FlowRun>): FlowRun;

  /**
   * Assert secretAccessLogWrite.save was called at least once with a matching shape.
   * Throws a descriptive error if no matching call is found.
   */
  expectAuditLog(shape: Partial<SecretAccessLog>): void;

  /**
   * Clear all mock call history and zero the KDerived cache.
   * Call in afterEach.
   */
  resetMocks(): void;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

function makeVaultLockMock() {
  return {
    lock: jest.fn<Promise<void>, [string]>().mockResolvedValue(undefined),
    unlock: jest.fn<Promise<boolean>, [string]>().mockResolvedValue(true),
    mayStillRead: jest.fn<Promise<boolean>, [string, string | undefined]>().mockResolvedValue(false),
    keyForRunInProgress: jest.fn<Promise<Buffer | undefined>, [OrganizationVault, number]>().mockResolvedValue(undefined),
  };
}

/** No unfinished or unacknowledged key change unless a test says so. */
function makeHandoversMock() {
  return {
    find: jest.fn<Promise<VaultHandover | undefined>, [string]>().mockResolvedValue(undefined),
    seal: jest.fn().mockResolvedValue({ fromCanaryCiphertext: 'from', sealedToken: 'sealed-token', sealedFromKey: 'sealed-key' }),
    record: jest.fn().mockResolvedValue(undefined),
    complete: jest.fn().mockResolvedValue(undefined),
    discard: jest.fn().mockResolvedValue(undefined),
    tokenShown: jest.fn().mockResolvedValue(undefined),
    sharesShown: jest.fn().mockResolvedValue(undefined),
    returnable: jest.fn<Promise<VaultHandover | undefined>, unknown[]>().mockResolvedValue(undefined),
    isFromKey: jest.fn<boolean, unknown[]>().mockReturnValue(false),
    mayReturn: jest.fn().mockResolvedValue(false),
    unconfirmedSince: jest.fn<Promise<Date | null>, [string]>().mockResolvedValue(null),
    openToken: jest.fn<Promise<string | undefined>, unknown[]>().mockResolvedValue(undefined),
    openFromKey: jest.fn<Promise<Buffer | undefined>, unknown[]>().mockResolvedValue(undefined),
    pendingKey: jest.fn<Promise<Buffer | undefined>, unknown[]>().mockResolvedValue(undefined),
  };
}

function makeValuesMock() {
  let n = 0;
  return {
    reserve: jest.fn((orgId: string) => Promise.resolve(`orgs/${orgId}/new-${++n}`)),
    claim: jest.fn().mockResolvedValue(true),
    discard: jest.fn().mockResolvedValue(undefined),
    purge: jest.fn().mockResolvedValue('done'),
    abandon: jest.fn().mockResolvedValue(undefined),
    allowMove: jest.fn().mockResolvedValue(undefined),
    stopKeeping: jest.fn().mockResolvedValue(undefined),
    sweep: jest.fn().mockResolvedValue(undefined),
    oldValues: jest.fn<Promise<OldValues>, [string]>().mockResolvedValue({ values: 0, plaintextValues: 0, destroyedBy: null }),
  };
}

function makeKeksMock() {
  return {
    record: jest.fn().mockResolvedValue(undefined),
    stopKeeping: jest.fn().mockResolvedValue(undefined),
    sweep: jest.fn().mockResolvedValue(undefined),
    oldKeyUsableUntil: jest.fn<Promise<Date | null>, [string]>().mockResolvedValue(null),
  };
}

export async function createTestHarness(): Promise<OrgVaultTestHarness> {
  const orgVaultWrite = makeRepoMock<OrganizationVault>();
  const orgVaultRead = makeRepoMock<OrganizationVault>();
  const recoveryShareWrite = makeRepoMock<OrgVaultRecoveryShare>();
  const recoveryShareRead = makeRepoMock<OrgVaultRecoveryShare>();
  const secretRefRead = makeRepoMock<SecretRef>();
  const secretRefWrite = makeRepoMock<SecretRef>();
  const secretAccessLogWrite = makeRepoMock<SecretAccessLog>();
  const flowRunRead = makeRepoMock<FlowRun>();
  // RES-SVC-12r: the bootstrap lookup falls back to the primary on a replica
  // miss. Distinct `manager.connection` sentinels below make the two mocks look
  // like two servers — findWithReplicaFallback skips the fallback entirely when
  // they share a connection, which is correct for single-DB deployments but
  // would make every fallback test here silently vacuous.
  const flowRunPrimary = makeRepoMock<FlowRun>();
  (flowRunRead as unknown as { manager: unknown }).manager = { connection: { name: 'read' } };
  (flowRunPrimary as unknown as { manager: unknown }).manager = { connection: { name: 'default' } };

  const vaultClient = makeVaultClientMock();
  // Locking is SQL across instances: vaultLock.int-spec.ts covers it for real.
  const vaultLock = makeVaultLockMock();

  // These are SQL too: keyLifecycle*.int-spec.ts cover them for real.
  const handovers = makeHandoversMock();
  const values = makeValuesMock();
  const keks = makeKeksMock();

  const vaultEventBus = {
    publish: jest.fn() as jest.MockedFunction<VaultEventBusService['publish']>,
    subscribe: jest.fn(),
    unsubscribe: jest.fn(),
  };

  // DataSource mock for Postgres advisory locks used in rotate() and the
  // transactional share-metadata replacement used in recover / rotateCommit.
  // Default: lock acquisition succeeds, unlock is a no-op, and transaction(cb)
  // invokes cb with a stub EntityManager whose delete + save succeed.
  // Hoisted so the fake QueryRunner (createQueryRunner below) can delegate its
  // `query` to the SAME jest.fn — the exclusive rotation lock (SVC-BUG-143) runs
  // its pg_try_advisory_lock / pg_advisory_unlock on a pinned runner now, and
  // existing specs assert on / override `dataSource.query` for that SQL.
  const query = jest.fn().mockImplementation((sql: string, params?: string[][]) => {
    if (sql.includes('pg_try_advisory_xact_lock')) return Promise.resolve(params![0].map((id) => ({ id })));
    if (sql.includes('pg_try_advisory_lock')) return Promise.resolve([{ acquired: true }]);
    if (sql.includes('pg_advisory_unlock')) return Promise.resolve([{}]);
    return Promise.resolve([]);
  });
  const writers = new Map<unknown, RepoMock<ObjectLiteral>>([
    [OrganizationVault, orgVaultWrite],
    [OrgVaultRecoveryShare, recoveryShareWrite],
    [SecretRef, secretRefWrite],
    [SecretAccessLog, secretAccessLogWrite],
  ]);
  const em = {
    findOne: (e: unknown, options: never) => writers.get(e)!.findOne(options),
    count: (e: unknown, options: never) => writers.get(e)!.count(options),
    find: (e: unknown, options: never) => writers.get(e)!.find(options),
    update: (e: unknown, where: never, changes: never) => writers.get(e)!.update(where, changes),
    delete: (e: unknown, where: never) => writers.get(e)!.delete(where),
    save: async (e: unknown, row: never) => (await writers.get(e)!.save(row)) ?? row,
    query,
  };
  (secretRefWrite as unknown as { manager: unknown }).manager = em;

  const dataSource = {
    query,
    // The EntityManager of a transaction goes to the writer repos, so a spec sees
    // the same calls whether they are made in a transaction or not.
    transaction: jest.fn().mockImplementation((fn: (m: unknown) => Promise<unknown>) => fn(em)),
    // Fake pinned QueryRunner: connect/release are no-ops; query IS the same mock
    // above so advisory-lock SQL still lands on `dataSource.query`.
    createQueryRunner: jest.fn().mockImplementation(() => ({
      connect: jest.fn().mockResolvedValue(undefined),
      release: jest.fn().mockResolvedValue(undefined),
      releasePostgresConnection: jest.fn().mockResolvedValue(undefined),
      query,
    })),
  };

  const mod: TestingModule = await Test.createTestingModule({
    providers: [
      OrgVaultService,
      KDerivedCacheService,
      // Real instance — pure heap, no external deps, so specs exercise the cache
      // that actually ships rather than agreeing with a mock.
      ResolvedSecretCacheService,
      VaultUnlockAttemptTrackerService,
      // Real instance — its own deps (repos, VaultClient, KDerivedCacheService)
      // are all mocked/provided below already, same pattern as the caches above.
      OrgVaultUnsealService,
      { provide: VaultLockService, useValue: vaultLock },
      { provide: VaultHandoverService, useValue: handovers },
      { provide: SecretValuePurgeService, useValue: values },
      { provide: KekRetirementService, useValue: keks },
      { provide: OldSecretPathService, useValue: { sweep: jest.fn().mockResolvedValue(undefined) } },
      // SQL: keyLifecycle.int-spec.ts covers it for real.
      { provide: VaultOperationService, useValue: { start: jest.fn().mockResolvedValue(undefined), end: jest.fn().mockResolvedValue(undefined) } },
      { provide: VaultClient, useValue: vaultClient },
      { provide: getRepositoryToken(OrganizationVault), useValue: orgVaultWrite },
      { provide: getRepositoryToken(OrganizationVault, 'read'), useValue: orgVaultRead },
      { provide: getRepositoryToken(OrgVaultRecoveryShare), useValue: recoveryShareWrite },
      { provide: getRepositoryToken(OrgVaultRecoveryShare, 'read'), useValue: recoveryShareRead },
      { provide: getRepositoryToken(SecretRef, 'read'), useValue: secretRefRead },
      { provide: getRepositoryToken(SecretRef), useValue: secretRefWrite },
      { provide: getRepositoryToken(SecretAccessLog), useValue: secretAccessLogWrite },
      { provide: getRepositoryToken(FlowRun, 'read'), useValue: flowRunRead },
      { provide: getRepositoryToken(FlowRun), useValue: flowRunPrimary },
      { provide: getDataSourceToken(), useValue: dataSource },
      { provide: VaultEventBusService, useValue: vaultEventBus },
    ],
  }).compile();

  const service = mod.get(OrgVaultService);
  // Grab the real cache instance that NestJS injected into the service.
  const injectedCache = mod.get(KDerivedCacheService);
  const injectedResolvedCache = mod.get(ResolvedSecretCacheService);
  const injectedTracker = mod.get(VaultUnlockAttemptTrackerService);

  // -------------------------------------------------------------------------
  // Fixture helpers (closures over the mocks)
  // -------------------------------------------------------------------------

  function seedVault(orgId: string, overrides: Partial<OrganizationVault>): OrganizationVault {
    const vault: OrganizationVault = {
      orgVaultId: `vault-${orgId}`,
      organizationId: orgId,
      organization: UNSET_ORG_RELATION,
      transitKeyName: `org-${orgId}`,
      kekVersion: 1,
      status: OrgVaultStatusENUM.ACTIVE,
      canaryCiphertext: 'vault:v1:CANARY_CIPHER',
      canaryExpected: 'canary-plaintext',
      vaultEntityId: `entity-${orgId}`,
      pendingCanaryCiphertext: undefined,
      pendingKekVersion: undefined,
      rotatedAt: undefined,
      standardFields: {} as StandardFields,
      // RES-X-4: matches the real DB DEFAULT TRUE. sealedKDerived stays
      // undefined by default (not listed here — it's optional), so
      // OrgVaultUnsealService.ensureUnsealed still refuses and every EXISTING
      // VAULT_LOCKED-on-cache-miss spec is unaffected; specs exercising
      // auto-unseal itself pass `sealedKDerived`/`sealedKekVersion` via overrides.
      autoUnsealEnabled: true,
      ...overrides,
    };
    // Rows are copies, and updates change what the next read returns.
    orgVaultRead.findOne.mockImplementation(() => Promise.resolve({ ...vault }));
    orgVaultWrite.findOne.mockImplementation(() => Promise.resolve({ ...vault }));
    orgVaultWrite.update.mockImplementation((_where, changes) => {
      applyUpdate(vault as unknown as Record<string, unknown>, changes);
      return Promise.resolve({ affected: 1 } as UpdateResult);
    });
    return vault;
  }

  function seedActiveOrg(orgId: string, overrides?: Partial<OrganizationVault>): OrganizationVault {
    return seedVault(orgId, { status: OrgVaultStatusENUM.ACTIVE, ...overrides });
  }

  function seedLockedOrg(orgId: string, overrides?: Partial<OrganizationVault>): OrganizationVault {
    return seedVault(orgId, { status: OrgVaultStatusENUM.LOCKED, ...overrides });
  }

  function seedUninitializedOrg(orgId: string, overrides?: Partial<OrganizationVault>): OrganizationVault {
    return seedVault(orgId, {
      status: OrgVaultStatusENUM.UNINITIALIZED,
      kekVersion: 0,
      canaryCiphertext: undefined,
      canaryExpected: '',
      vaultEntityId: undefined,
      ...overrides,
    });
  }

  // Track seeded refs separately so we can accumulate multiple calls.
  const seededRefs: SecretRef[] = [];

  function seedSecretRef(orgId: string, overrides?: Partial<SecretRef>): SecretRef {
    const ref: SecretRef = {
      secretRefId: `ref-${Math.random().toString(36).slice(2)}`,
      organizationId: orgId,
      organization: UNSET_ORG_RELATION,
      name: 'test-secret',
      kind: SecretKindENUM.API_KEY,
      vaultPath: `orgs/${orgId}/test-secret`,
      isActive: true,
      standardFields: UNSET_STANDARD_FIELDS,
      wrappedDek: 'vault:v1:WRAPPED_DEK',
      kekVersion: 1,
      migrationState: SecretRefMigrationStateENUM.PHASE2,
      ...overrides,
    };
    seededRefs.push(ref);
    // The rotation rewrap loop reads the rewrap set from the writer (CRIT fix);
    // other read paths use the replica. Seed both so either reader sees the row.
    const rows = (where?: unknown) => seededRefs.filter((r) => matches(r as unknown as Record<string, unknown>, where as Record<string, unknown>));
    for (const repo of [secretRefRead, secretRefWrite]) {
      repo.find.mockImplementation((options) => Promise.resolve(rows(options?.where).map((r) => ({ ...r }))));
      repo.findOne.mockImplementation((options) => Promise.resolve(rows(options.where).map((r) => ({ ...r }))[0] ?? null));
      repo.count.mockImplementation((options) => Promise.resolve(rows(options?.where).length));
    }
    secretRefWrite.update.mockImplementation((where, changes) => {
      const hit = rows(where);
      for (const r of hit) applyUpdate(r as unknown as Record<string, unknown>, changes);
      return Promise.resolve({ affected: hit.length } as UpdateResult);
    });
    return ref;
  }

  function seedFlowRun(overrides: { flowRunId: string; organizationId: string } & Partial<FlowRun>): FlowRun {
    const run: Partial<FlowRun> = {
      status: RunStatusENUM.RUNNING, // default so run-state gate passes; override via overrides
      ...overrides,
    };
    // Seed BOTH: the replica is the hot path, and a test that makes the replica
    // miss on purpose overrides it directly.
    flowRunRead.findOne.mockResolvedValue(run as FlowRun);
    flowRunPrimary.findOne.mockResolvedValue(run as FlowRun);
    return run as FlowRun;
  }

  function expectAuditLog(shape: Partial<SecretAccessLog>): void {
    const calls = secretAccessLogWrite.save.mock.calls as Array<[Partial<SecretAccessLog>]>;
    const found = calls.some(([saved]) => Object.entries(shape).every(([k, v]) => (saved as Record<string, unknown>)[k] === v));
    if (!found) {
      throw new Error(`Expected secretAccessLogWrite.save to be called with ${JSON.stringify(shape)}, ` + `but actual calls were: ${JSON.stringify(calls.map(([s]) => s))}`);
    }
  }

  function resetMocks(): void {
    jest.clearAllMocks();
    seededRefs.length = 0;
    injectedCache.dropAll();
    // Clear any verify-token lockout state so tests don't bleed into each other.
    injectedTracker.clear();
  }

  return {
    service,
    kDerivedCache: injectedCache,
    resolvedSecretCache: injectedResolvedCache,
    unlockAttemptTracker: injectedTracker,
    vaultEventBus,
    repos: {
      orgVaultWrite,
      orgVaultRead,
      recoveryShareWrite,
      recoveryShareRead,
      secretRefRead,
      secretRefWrite,
      secretAccessLogWrite,
      flowRunRead,
      flowRunPrimary,
    },
    vaultLock,
    handovers,
    values,
    keks,
    vaultClient,
    dataSource,
    seedActiveOrg,
    seedLockedOrg,
    seedUninitializedOrg,
    seedSecretRef,
    seedFlowRun,
    expectAuditLog,
    resetMocks,
  };
}

// ---------------------------------------------------------------------------
// Harness self-test — required by Jest 30 (test suite must contain at least one test)
// ---------------------------------------------------------------------------

it('harness module exports createTestHarness', () => {
  expect(typeof createTestHarness).toBe('function');
});
