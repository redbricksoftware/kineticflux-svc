import { config as loadEnv } from 'dotenv';
loadEnv();

import { randomUUID } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Organization, Permission, Role, RoleENUM, RoleMembership, RolePermission, User } from '@kineticflux/shared-dto';
import { ENTITIES } from '../app.module.js';
import { RbacSeedService } from '../auth/seeds/rbacSeed.service.js';
import { SuperAdminSeedService } from '../auth/seeds/superAdminSeed.service.js';
import { AdminUserService } from '../auth/services/adminUser.service.js';
import { MembershipService } from '../organization/services/membership.service.js';
import { MIGRATIONS } from './index.js';

/**
 * Real-Postgres proof that role_memberships uniqueness covers ACTIVE rows only
 * (migration 1781230000000), and that every caller which used to collide with a
 * revoked row now works: platform re-grant, org re-add, role change back to a
 * previously held role, and the super-admin bootstrap at start-up.
 *
 * The services are the real ones, because their unit specs use repository fakes
 * that enforce no constraint, which is how the bug stayed hidden.
 *
 * Runs in ISOLATED throwaway databases on the configured server, like
 * template.service.deleteRestrict.int-spec.ts. Run via `npm run test:int`.
 */
const MIGRATION = 'RoleMembershipsActiveUniqueIndexes1781230000000';

const pg = {
  type: 'postgres' as const,
  host: process.env.DB_HOST ?? 'localhost',
  port: Number(process.env.DB_PORT ?? 5432),
  username: process.env.DB_USER ?? 'postgres',
  password: process.env.DB_PASSWORD ?? 'postgres',
};

interface MembershipRow {
  roleMembershipId: string;
  isActive: boolean;
}

describe('role_memberships uniqueness covers active rows only (real DB)', () => {
  const before = MIGRATIONS.slice(
    0,
    MIGRATIONS.findIndex((m) => m.name === MIGRATION),
  );
  const freshDb = `kfsvc_rm_fresh_${randomUUID().replace(/-/g, '')}`.slice(0, 60);
  const existingDb = `kfsvc_rm_old_${randomUUID().replace(/-/g, '')}`.slice(0, 60);
  const lockedDb = `kfsvc_rm_lock_${randomUUID().replace(/-/g, '')}`.slice(0, 60);
  const events = { emit: jest.fn(), sendMessage: jest.fn().mockResolvedValue(undefined) };

  const actor = randomUUID();
  let adminDs: DataSource;

  const open = async (database: string, migrations: typeof MIGRATIONS): Promise<DataSource> => {
    const ds = new DataSource({ ...pg, database, entities: ENTITIES, migrations, synchronize: false, logging: false });
    await ds.initialize();
    return ds;
  };

  const seedRbac = (ds: DataSource): Promise<void> => new RbacSeedService(ds.getRepository(Role), ds.getRepository(Permission), ds.getRepository(RolePermission)).onApplicationBootstrap();
  const superAdminSeed = (ds: DataSource): SuperAdminSeedService => new SuperAdminSeedService(ds.getRepository(User), ds.getRepository(Role), ds.getRepository(RoleMembership));
  const adminUsers = (ds: DataSource): AdminUserService =>
    new AdminUserService(
      ds.getRepository(User),
      ds.getRepository(User),
      ds.getRepository(Role),
      ds.getRepository(RoleMembership),
      ds.getRepository(RoleMembership),
      ds,
      events as never,
      { send: jest.fn(() => Promise.resolve()) } as never,
      'https://app.test',
    );
  const memberships = (ds: DataSource): MembershipService =>
    new MembershipService(ds.getRepository(RoleMembership), ds.getRepository(RoleMembership), ds.getRepository(Organization), ds.getRepository(User), ds.getRepository(User), ds.getRepository(Role), events as never);

  const createUser = async (ds: DataSource, email = `${randomUUID()}@example.com`): Promise<string> => {
    const repo = ds.getRepository(User);
    return (await repo.save(repo.create({ emailOrUserName: email, name: 'Test User', hashedPassword: 'x', userVerified: true, isAccountActive: true, tokenVersion: 0 }))).userId;
  };
  // Not through the entity: it has columns that the older database does not have yet.
  const createOrg = async (ds: DataSource): Promise<string> => (await ds.query<{ organizationId: string }[]>(`INSERT INTO organizations (name, slug, "isActive") VALUES ('Test Org', $1, true) RETURNING "organizationId"`, [randomUUID()]))[0].organizationId;
  const roleId = async (ds: DataSource, roleENUM: RoleENUM): Promise<string> => (await ds.getRepository(Role).findOneByOrFail({ roleENUM })).roleId;
  const insertRow = (ds: DataSource, userId: string, role: string, organizationId: string | null, isActive: boolean): Promise<unknown> =>
    ds.query(`INSERT INTO role_memberships ("userId", "roleId", "organizationId", "isActive", "deactivatedAt") VALUES ($1, $2, $3, $4, CASE WHEN $4 THEN NULL ELSE now() END)`, [userId, role, organizationId, isActive]);
  const rowsOf = (ds: DataSource, userId: string): Promise<MembershipRow[]> => ds.query(`SELECT "roleMembershipId", "isActive" FROM role_memberships WHERE "userId" = $1 ORDER BY "isActive"`, [userId]);

  beforeAll(async () => {
    adminDs = new DataSource({ ...pg, database: 'postgres', logging: false });
    await adminDs.initialize();
    await adminDs.query(`CREATE DATABASE "${freshDb}"`);
    await adminDs.query(`CREATE DATABASE "${existingDb}"`);
    await adminDs.query(`CREATE DATABASE "${lockedDb}"`);
  }, 60_000);

  afterAll(async () => {
    if (!adminDs?.isInitialized) return;
    await adminDs.query(`DROP DATABASE IF EXISTS "${freshDb}"`);
    await adminDs.query(`DROP DATABASE IF EXISTS "${existingDb}"`);
    await adminDs.query(`DROP DATABASE IF EXISTS "${lockedDb}"`);
    await adminDs.destroy();
  });

  it('migrates a database that already holds revoked rows, without touching any row', async () => {
    const old = await open(existingDb, before);
    await old.runMigrations({ transaction: 'each' });
    await seedRbac(old);
    const [userId, organizationId, member, platform] = [await createUser(old), await createOrg(old), await roleId(old, RoleENUM.MEMBER), await roleId(old, RoleENUM.PLATFORM_ADMIN)];
    await insertRow(old, userId, member, organizationId, false);
    await insertRow(old, userId, platform, null, false);
    await insertRow(old, await createUser(old), member, organizationId, true);
    // The defect being fixed: the revoked row still occupies the slot.
    await expect(insertRow(old, userId, member, organizationId, true)).rejects.toMatchObject({ code: '23505' });
    const snapshot = await old.query<unknown[]>(`SELECT * FROM role_memberships ORDER BY "roleMembershipId"`);
    expect(snapshot).toHaveLength(3);
    await old.destroy();

    const ds = await open(existingDb, MIGRATIONS);
    try {
      expect((await ds.runMigrations({ transaction: 'each' })).map((m) => m.name)).toContain(MIGRATION);
      expect(await ds.query(`SELECT * FROM role_memberships ORDER BY "roleMembershipId"`)).toEqual(snapshot);

      await memberships(ds).create(organizationId, { userId, roleENUM: RoleENUM.MEMBER }, actor, actor);
      await adminUsers(ds).grantPlatformRole(userId, RoleENUM.PLATFORM_ADMIN);
      expect((await rowsOf(ds, userId)).map((r) => r.isActive)).toEqual([false, false, true, true]);
    } finally {
      await ds.destroy();
    }
  }, 180_000);

  it('gives up quickly behind a long reader, changes nothing, and succeeds on the next attempt', async () => {
    const old = await open(lockedDb, before);
    await old.runMigrations({ transaction: 'each' });
    await old.destroy();

    const ds = await open(lockedDb, MIGRATIONS);
    const reader = ds.createQueryRunner();
    const indexes = (): Promise<unknown[]> => ds.query(`SELECT indexname FROM pg_indexes WHERE tablename = 'role_memberships' ORDER BY indexname`);
    try {
      const snapshot = await indexes();
      await reader.startTransaction();
      await reader.query(`SELECT count(*) FROM role_memberships`);

      // 55P03 = lock_not_available. Without a limit this waits as long as the reader does.
      const giveUp = setTimeout(() => void reader.rollbackTransaction(), 15_000);
      await expect(ds.runMigrations({ transaction: 'each' })).rejects.toMatchObject({ code: '55P03' });
      clearTimeout(giveUp);
      expect(await indexes()).toEqual(snapshot);

      await reader.rollbackTransaction();
      expect((await ds.runMigrations({ transaction: 'each' })).map((m) => m.name)).toContain(MIGRATION);
    } finally {
      await reader.release();
      await ds.destroy();
    }
  }, 180_000);

  describe('on a freshly migrated database', () => {
    let ds: DataSource;

    beforeAll(async () => {
      ds = await open(freshDb, MIGRATIONS);
      await ds.runMigrations({ transaction: 'each' });
      await seedRbac(ds);
    }, 180_000);

    afterAll(async () => {
      if (ds?.isInitialized) await ds.destroy();
    });

    it('has exactly the unique indexes the entity declares', async () => {
      const rows = await ds.query<Array<{ indexname: string }>>(`SELECT indexname FROM pg_indexes WHERE tablename = 'role_memberships' AND indexname LIKE 'UQ_%' ORDER BY indexname`);
      const declared = ds
        .getMetadata(RoleMembership)
        .indices.filter((i) => i.isUnique)
        .map((i) => i.name)
        .sort();
      expect(rows.map((r) => r.indexname)).toEqual(declared);
    });

    it('still rejects a second ACTIVE grant, in an org and at platform scope', async () => {
      const [userId, organizationId, member, platform] = [await createUser(ds), await createOrg(ds), await roleId(ds, RoleENUM.MEMBER), await roleId(ds, RoleENUM.PLATFORM_ADMIN)];
      await insertRow(ds, userId, member, organizationId, true);
      await insertRow(ds, userId, platform, null, true);
      await expect(insertRow(ds, userId, member, organizationId, true)).rejects.toMatchObject({ code: '23505' });
      await expect(insertRow(ds, userId, platform, null, true)).rejects.toMatchObject({ code: '23505' });
    });

    it('grants a platform role again after it was revoked, repeatedly', async () => {
      const userId = await createUser(ds);
      const sut = adminUsers(ds);
      for (let i = 0; i < 2; i++) {
        const granted = await sut.grantPlatformRole(userId, RoleENUM.PLATFORM_ADMIN);
        await sut.revokePlatformRole(userId, granted.roleMembershipId);
      }
      await sut.grantPlatformRole(userId, RoleENUM.PLATFORM_ADMIN);
      expect((await rowsOf(ds, userId)).map((r) => r.isActive)).toEqual([false, false, true]);
    });

    it('returns the winner when a concurrent platform grant commits first', async () => {
      const [userId, platform] = [await createUser(ds), await roleId(ds, RoleENUM.PLATFORM_ADMIN)];
      const rival = ds.createQueryRunner();
      try {
        await rival.startTransaction();
        await rival.query(`INSERT INTO role_memberships ("userId", "roleId", "organizationId", "isActive") VALUES ($1, $2, NULL, true)`, [userId, platform]);
        const grant = adminUsers(ds).grantPlatformRole(userId, RoleENUM.PLATFORM_ADMIN);
        // Commit only once the grant's INSERT is blocked on the rival's index entry.
        const blocked = `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        for (let i = 0; i < 100 && (await ds.query<unknown[]>(blocked)).length === 0; i++) await new Promise((r) => setTimeout(r, 50));
        await rival.commitTransaction();

        const { roleMembershipId } = await grant;
        expect(await rowsOf(ds, userId)).toEqual([{ roleMembershipId, isActive: true }]);
      } finally {
        await rival.release();
      }
    });

    it('re-adds a removed member with the same role', async () => {
      const [userId, organizationId] = [await createUser(ds), await createOrg(ds)];
      const sut = memberships(ds);
      const first = await sut.create(organizationId, { userId, roleENUM: RoleENUM.MEMBER }, actor, actor);
      await sut.delete(organizationId, first.roleMembershipId, actor, actor);
      const second = await sut.create(organizationId, { userId, roleENUM: RoleENUM.MEMBER }, actor, actor);

      expect(second.roleMembershipId).not.toBe(first.roleMembershipId);
      expect((await rowsOf(ds, userId)).map((r) => r.isActive)).toEqual([false, true]);

      // Reactivating the old row as well would make two active grants of one role.
      await expect(sut.update(organizationId, first.roleMembershipId, { isActive: true }, actor, actor)).rejects.toBeInstanceOf(ConflictException);
    });

    it('changes a member to a role held on an older, removed membership', async () => {
      const [userId, organizationId] = [await createUser(ds), await createOrg(ds)];
      const sut = memberships(ds);
      const viewer = await sut.create(organizationId, { userId, roleENUM: RoleENUM.VIEWER }, actor, actor);
      await sut.delete(organizationId, viewer.roleMembershipId, actor, actor);
      const member = await sut.create(organizationId, { userId, roleENUM: RoleENUM.MEMBER }, actor, actor);

      const updated = await sut.update(organizationId, member.roleMembershipId, { roleENUM: RoleENUM.VIEWER }, actor, actor);
      expect(updated).toMatchObject({ roleMembershipId: member.roleMembershipId, roleId: viewer.roleId, isActive: true });
    });

    it('boots when the bootstrap super-admin holds only a revoked grant', async () => {
      const saved = { email: process.env.SUPER_ADMIN_EMAIL, hash: process.env.SUPER_ADMIN_PASSWORD_HASH };
      process.env.SUPER_ADMIN_EMAIL = `${randomUUID()}@example.com`;
      process.env.SUPER_ADMIN_PASSWORD_HASH = 'x';
      try {
        const userId = await createUser(ds, process.env.SUPER_ADMIN_EMAIL);
        await insertRow(ds, userId, await roleId(ds, RoleENUM.SUPER_ADMIN), null, false);
        await superAdminSeed(ds).seed();
        expect((await rowsOf(ds, userId)).map((r) => r.isActive)).toEqual([false, true]);
      } finally {
        for (const [key, value] of [
          ['SUPER_ADMIN_EMAIL', saved.email],
          ['SUPER_ADMIN_PASSWORD_HASH', saved.hash],
        ] as const) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    });
  });
});
