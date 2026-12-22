import { randomUUID } from 'node:crypto';
import { FlowRun, FlowSecretBinding, OrganizationVault, OrgVaultRecoveryShare, SecretAccessLog, SecretRef } from '@kineticflux/shared-dto';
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
import { KekRetirementService } from '../../src/orgVault/services/kekRetirement.service.js';
import { VaultHandoverService } from '../../src/orgVault/services/vaultHandover.service.js';
import { VaultLockService } from '../../src/orgVault/services/vaultLock.service.js';
import { SVC_ORG_VAULT_DECRYPT_POLICY, SVC_ORG_VAULT_DECRYPT_POLICY_BODY } from '../../src/orgVault/services/vaultPolicyProvisioner.service.js';
import { VaultUnlockAttemptTrackerService } from '../../src/orgVault/services/vaultUnlockAttemptTracker.service.js';
import { SecretRefService } from '../../src/secretRefs/services/secretRef.service.js';
import { SecretValuePurgeService } from '../../src/secretRefs/services/secretValuePurge.service.js';
import { VaultClient } from '../../src/secretRefs/services/vault.client.js';
import { StaticTokenProvider } from '../../src/secretRefs/services/vaultTokenProvider.js';
import type { RedisLeaderLockService } from '../../src/shared/redisLeaderLock.js';
import type { RedisFanoutBus } from '../../src/shared/eventing/redisFanoutBus.service.js';
import type { KFEventEmitterV2 } from '../../src/shared/events/kfEventEmitterV2.service.js';

/** What a pod does to the outside world: one Vault request, or one statement on its Postgres connections. */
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
  client: VaultClient;
  lock: VaultLockService;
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

/** A connection of the test itself, for fixtures and checks. */
export function startControl(): Promise<DataSource> {
  return new DataSource({ type: 'postgres', ...buildPgConnection('primary'), entities: [...ENTITIES], synchronize: false, logging: false }).initialize();
}

/**
 * The rights svc has in a deployment (runbook vault-deployment.md, 9.4 and 9.5),
 * and nothing else, so that a test fails when svc needs more than operators grant.
 */
const SVC_POLICY = [
  ['secret/data/orgs/*', 'create', 'update', 'read', 'delete'],
  ['secret/metadata/orgs/*', 'read', 'delete'],
  ['transit/keys/org-kek-*', 'create', 'read', 'update'],
  ['transit/encrypt/org-kek-*', 'update'],
  ['transit/decrypt/org-kek-*', 'update'],
  ['transit/rewrap/org-kek-*', 'update'],
  ['transit/keys/org-unseal-*', 'create', 'read', 'update'],
  ['transit/encrypt/org-unseal-*', 'update'],
  ['transit/decrypt/org-unseal-*', 'update'],
  ['identity/entity', 'create', 'update'],
  ['identity/entity/name/kf-org-*', 'read'],
  ['auth/token/create', 'update'],
]
  .map(([path, ...capabilities]) => `path "${path}" { capabilities = ${JSON.stringify(capabilities)} }`)
  .join('\n');

let svcToken: Promise<string> | undefined;
async function createSvcToken(): Promise<string> {
  const send = async (method: string, path: string, body: unknown): Promise<Response> => {
    const res = await fetch(`${process.env.VAULT_ADDR}/v1/${path}`, { method, headers: { 'X-Vault-Token': process.env.VAULT_TOKEN! }, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status}`);
    return res;
  };
  await send('PUT', 'sys/policies/acl/vault-pod-svc', { policy: SVC_POLICY });
  await send('PUT', `sys/policies/acl/${SVC_ORG_VAULT_DECRYPT_POLICY}`, { policy: SVC_ORG_VAULT_DECRYPT_POLICY_BODY });
  const res = await send('POST', 'auth/token/create', { policies: ['vault-pod-svc', SVC_ORG_VAULT_DECRYPT_POLICY], ttl: '4h' });
  return ((await res.json()) as { auth: { client_token: string } }).auth.client_token;
}

export interface VaultPodOptions {
  /** Use the root token. For what an earlier version of svc did, which needed more rights. */
  root?: boolean;
  /** The rotation lock is always free, as if the session that holds it had been lost. Nothing may depend on it. */
  withoutLock?: boolean;
}

export async function startVaultPod({ root, withoutLock }: VaultPodOptions = {}): Promise<VaultPod> {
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
    const ds = new DataSource({ type: 'postgres', ...buildPgConnection(role), entities: [...ENTITIES], synchronize: false, logging: false, extra: { max, application_name: applicationName } });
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

  const recordAccess = () => Promise.resolve();
  const client = new VaultClient({ baseUrl: process.env.VAULT_ADDR!, tokenProvider: new StaticTokenProvider(root ? process.env.VAULT_TOKEN! : await (svcToken ??= createSvcToken())), recordAccess });
  const http = client as unknown as { vaultFetch: (url: string, init: RequestInit, op: string) => Promise<Response> };
  const send = http.vaultFetch.bind(client);
  http.vaultFetch = (url, init, op) => around({ kind: 'vault', what: op }, () => send(url, init, op));

  const events: VaultPod['events'] = [];
  const bus = { publish: (_org: string, type: string, payload: Record<string, unknown>) => void events.push({ type, payload }) } as unknown as VaultEventBusService;
  const fanout = { publish: () => Promise.resolve(), subscribe: () => ({ unsubscribe: () => undefined }) } as unknown as RedisFanoutBus;
  const emitter = { sendMessage: () => Promise.resolve() } as unknown as KFEventEmitterV2;
  const w = <T extends ObjectLiteral>(e: EntityTarget<T>) => ds.getRepository(e);
  const r = <T extends ObjectLiteral>(e: EntityTarget<T>) => read.getRepository(e);

  const keys = new KDerivedCacheService();
  const values = new ResolvedSecretCacheService();
  const handovers = new VaultHandoverService(ds, client);
  const purges = new SecretValuePurgeService(ds, client);
  const keks = new KekRetirementService(ds, client);
  const attempts = new VaultUnlockAttemptTrackerService();
  const unseal = new OrgVaultUnsealService(w(OrganizationVault), w(SecretAccessLog), client, keys, handovers);
  const lock = new VaultLockService(ds, client, keys, values, fanout, handovers);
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
  );
  const sweeper = new MigrationSweeperService(r(SecretRef), w(SecretRef), w(SecretAccessLog), client, { acquire: () => Promise.resolve(true), release: () => Promise.resolve() } as unknown as RedisLeaderLockService, handovers, purges, keks);
  const secrets = new SecretRefService(r(SecretRef), w(SecretRef), w(FlowSecretBinding), w(OrganizationVault), w(SecretAccessLog), client, emitter, keys, values, ds, unseal, lock, purges);

  const forget = (): void => {
    keys.dropAll();
    values.dropAll();
    attempts.clear();
  };
  const close = async (): Promise<void> => {
    hook = undefined;
    keys.dropAll();
    await Promise.all([ds, read].map((d) => (d.isInitialized ? d.destroy() : Promise.resolve())));
  };
  return {
    vault,
    secrets,
    keys,
    client,
    lock,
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
