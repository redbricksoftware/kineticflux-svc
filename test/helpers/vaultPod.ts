import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FlowRun, OrganizationVault, OrgVaultRecoveryShare, SecretAccessLog, SecretRef } from '@kineticflux/shared-dto';
import { DataSource, type EntityTarget, type ObjectLiteral } from 'typeorm';
import { buildPgConnection } from '../../src/shared/config/dbConnection.js';
import { ENTITIES } from '../../src/entities.js';
import { installMissingOrgFilterGuard } from '../../src/assist/guards/missing-org-filter.guard.js';
import { KDerivedCacheService } from '../../src/orgVault/services/kDerivedCache.service.js';
import { OrgVaultService } from '../../src/orgVault/services/orgVault.service.js';
import { OrgVaultUnsealService } from '../../src/orgVault/services/orgVaultUnseal.service.js';
import { ResolvedSecretCacheService } from '../../src/orgVault/services/resolvedSecretCache.service.js';
import type { VaultEventBusService } from '../../src/orgVault/services/vaultEventBus.service.js';
import { MigrationSweeperService } from '../../src/orgVault/services/migrationSweeper.service.js';
import { OldSecretPathService } from '../../src/orgVault/services/oldSecretPath.service.js';
import { VaultOperationService } from '../../src/orgVault/services/vaultOperation.service.js';
import { KekRetirementService } from '../../src/orgVault/services/kekRetirement.service.js';
import { VaultHandoverService } from '../../src/orgVault/services/vaultHandover.service.js';
import { VaultLockService } from '../../src/orgVault/services/vaultLock.service.js';
import { SVC_ORG_VAULT_DECRYPT_POLICY } from '../../src/orgVault/services/vaultPolicyProvisioner.service.js';
import { VaultUnlockAttemptTrackerService } from '../../src/orgVault/services/vaultUnlockAttemptTracker.service.js';
import { type SecretAccessLogEntry, SecretAccessLogService } from '../../src/secretRefs/services/secretAccessLog.service.js';
import { SecretRefService } from '../../src/secretRefs/services/secretRef.service.js';
import { SecretValuePurgeService } from '../../src/secretRefs/services/secretValuePurge.service.js';
import { createBuiltinStore } from '../../src/secretRefs/createSecretStore.js';
import { BuiltinSecretStore } from '../../src/secretRefs/builtin/builtinSecretStore.js';
import { MasterKey } from '../../src/secretRefs/builtin/masterKey.js';
import type { SecretStoreKind } from '../../src/secretRefs/secretStore.config.js';
import type { RecordAccess, SecretStore } from '../../src/secretRefs/services/secretStore.js';
import { VaultClient } from '../../src/secretRefs/services/vault.client.js';
import { StaticTokenProvider } from '../../src/secretRefs/services/vaultTokenProvider.js';
import type { RedisLeaderLockService } from '../../src/shared/redisLeaderLock.js';
import type { RedisFanoutBus } from '../../src/shared/eventing/redisFanoutBus.service.js';
import type { KFEventEmitterV2 } from '../../src/shared/events/kfEventEmitterV2.service.js';

/** What a pod does to the outside world: one request to the secret store, or one statement on its Postgres connections. */
export type PodEffect = { kind: 'vault' | 'sql'; what: string };
/** Called before and after every effect. Throwing makes the effect fail, seen from the pod. */
export type PodHook = (effect: PodEffect, when: 'before' | 'after') => void | Promise<void>;

/**
 * The vault services of one svc instance on real Postgres and Vault, without the
 * rest of the application, so that a test can have many of them and can fail or
 * stop one at any point.
 */
export interface VaultPod {
  vault: OrgVaultService;
  secrets: SecretRefService;
  keys: KDerivedCacheService;
  client: SecretStore;
  lock: VaultLockService;
  operations: VaultOperationService;
  sweeper: MigrationSweeperService;
  ds: DataSource;
  events: Array<{ type: string; payload: Record<string, unknown> }>;
  setHook: (hook: PodHook | undefined) => void;
  close: () => Promise<void>;
  /** Forget everything that is only in memory. */
  forget: () => void;
  /**
   * The death of the process and a new start: its database sessions, with their
   * transactions and locks, and everything in its memory are gone. Call it when
   * what was running has ended, which it does at once when every effect throws.
   */
  restart: (control: DataSource) => Promise<void>;
}

/**
 * The first statement of every transaction that `run` makes on this pod. Whoever
 * creates secrets must lock the vault row before anything else (svc-928-02).
 */
export async function firstStatements(pod: VaultPod, run: () => Promise<unknown>): Promise<string[]> {
  const first: string[] = [];
  let begun = false;
  pod.setHook(({ kind, what }, when) => {
    if (kind !== 'sql' || when !== 'before') return;
    if (begun) first.push(what);
    begun = what.startsWith('START TRANSACTION');
  });
  try {
    await run();
  } finally {
    pod.setHook(undefined);
  }
  return first;
}
export const LOCKS_THE_VAULT = expect.stringMatching(/FROM "organization_vaults".*FOR SHARE$/s) as string;

/** A connection of the test itself, for fixtures and checks. */
export function startControl(): Promise<DataSource> {
  return new DataSource({ type: 'postgres', ...buildPgConnection('primary'), entities: [...ENTITIES], synchronize: false, logging: false }).initialize();
}

/**
 * The rights svc has in a deployment: the files that operators install (runbook
 * vault-deployment.md, 2 and 9.4), and nothing else, so that a test fails when
 * svc needs more than that.
 */
const policyFile = (name: string) => readFile(join(process.cwd(), 'vault', `${name}.hcl`), 'utf8');

/** A token from the login of an AppRole with these policies, as svc gets it in a deployment. */
export async function appRoleToken(policies: string[]): Promise<string> {
  const send = async (method: string, path: string, body: unknown, root = true): Promise<Response> => {
    const res = await fetch(`${process.env.VAULT_ADDR}/v1/${path}`, { method, headers: root ? { 'X-Vault-Token': process.env.VAULT_TOKEN! } : {}, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status}`);
    return res;
  };
  for (const name of ['svc-policy', SVC_ORG_VAULT_DECRYPT_POLICY]) await send('PUT', `sys/policies/acl/${name}`, { policy: await policyFile(name) });
  // Its own mount: the test may have one at the usual place.
  const mount = `approle-${randomUUID()}`;
  await send('POST', `sys/auth/${mount}`, { type: 'approle' });
  await send('POST', `auth/${mount}/role/svc-role`, { token_policies: policies, token_ttl: '4h' });
  const { role_id } = ((await (await fetch(`${process.env.VAULT_ADDR}/v1/auth/${mount}/role/svc-role/role-id`, { headers: { 'X-Vault-Token': process.env.VAULT_TOKEN! } })).json()) as { data: { role_id: string } }).data;
  const { secret_id } = ((await (await send('POST', `auth/${mount}/role/svc-role/secret-id`, {})).json()) as { data: { secret_id: string } }).data;
  return ((await (await send('POST', `auth/${mount}/login`, { role_id, secret_id }, false)).json()) as { auth: { client_token: string } }).auth.client_token;
}

let svcToken: Promise<string> | undefined;
export interface VaultPodOptions {
  /** Use the root token. For what an earlier version of svc did, which needed more rights. */
  root?: boolean;
  /** The rotation lock is always free, as if the session that holds it had been lost. Nothing may depend on it. */
  withoutLock?: boolean;
  /** Record every access to a value in the audit log, as the application does. */
  audit?: boolean;
  /** The store, when not the one of KF_TEST_SECRET_STORE. */
  store?: SecretStoreKind;
}

/** KF_TEST_SECRET_STORE=builtin runs the same tests on the built-in store. */
const storeOfTests: SecretStoreKind = process.env.KF_TEST_SECRET_STORE === 'builtin' ? 'builtin' : 'vault';
export const masterKeyOfTests = (): MasterKey => new MasterKey(createHash('sha256').update('the master key of the tests').digest());

type Around = <T>(effect: PodEffect, run: () => Promise<T>) => Promise<T>;

async function vaultClient(recordAccess: RecordAccess, around: Around, root?: boolean): Promise<VaultClient> {
  const client = new VaultClient({ baseUrl: process.env.VAULT_ADDR!, tokenProvider: new StaticTokenProvider(root ? process.env.VAULT_TOKEN! : await (svcToken ??= appRoleToken(['svc-policy', SVC_ORG_VAULT_DECRYPT_POLICY]))), recordAccess });
  const http = client as unknown as { vaultFetch: (url: string, init: RequestInit, op: string) => Promise<Response> };
  const send = http.vaultFetch.bind(client);
  http.vaultFetch = (url, init, op) => around({ kind: 'vault', what: op }, () => send(url, init, op));
  return client;
}

type Attempt = (op: string, work: () => Promise<unknown>) => Promise<unknown>;

/** Each operation is one effect, as it is one transaction. */
async function builtinClient(recordAccess: RecordAccess, around: Around): Promise<BuiltinSecretStore> {
  const client = await createBuiltinStore(masterKeyOfTests(), recordAccess);
  return new Proxy(client, {
    get(store, name) {
      const member: unknown = Reflect.get(store, name, store);
      if (typeof member !== 'function') return member;
      const attempt = (Reflect.get(store, 'attempt', store) as Attempt).bind(store);
      const counted: Attempt = (op, work) => around({ kind: 'vault', what: String(name) }, () => attempt(op, work));
      return member.bind(Object.create(store, { attempt: { value: counted } })) as unknown;
    },
  });
}

/** The paths of an organization that the store has anything at, sorted. */
export async function storedPaths(control: DataSource, orgId: string): Promise<string[]> {
  if (storeOfTests === 'builtin') return (await control.query<Array<{ path: string }>>(`SELECT "path" FROM "secret_store_paths" WHERE "path" LIKE $1`, [`orgs/${orgId}/%`])).map(({ path }) => path).sort();
  const res = await fetch(`${process.env.VAULT_ADDR}/v1/secret/metadata/orgs/${orgId}?list=true`, { headers: { 'X-Vault-Token': process.env.VAULT_TOKEN! } });
  if (res.status === 404) return [];
  return ((await res.json()) as { data: { keys: string[] } }).data.keys.map((key) => `orgs/${orgId}/${key}`).sort();
}

export async function startVaultPod({ root, withoutLock, audit, store = storeOfTests }: VaultPodOptions = {}): Promise<VaultPod> {
  const applicationName = `vault-pod-${randomUUID()}`;
  let hook: PodHook | undefined;
  const around = async <T>(effect: PodEffect, run: () => Promise<T>): Promise<T> => {
    const h = hook;
    await h?.(effect, 'before');
    const result = await run();
    await h?.(effect, 'after');
    return result;
  };

  const connect = async (role: 'primary' | 'read', max: number): Promise<DataSource> => {
    const ds = new DataSource({ type: 'postgres', ...buildPgConnection(role), entities: [...ENTITIES], synchronize: false, logging: false, extra: { max, application_name: applicationName, connectionTimeoutMillis: 10_000 } });
    await ds.initialize();
    installMissingOrgFilterGuard(ds);
    const create = ds.createQueryRunner.bind(ds);
    ds.createQueryRunner = (mode) => {
      const runner = create(mode);
      const query = runner.query.bind(runner) as (...args: unknown[]) => Promise<unknown>;
      runner.query = ((sql: string, ...rest: unknown[]) =>
        withoutLock && /pg_(try_advisory_lock|advisory_unlock)\(/.test(sql) ? Promise.resolve([{ acquired: true }]) : around({ kind: 'sql', what: sql }, () => query(sql, ...rest))) as typeof runner.query;
      return runner;
    };
    return ds;
  };
  const ds = await connect('primary', 10);
  const read = await connect('read', 5);

  const accessLog = new SecretAccessLogService(ds.getRepository(SecretAccessLog));
  const recordAccess = (entry: SecretAccessLogEntry) => (audit ? accessLog.record(entry) : Promise.resolve());
  const client = store === 'builtin' ? await builtinClient(recordAccess, around) : await vaultClient(recordAccess, around, root);

  const events: VaultPod['events'] = [];
  const bus = { publish: (_org: string, type: string, payload: Record<string, unknown>) => void events.push({ type, payload }) } as unknown as VaultEventBusService;
  const fanout = { publish: () => Promise.resolve(), subscribe: () => ({ unsubscribe: () => undefined }) } as unknown as RedisFanoutBus;
  const emitter = { sendMessage: () => Promise.resolve() } as unknown as KFEventEmitterV2;
  const w = <T extends ObjectLiteral>(e: EntityTarget<T>) => ds.getRepository(e);
  const r = <T extends ObjectLiteral>(e: EntityTarget<T>) => read.getRepository(e);

  const keys = new KDerivedCacheService();
  const values = new ResolvedSecretCacheService();
  const handovers = new VaultHandoverService(ds, client);
  const purges = new SecretValuePurgeService(ds, client, accessLog);
  const keks = new KekRetirementService(ds, client);
  const operations = new VaultOperationService(ds);
  const attempts = new VaultUnlockAttemptTrackerService();
  const unseal = new OrgVaultUnsealService(w(OrganizationVault), w(SecretAccessLog), client, keys, handovers);
  const lock = new VaultLockService(ds, client, keys, values, fanout, handovers);
  const oldPaths = new OldSecretPathService(ds, client, unseal, purges);
  const vault = new OrgVaultService(
    w(OrganizationVault),
    r(OrganizationVault),
    w(OrgVaultRecoveryShare),
    r(OrgVaultRecoveryShare),
    r(SecretRef),
    w(SecretRef),
    w(SecretAccessLog),
    r(FlowRun),
    w(FlowRun),
    keys,
    values,
    client,
    ds,
    bus,
    attempts,
    unseal,
    lock,
    handovers,
    purges,
    keks,
    operations,
    oldPaths,
  );
  const sweeper = new MigrationSweeperService(r(SecretRef), w(SecretRef), w(SecretAccessLog), client, { acquire: () => Promise.resolve(true), release: () => Promise.resolve() } as unknown as RedisLeaderLockService, handovers, purges, keks, oldPaths);
  const secrets = new SecretRefService(r(SecretRef), w(SecretRef), w(OrganizationVault), w(SecretAccessLog), client, emitter, keys, values, ds, unseal, lock, purges);

  const forget = (): void => {
    keys.dropAll();
    values.dropAll();
    attempts.clear();
  };
  const close = async (): Promise<void> => {
    hook = undefined;
    keys.dropAll();
    if (client instanceof BuiltinSecretStore) await client.onApplicationShutdown();
    await Promise.all([ds, read].map((d) => (d.isInitialized ? d.destroy() : Promise.resolve())));
  };
  return {
    vault,
    secrets,
    keys,
    client,
    lock,
    operations,
    sweeper,
    ds,
    events,
    setHook: (h) => {
      hook = h;
    },
    close,
    forget,
    restart: async (control) => {
      hook = undefined;
      forget();
      const sessions = async (): Promise<number> => (await control.query<unknown[]>(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1`, [applicationName])).length;
      while ((await sessions()) > 0) await new Promise((r) => setTimeout(r, 5));
      // The pools notice the closed connections on their own.
      for (const d of [ds, read]) for (let i = 0; i < 20; i++) await d.query('SELECT 1').catch(() => undefined);
    },
  };
}
