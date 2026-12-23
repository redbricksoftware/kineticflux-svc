import { config as loadEnv } from 'dotenv';
loadEnv();

import { randomUUID } from 'node:crypto';
import { ForbiddenException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Flow, Organization, Permission, Role, RoleENUM, RoleMembership, RolePermission, User } from '@kineticflux/shared-dto';
import { ENTITIES } from '../../app.module.js';
import { RbacSeedService } from '../../auth/seeds/rbacSeed.service.js';
import { MIGRATIONS } from '../../migrations/index.js';
import { FlowLockService } from './flowLock.service.js';

/**
 * Real-Postgres proof that a force-unlock counts only ACTIVE memberships
 * (svc-059-12). The unit spec fakes the query builder, so it cannot tell which
 * rows the query matches.
 *
 * Runs in an ISOLATED throwaway database on the configured server. Run via
 * `npm run test:int`.
 */
const pg = {
  type: 'postgres' as const,
  host: process.env.DB_HOST ?? 'localhost',
  port: Number(process.env.DB_PORT ?? 5432),
  username: process.env.DB_USER ?? 'postgres',
  password: process.env.DB_PASSWORD ?? 'postgres',
};

describe('FlowLockService force-unlock (real DB)', () => {
  const database = `kfsvc_lock_${randomUUID().replace(/-/g, '')}`;
  let adminDs: DataSource;
  let ds: DataSource;

  beforeAll(async () => {
    adminDs = new DataSource({ ...pg, database: 'postgres', logging: false });
    await adminDs.initialize();
    await adminDs.query(`CREATE DATABASE "${database}"`);
    // One connection: a query on another one inside the transaction would wait for ever (svc-101-03), here not longer than this.
    ds = new DataSource({ ...pg, database, entities: ENTITIES, migrations: MIGRATIONS, synchronize: false, logging: false, extra: { max: 1, connectionTimeoutMillis: 2_000 } });
    await ds.initialize();
    await ds.runMigrations({ transaction: 'each' });
    await new RbacSeedService(ds.getRepository(Role), ds.getRepository(Permission), ds.getRepository(RolePermission)).onApplicationBootstrap();
  }, 180_000);

  afterAll(async () => {
    if (ds?.isInitialized) await ds.destroy();
    if (!adminDs?.isInitialized) return;
    await adminDs.query(`DROP DATABASE IF EXISTS "${database}"`);
    await adminDs.destroy();
  });

  const createUser = async (): Promise<string> => {
    const repo = ds.getRepository(User);
    return (await repo.save(repo.create({ emailOrUserName: `${randomUUID()}@example.com`, name: 'Test User', isAccountActive: true, tokenVersion: 0 }))).userId;
  };

  /** Force-unlock, by a user holding these memberships, of a flow that someone else locked. */
  async function forceUnlock(memberships: Array<{ role: RoleENUM; isActive: boolean; platform?: boolean }>): Promise<{ result: Promise<unknown>; flowId: string }> {
    const orgs = ds.getRepository(Organization);
    const { organizationId } = await orgs.save(orgs.create({ name: 'Test Org', slug: randomUUID(), isActive: true }));
    const actor = await createUser();
    for (const { role, isActive, platform } of memberships) {
      const { roleId } = await ds.getRepository(Role).findOneByOrFail({ roleENUM: role });
      await ds.getRepository(RoleMembership).insert({ userId: actor, organizationId: platform ? null : organizationId, roleId, isActive });
    }
    const flows = ds.getRepository(Flow);
    const { flowId } = await flows.save(flows.create({ organizationId, name: 'Flow', isActive: true, isLocked: true, lockedByUserId: await createUser(), lockedAt: new Date() }));
    const sut = new FlowLockService(flows, ds, { sendMessage: jest.fn().mockResolvedValue(undefined) } as never);
    return { result: sut.unlock(organizationId, flowId, actor, true), flowId };
  }

  it.each([
    [
      'a removed ADMIN who is now a MEMBER',
      [
        { role: RoleENUM.ADMIN, isActive: false },
        { role: RoleENUM.MEMBER, isActive: true },
      ],
    ],
    [
      'a revoked PLATFORM_ADMIN who is a MEMBER',
      [
        { role: RoleENUM.PLATFORM_ADMIN, isActive: false, platform: true },
        { role: RoleENUM.MEMBER, isActive: true },
      ],
    ],
  ])('refuses %s', async (_label, memberships) => {
    const { result, flowId } = await forceUnlock(memberships);
    await expect(result).rejects.toBeInstanceOf(ForbiddenException);
    expect((await ds.getRepository(Flow).findOneByOrFail({ flowId })).isLocked).toBe(true);
  });

  it('allows an active ADMIN', async () => {
    const { result } = await forceUnlock([{ role: RoleENUM.ADMIN, isActive: true }]);
    await expect(result).resolves.toMatchObject({ isLocked: false });
  });
});
