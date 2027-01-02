import { config as loadEnv } from 'dotenv';
loadEnv();

import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { RoleENUM } from '@kineticflux/shared-dto';
import { DataSource } from 'typeorm';
import type { AdminUserService } from './services/adminUser.service.js';
import { installMissingOrgFilterGuard } from '../assist/guards/missing-org-filter.guard.js';
import { migrateDatabase } from '../../test/helpers/migrateDatabase.js';

/** The platform administrators of a new installation: a database of its own, because these tests count all of them. */
describe('Platform administrators, from an empty database on (real DB)', () => {
  const database = `kfsvc_padm_${randomUUID().replace(/-/g, '')}`.slice(0, 60);
  const EMAIL = 'first-admin@new-installation.invalid';
  const saved = { ...process.env };
  let adminDs: DataSource;
  let app: INestApplication;
  let ds: DataSource;
  let users: AdminUserService;

  const activeSuperAdmins = (): Promise<Array<{ userId: string; email: string }>> =>
    ds.query(
      `SELECT u."userId", u."emailOrUserName" AS email FROM role_memberships m JOIN roles r USING ("roleId") JOIN users u ON u."userId" = m."userId"
        WHERE m."organizationId" IS NULL AND m."isActive" AND u."isAccountActive" AND r."roleENUM" = $1 ORDER BY 2`,
      [RoleENUM.SUPER_ADMIN],
    );

  beforeAll(async () => {
    adminDs = await new DataSource({ type: 'postgres', host: process.env.DB_HOST, port: Number(process.env.DB_PORT ?? 5432), username: process.env.DB_USER, password: process.env.DB_PASSWORD, database: 'postgres' }).initialize();
    await adminDs.query(`CREATE DATABASE "${database}"`);
    await migrateDatabase({ DB_NAME: database });
    Object.assign(process.env, { DB_NAME: database, DB_READ_NAME: database, SUPER_ADMIN_EMAIL: EMAIL, SUPER_ADMIN_PASSWORD_HASH: '$2b$12$notAHashOfAnyPasswordAtAll' });
    // Read when the module is loaded, so not before the lines above.
    const { AppModule } = await import('../app.module.js');
    app = (await Test.createTestingModule({ imports: [AppModule] }).compile()).createNestApplication();
    await app.init();
    ds = app.get(DataSource);
    installMissingOrgFilterGuard(ds); // as main.ts does it outside production
    users = app.get((await import('./services/adminUser.service.js')).AdminUserService);
  }, 180_000);

  afterAll(async () => {
    await app?.close();
    for (const key of ['DB_NAME', 'DB_READ_NAME', 'SUPER_ADMIN_EMAIL', 'SUPER_ADMIN_PASSWORD_HASH']) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    await adminDs?.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    await adminDs?.destroy();
  }, 60_000);

  it('there is one after the first start, not only after the second (svc-018-03, svc-019-03)', async () => {
    expect((await activeSuperAdmins()).map((a) => a.email)).toEqual([EMAIL]);
  });

  describe('closing the account of one (svc-018-02, svc-019-04)', () => {
    const newAdmin = async (role: RoleENUM): Promise<string> => {
      const { userId } = await users.create({ emailOrUserName: `${randomUUID()}@new-installation.invalid`, name: 'Staff' });
      await ds.query(`UPDATE users SET "hashedPassword" = 'some hash' WHERE "userId" = $1`, [userId]);
      await users.grantPlatformRole(userId, role);
      return userId;
    };
    const reopen = (userId: string, role: 'PLATFORM_ADMIN' | 'SUPER_ADMIN'): Promise<unknown> => users.update(userId, { isAccountActive: true }, { userId: randomUUID(), role });
    const superRoleOf = async (userId: string): Promise<string> =>
      (await ds.query<Array<{ id: string }>>(`SELECT m."roleMembershipId" AS id FROM role_memberships m JOIN roles r USING ("roleId") WHERE m."userId" = $1 AND m."organizationId" IS NULL AND m."isActive" AND r."roleENUM" = 'SUPER_ADMIN'`, [userId]))[0]
        .id;
    const close = (userId: string, role: 'PLATFORM_ADMIN' | 'SUPER_ADMIN'): Promise<unknown> => users.update(userId, { isAccountActive: false }, { userId: randomUUID(), role });
    const isOpen = async (userId: string): Promise<boolean> => (await ds.query<Array<{ isAccountActive: boolean }>>(`SELECT "isAccountActive" FROM users WHERE "userId" = $1`, [userId]))[0].isAccountActive;

    it.each([RoleENUM.PLATFORM_ADMIN, RoleENUM.SUPER_ADMIN])('takes a super admin when it is a %s', async (role) => {
      const target = await newAdmin(role);
      await expect(close(target, 'PLATFORM_ADMIN')).rejects.toMatchObject({ status: 403, response: { code: 'NEEDS_SUPER_ADMIN' } });
      expect(await isOpen(target)).toBe(true);
      await close(target, 'SUPER_ADMIN');
      expect(await isOpen(target)).toBe(false);
    });

    it.each([RoleENUM.PLATFORM_ADMIN, RoleENUM.SUPER_ADMIN])('takes a super admin to open that of a %s again (svc-962-01)', async (role) => {
      const target = await newAdmin(role);
      await reopen(target, 'PLATFORM_ADMIN'); // it is open, so this changes nothing
      await close(target, 'SUPER_ADMIN');
      await expect(reopen(target, 'PLATFORM_ADMIN')).rejects.toMatchObject({ status: 403, response: { code: 'NEEDS_SUPER_ADMIN' } });
      expect(await isOpen(target)).toBe(false);
      await reopen(target, 'SUPER_ADMIN');
      expect(await isOpen(target)).toBe(true);
      await close(target, 'SUPER_ADMIN');
    });

    it('a platform role can be taken away with the org filter guard on (svc-1021-03)', async () => {
      const target = await newAdmin(RoleENUM.SUPER_ADMIN);
      await users.revokePlatformRole(target, await superRoleOf(target));
      expect((await activeSuperAdmins()).map((admin) => admin.userId)).not.toContain(target);
    });

    it('and taking the role away at the same moment wait for each other (svc-962-02)', async () => {
      const target = await newAdmin(RoleENUM.SUPER_ADMIN);
      const role = await superRoleOf(target);
      const waiting = async (n: number): Promise<void> => {
        const locks = `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        while ((await ds.query<unknown[]>(locks)).length < n) await new Promise((resolve) => setTimeout(resolve, 20));
      };
      let both: Promise<PromiseSettledResult<unknown>[]> | undefined;
      await ds.transaction(async (em) => {
        await em.query(`SELECT 1 FROM roles WHERE "roleENUM" = 'SUPER_ADMIN' FOR NO KEY UPDATE`);
        const revoking = users.revokePlatformRole(target, role);
        await waiting(1);
        both = Promise.allSettled([revoking, close(target, 'SUPER_ADMIN')]);
        await waiting(2);
      });
      expect((await both!).map((r) => (r.status === 'rejected' ? String(r.reason) : r.status))).toEqual(['fulfilled', 'fulfilled']);
    });

    it('is refused for the last one who can sign in: a super admin without a password does not count (svc-962-06)', async () => {
      const [first] = await activeSuperAdmins();
      const invited = await newAdmin(RoleENUM.SUPER_ADMIN);
      await ds.query(`UPDATE users SET "hashedPassword" = NULL WHERE "userId" = $1`, [invited]);
      await expect(close(first.userId, 'SUPER_ADMIN')).rejects.toMatchObject({ status: 409, response: { code: 'LAST_SUPER_ADMIN' } });
      await close(invited, 'SUPER_ADMIN');
    });

    it('a new link to set a password, which takes the old one away, is refused in the same cases (svc-973-04)', async () => {
      const [first] = await activeSuperAdmins();
      // A password from before D35, which staff chose.
      const temporary = (userId: string): Promise<unknown> => ds.query(`UPDATE users SET "hashedPassword" = 'some hash', "mustChangePassword" = true, "userVerified" = false WHERE "userId" = $1`, [userId]);
      const link = (userId: string, role: 'PLATFORM_ADMIN' | 'SUPER_ADMIN'): Promise<unknown> => users.sendSetPasswordLink(userId, { userId: randomUUID(), role });
      await temporary(first.userId);
      await expect(link(first.userId, 'SUPER_ADMIN')).rejects.toMatchObject({ status: 409, response: { code: 'LAST_SUPER_ADMIN' } });

      const second = await newAdmin(RoleENUM.SUPER_ADMIN);
      await temporary(second);
      await expect(link(second, 'PLATFORM_ADMIN')).rejects.toMatchObject({ status: 403, response: { code: 'NEEDS_SUPER_ADMIN' } });
      await link(second, 'SUPER_ADMIN');
      // Without a password too, as the link gives the account with its role.
      await expect(link(second, 'PLATFORM_ADMIN')).rejects.toMatchObject({ status: 403, response: { code: 'NEEDS_SUPER_ADMIN' } });
      await link(second, 'SUPER_ADMIN');
      await expect(link(first.userId, 'SUPER_ADMIN')).rejects.toMatchObject({ status: 409, response: { code: 'LAST_SUPER_ADMIN' } });
      await close(second, 'SUPER_ADMIN');
    });

    it('a role is only for an account whose person has set a password', async () => {
      const { userId } = await users.create({ emailOrUserName: `${randomUUID()}@new-installation.invalid`, name: 'Staff' });
      await expect(users.grantPlatformRole(userId, RoleENUM.SUPER_ADMIN)).rejects.toMatchObject({ status: 409, response: { code: 'PASSWORD_NOT_SET' } });
    });

    it('is up to a platform admin once the role is gone', async () => {
      const target = await newAdmin(RoleENUM.PLATFORM_ADMIN);
      const [{ roleMembershipId }] = (await users.get(target)).memberships;
      await users.revokePlatformRole(target, roleMembershipId);
      await close(target, 'PLATFORM_ADMIN');
      expect(await isOpen(target)).toBe(false);
    });

    it('is refused for the last super admin, also when two are closed at the same moment', async () => {
      const [first] = await activeSuperAdmins();
      await expect(close(first.userId, 'SUPER_ADMIN')).rejects.toMatchObject({ status: 409, response: { code: 'LAST_SUPER_ADMIN' } });
      for (let i = 0; i < 5; i++) {
        await newAdmin(RoleENUM.SUPER_ADMIN);
        const both = await activeSuperAdmins();
        const results = await Promise.allSettled(both.map((a) => close(a.userId, 'SUPER_ADMIN')));
        expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
        expect(await activeSuperAdmins()).toHaveLength(1);
      }
    });

    it('the last super admin cannot lose the role either, also when one closes the other who takes the role away', async () => {
      const revoke = async (userId: string): Promise<unknown> => users.revokePlatformRole(userId, await superRoleOf(userId));
      const [last] = await activeSuperAdmins();
      await expect(revoke(last.userId)).rejects.toMatchObject({ status: 409, response: { code: 'LAST_SUPER_ADMIN' } });
      for (const how of [
        [revoke, revoke],
        [revoke, close],
        [close, revoke],
      ] as const) {
        await newAdmin(RoleENUM.SUPER_ADMIN);
        const both = await activeSuperAdmins();
        const results = await Promise.allSettled(both.map((a, i) => how[i](a.userId, 'SUPER_ADMIN')));
        expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
        expect(await activeSuperAdmins()).toHaveLength(1);
      }
      // The other platform role of the last super admin can go.
      const [{ userId }] = await activeSuperAdmins();
      const { roleMembershipId } = await users.grantPlatformRole(userId, RoleENUM.PLATFORM_ADMIN);
      await users.revokePlatformRole(userId, roleMembershipId);
      expect(await activeSuperAdmins()).toHaveLength(1);
    });
  });
});
