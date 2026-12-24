/** Which sign-ins SignInRenewalSchedule takes, against a real Postgres (D125). Run via `npm run test:int`. */
import { config as loadEnv } from 'dotenv';
loadEnv();

import { Connector, ConnectorAuthTypeENUM, ConnectorCategoryENUM, ConnectorInstance, ConnectorStatusENUM, CredentialTestStatusENUM, Organization, OrganizationVault, SecretAccessLog, SecretKindENUM, SecretRef, uuidv7 } from '@kineticflux/shared-dto';
import type { Redis } from 'ioredis';
import { DataSource, In } from 'typeorm';
import { ENTITIES } from '../../../app.module.js';
import { installMissingOrgFilterGuard } from '../../../assist/guards/missing-org-filter.guard.js';
import type { RedisLeaderLockService } from '../../../shared/redisLeaderLock.js';
import { SecretRefService } from '../../../secretRefs/services/secretRef.service.js';
import type { VaultClient } from '../../../secretRefs/services/vault.client.js';
import type { KFEventEmitterV2 } from '../../../shared/events/kfEventEmitterV2.service.js';
import type { KDerivedCacheService } from '../../../orgVault/services/kDerivedCache.service.js';
import type { ResolvedSecretCacheService } from '../../../orgVault/services/resolvedSecretCache.service.js';
import type { OrgVaultUnsealService } from '../../../orgVault/services/orgVaultUnseal.service.js';
import type { VaultLockService } from '../../../orgVault/services/vaultLock.service.js';
import { SecretValuePurgeService } from '../../../secretRefs/services/secretValuePurge.service.js';
import type { SecretAccessLogService } from '../../../secretRefs/services/secretAccessLog.service.js';
import type { ConnectorInstanceInternalService } from '../connectorInstanceInternal.service.js';
import { ShutdownCoordinator } from '../../../shared/shutdownCoordinator.js';
import { SignInEndedException } from '../mintErrorClassifier.js';
import { markSignInRefused, unmarkSignInRefused } from './signInRefusal.js';
import { SignInRenewalSchedule } from './signInRenewal.schedule.js';

const NOW = new Date('2026-06-30T12:00:00Z');
const daysAgo = (days: number): string => new Date(NOW.getTime() - days * 86_400_000).toISOString();

describe('SignInRenewalSchedule — integration', () => {
  let ds: DataSource;
  const connectors = new Map<string, string>();
  const madeConnectors: string[] = [];
  const orgs: string[] = [];
  const renewed: string[] = [];
  /** Those that the vendor refuses. */
  const over = new Set<string>();
  let inOrder: string[] = [];
  let organizationId: string;

  beforeAll(async () => {
    ds = await new DataSource({
      type: 'postgres',
      host: process.env.DB_HOST ?? 'localhost',
      port: Number(process.env.DB_PORT ?? 5432),
      username: process.env.DB_USER ?? 'postgres',
      password: process.env.DB_PASSWORD ?? 'postgres',
      database: process.env.DB_NAME ?? 'kineticflux',
      entities: ENTITIES,
    }).initialize();
    installMissingOrgFilterGuard(ds);
    for (const [vendor, authType] of [
      ['linear', ConnectorAuthTypeENUM.LINEAR_API_KEY],
      ['ringcentral', ConnectorAuthTypeENUM.RINGCENTRAL_OAUTH2],
      ['outreach', ConnectorAuthTypeENUM.API_KEY],
      ['sentry', ConnectorAuthTypeENUM.API_KEY],
    ] as const) {
      const repo = ds.getRepository(Connector);
      let row = await repo.findOne({ where: { vendor } });
      if (!row) {
        row = await repo.save({ vendor, displayName: vendor, category: ConnectorCategoryENUM.OTHER, authType, allowedAuthTypes: [authType], status: ConnectorStatusENUM.GA, icon: 'x' });
        madeConnectors.push(row.connectorId);
      }
      connectors.set(vendor, row.connectorId);
    }
    organizationId = await org();
  });
  afterAll(async () => {
    for (const id of orgs) {
      await ds.getRepository(ConnectorInstance).delete({ organizationId: id });
      await ds.getRepository(SecretRef).delete({ organizationId: id });
      await ds.getRepository(Organization).delete({ organizationId: id });
    }
    if (madeConnectors.length > 0) await ds.getRepository(Connector).delete({ connectorId: In(madeConnectors) });
    await ds.destroy();
  });

  async function org(more: Partial<Organization> = {}): Promise<string> {
    const unique = uuidv7();
    const saved = await ds.getRepository(Organization).save({ name: 'renewal', slug: `renewal-${unique}`, ...more });
    orgs.push(saved.organizationId);
    return saved.organizationId;
  }
  async function secret(changedAt: string | null, orgId = organizationId): Promise<string> {
    const { secretRefId } = await ds.getRepository(SecretRef).save({ organizationId: orgId, name: uuidv7(), kind: SecretKindENUM.GENERIC, vaultPath: `test/${uuidv7()}`, isActive: true });
    await ds.query(`UPDATE "secret_refs" SET "valueChangedAt" = $2 WHERE "secretRefId" = $1 AND "organizationId" = $3`, [secretRefId, changedAt, orgId]);
    return secretRefId;
  }
  async function connection(name: string, vendor: string, authType: ConnectorAuthTypeENUM | null, secretRefId: string, more: Partial<ConnectorInstance> = {}): Promise<string> {
    const { connectorInstanceId } = await ds.getRepository(ConnectorInstance).save({ organizationId, connectorId: connectors.get(vendor)!, name, secretRefId, authType, enabled: true, ...more });
    return connectorInstanceId;
  }
  /** The names of the connections of this test that the job renews. */
  async function due(): Promise<string[]> {
    renewed.length = 0;
    const redis = { mget: (keys: string[]) => Promise.resolve(keys.map(() => null)), set: () => Promise.resolve('OK') };
    const credentials = {
      keepSignIn: ({ name, connector }: ConnectorInstance) => (over.has(name) ? Promise.reject(new SignInEndedException()) : Promise.resolve(void (connector && renewed.push(name)))),
    };
    const job = new SignInRenewalSchedule(ds, ds.getRepository(ConnectorInstance), redis as unknown as Redis, {} as RedisLeaderLockService, credentials as unknown as ConnectorInstanceInternalService, new ShutdownCoordinator());
    await job.renewDue(NOW);
    inOrder = [...renewed];
    return renewed.sort();
  }
  /** The real service, with a Vault that takes everything. */
  function secrets(): SecretRefService {
    const vault = { write: () => Promise.resolve(), kvCurrentVersion: () => Promise.resolve(1) } as unknown as VaultClient;
    return new SecretRefService(
      ds.getRepository(SecretRef),
      ds.getRepository(SecretRef),
      ds.getRepository(OrganizationVault),
      ds.getRepository(SecretAccessLog),
      vault,
      { sendMessage: () => Promise.resolve() } as unknown as KFEventEmitterV2,
      {} as KDerivedCacheService,
      { invalidate: () => undefined } as unknown as ResolvedSecretCacheService,
      ds,
      {} as OrgVaultUnsealService,
      {} as VaultLockService,
      new SecretValuePurgeService(ds, vault, {} as SecretAccessLogService),
    );
  }
  afterEach(async () => {
    for (const id of orgs) await ds.getRepository(ConnectorInstance).delete({ organizationId: id });
  });

  const { LINEAR_OAUTH2, LINEAR_API_KEY, RINGCENTRAL_OAUTH2, API_KEY } = ConnectorAuthTypeENUM;

  it('takes those with less than a third of the time of their vendor left, and none that is over', async () => {
    await connection('linear 19', 'linear', LINEAR_OAUTH2, await secret(daysAgo(19)));
    await connection('linear 21', 'linear', LINEAR_OAUTH2, await secret(daysAgo(21)));
    await connection('linear 29', 'linear', LINEAR_OAUTH2, await secret(daysAgo(29)));
    await connection('linear 31', 'linear', LINEAR_OAUTH2, await secret(daysAgo(31)));
    await connection('linear, age not known', 'linear', LINEAR_OAUTH2, await secret(null));
    await connection('ringcentral 4', 'ringcentral', RINGCENTRAL_OAUTH2, await secret(daysAgo(4)));
    await connection('ringcentral 5, type of the connector', 'ringcentral', null, await secret(daysAgo(5)));
    await connection('outreach 10', 'outreach', API_KEY, await secret(daysAgo(10)));
    expect(await due()).toEqual(['linear 21', 'linear 29', 'linear, age not known', 'outreach 10', 'ringcentral 5, type of the connector']);
  });

  it('leaves out other ways to sign in and other vendors, but not a connection that is switched off', async () => {
    await connection('linear key', 'linear', LINEAR_API_KEY, await secret(daysAgo(25)));
    await connection('sentry', 'sentry', API_KEY, await secret(daysAgo(10)));
    await connection('switched off', 'linear', LINEAR_OAUTH2, await secret(daysAgo(25)), { enabled: false });
    expect(await due()).toEqual(['switched off']);
  });

  it('leaves out suspended and deleted organizations, and secrets that are no longer used', async () => {
    const suspended = await org({ isActive: false });
    await connection('suspended', 'linear', LINEAR_OAUTH2, await secret(daysAgo(25), suspended), { organizationId: suspended });
    const deleted = await org();
    await connection('deleted', 'linear', LINEAR_OAUTH2, await secret(daysAgo(25), deleted), { organizationId: deleted });
    await ds.getRepository(Organization).softDelete({ organizationId: deleted });
    const retired = await secret(daysAgo(25));
    await connection('retired', 'linear', LINEAR_OAUTH2, retired);
    await ds.getRepository(SecretRef).update({ secretRefId: retired, organizationId }, { isActive: false });
    expect(await due()).toEqual([]);
  });

  it('takes those whose age is not known last', async () => {
    await connection('a, not known', 'linear', LINEAR_OAUTH2, await secret(null));
    await connection('b, 21', 'linear', LINEAR_OAUTH2, await secret(daysAgo(21)));
    await connection('c, 29', 'linear', LINEAR_OAUTH2, await secret(daysAgo(29)));
    await due();
    expect(inOrder).toEqual(['c, 29', 'b, 21', 'a, not known']);
  });

  it('renews a secret of two connections once', async () => {
    const shared = await secret(daysAgo(25));
    await connection('first', 'linear', LINEAR_OAUTH2, shared);
    await connection('second', 'linear', LINEAR_OAUTH2, shared);
    expect(await due()).toHaveLength(1);
  });

  const marked = async (connectorInstanceId: string) => {
    const { lastTestStatus, lastTestedAt, metadata } = await ds.getRepository(ConnectorInstance).findOneOrFail({ where: { organizationId, connectorInstanceId } });
    return { lastTestStatus, lastTestedAt, metadata };
  };

  it('marks the connection of a sign-in that is over, and next time tries another one with the same secret first (svc-1030-02)', async () => {
    const shared = await secret(daysAgo(25));
    const ids = [
      await connection('over', 'linear', LINEAR_OAUTH2, shared, { metadata: { workspace: 'w' } }),
      await connection('of the same secret', 'linear', LINEAR_OAUTH2, shared),
      await connection('good', 'linear', LINEAR_OAUTH2, await secret(daysAgo(25))),
    ];
    over.add('over');
    expect(await due()).toEqual(['good']);
    const [first, second, good] = await Promise.all(ids.map(marked));
    expect(first).toEqual({ lastTestStatus: 'FAILED', lastTestedAt: expect.any(Date) as unknown, metadata: { workspace: 'w', signInRefusedAt: first.lastTestedAt?.toISOString() } });
    expect([second, good].map(({ lastTestStatus }) => lastTestStatus)).toEqual([null, null]);
    expect(await due()).toEqual(['good', 'of the same secret']);
  });

  it('a renewal that works takes the mark away, but not the result of a test that a person made since', async () => {
    const instances = ds.getRepository(ConnectorInstance);
    const secretRefId = await secret(daysAgo(25));
    const refused = async (name: string) => {
      const connectorInstanceId = await connection(name, 'linear', LINEAR_OAUTH2, secretRefId, { metadata: { workspace: 'w' } });
      await markSignInRefused(instances, { connectorInstanceId, organizationId, secretRefId });
      return connectorInstanceId;
    };
    const [renewedOne, testedSince, untouched] = [await refused('1'), await refused('2'), await refused('3')];
    const byPerson = await connection('4', 'linear', LINEAR_OAUTH2, secretRefId, { lastTestStatus: CredentialTestStatusENUM.FAILED, lastTestedAt: new Date(5_000) });
    await instances.update({ organizationId, connectorInstanceId: testedSince }, { lastTestedAt: new Date(5_000) });
    for (const connectorInstanceId of [renewedOne, testedSince, byPerson]) await unmarkSignInRefused(instances, { connectorInstanceId, organizationId });
    expect(await marked(renewedOne)).toEqual({ lastTestStatus: null, lastTestedAt: null, metadata: { workspace: 'w' } });
    expect(await marked(testedSince)).toEqual({ lastTestStatus: 'FAILED', lastTestedAt: new Date(5_000), metadata: { workspace: 'w' } });
    expect(await marked(byPerson)).toEqual({ lastTestStatus: 'FAILED', lastTestedAt: new Date(5_000), metadata: null });
    expect((await marked(untouched)).lastTestStatus).toBe('FAILED');
    // Somebody has entered other credentials while the vendor was asked.
    await markSignInRefused(instances, { connectorInstanceId: renewedOne, organizationId, secretRefId: uuidv7() });
    expect((await marked(renewedOne)).lastTestStatus).toBeNull();
  });

  it('a new secret has its age, and a new name does not make it younger', async () => {
    const age = async (secretRefId: string) => (await ds.query<Array<{ at: Date | null }>>(`SELECT "valueChangedAt" AS at FROM "secret_refs" WHERE "secretRefId" = $1 AND "organizationId" = $2`, [secretRefId, organizationId]))[0].at;
    const fresh = await ds.getRepository(SecretRef).save({ organizationId, name: uuidv7(), kind: SecretKindENUM.GENERIC, vaultPath: `test/${uuidv7()}`, isActive: true });
    expect(Math.abs((await age(fresh.secretRefId))!.getTime() - Date.now())).toBeLessThan(60_000);
    const old = await secret(daysAgo(25));
    await secrets().update(organizationId, old, { name: uuidv7() }, 'system');
    expect((await age(old))!.toISOString()).toBe(daysAgo(25));
    // Another secret with the same refresh token, such as after a new client secret, is as old.
    await ds.transaction((em) => secrets().takeAgeOf(em, organizationId, fresh.secretRefId, old));
    expect((await age(fresh.secretRefId))!.toISOString()).toBe(daysAgo(25));
    await secrets().restartAge(organizationId, fresh.secretRefId);
    expect(Math.abs((await age(fresh.secretRefId))!.getTime() - Date.now())).toBeLessThan(60_000);
    await secrets().update(organizationId, old, { value: 'renewed' }, 'system');
    expect(Math.abs((await age(old))!.getTime() - Date.now())).toBeLessThan(60_000);
  });
});
