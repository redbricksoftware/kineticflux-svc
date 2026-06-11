import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { PermissionENUM, Role, RoleENUM, RoleMembership, User } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { bootstrapPlatformUser, bootstrapTestUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { seedMultiOrg, type SeededMultiOrg } from './helpers/seedMultiOrg.js';
import { PlatformImpersonationSweeperService } from '../src/platform/services/platformImpersonationSweeper.service.js';

/** Row shape for the impersonation_sessions endReason probe. */
interface SessionEndReasonRow {
  endReason: string | null;
}

describe('Platform impersonation — sweeper (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let sweeper: PlatformImpersonationSweeperService;
  let seeded: SeededMultiOrg;
  let adminIdle: BootstrappedUser;
  let adminCap: BootstrappedUser;
  let targetIdle: BootstrappedUser;
  let targetCap: BootstrappedUser;
  const membershipsToClean: string[] = [];
  const usersToClean: string[] = [];

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    ds = module.get(DataSource);
    jwt = module.get(JwtService);
    sweeper = app.get(PlatformImpersonationSweeperService, { strict: false });

    seeded = await seedMultiOrg(ds, jwt);

    const platformRole = await ds.getRepository(Role).findOneOrFail({ where: { roleENUM: RoleENUM.PLATFORM_ADMIN } });

    adminIdle = await bootstrapPlatformUser(ds, jwt, [PermissionENUM.PLATFORM_ADMIN, PermissionENUM.PLATFORM_IMPERSONATE]);
    membershipsToClean.push((await ds.getRepository(RoleMembership).save(ds.getRepository(RoleMembership).create({ userId: adminIdle.user.userId, organizationId: undefined, roleId: platformRole.roleId, isActive: true }))).roleMembershipId);
    usersToClean.push(adminIdle.user.userId);

    adminCap = await bootstrapPlatformUser(ds, jwt, [PermissionENUM.PLATFORM_ADMIN, PermissionENUM.PLATFORM_IMPERSONATE]);
    membershipsToClean.push((await ds.getRepository(RoleMembership).save(ds.getRepository(RoleMembership).create({ userId: adminCap.user.userId, organizationId: undefined, roleId: platformRole.roleId, isActive: true }))).roleMembershipId);
    usersToClean.push(adminCap.user.userId);

    targetIdle = await bootstrapTestUser(ds, seeded.orgs[0].organizationId, jwt, [PermissionENUM.FLOW_READ], RoleENUM.ADMIN);
    membershipsToClean.push(targetIdle.roleMembershipId);
    usersToClean.push(targetIdle.user.userId);

    targetCap = await bootstrapTestUser(ds, seeded.orgs[0].organizationId, jwt, [PermissionENUM.FLOW_READ], RoleENUM.ADMIN);
    membershipsToClean.push(targetCap.roleMembershipId);
    usersToClean.push(targetCap.user.userId);
  });

  afterAll(async () => {
    await ds.query(`DELETE FROM impersonation_elevations WHERE "sessionId" IN (SELECT id FROM impersonation_sessions WHERE "adminUserId" = ANY($1::uuid[]))`, [[adminIdle.user.userId, adminCap.user.userId]]);
    await ds.query(`DELETE FROM impersonation_sessions WHERE "adminUserId" = ANY($1::uuid[])`, [[adminIdle.user.userId, adminCap.user.userId]]);
    await ds.query(`DELETE FROM platform_audit_logs WHERE "actorUserId" = ANY($1::uuid[])`, [[adminIdle.user.userId, adminCap.user.userId]]);
    await ds.query(`DELETE FROM platform_event_logs WHERE "actorUserId" = ANY($1::uuid[])`, [[adminIdle.user.userId, adminCap.user.userId]]);
    await Promise.all(membershipsToClean.map((id) => ds.getRepository(RoleMembership).delete({ roleMembershipId: id })));
    await Promise.all(usersToClean.map((id) => ds.getRepository(User).delete({ userId: id })));
    await seeded.cleanup();
    await app.close();
  });

  it('ends a session whose lastActivityAt is older than IMPERSONATION_IDLE_TIMEOUT_MIN', async () => {
    // INSERT directly: idle row (last activity 30min ago, default idle threshold is 15min).
    const past = new Date(Date.now() - 30 * 60_000).toISOString();
    await ds.query(
      `INSERT INTO impersonation_sessions
       ("id", "adminUserId", "targetUserId", "targetOrgId", "reason", "startedAt", "expiresAt", "lastActivityAt")
       VALUES (uuidv7(), $1, $2, $3, $4, $5, NOW() + INTERVAL '1 hour', $5)`,
      [adminIdle.user.userId, targetIdle.user.userId, seeded.orgs[0].organizationId, 'sweeper idle e2e (SUP-9006A)', past],
    );

    await sweeper.sweep();

    const row = await ds.query<SessionEndReasonRow[]>(`SELECT "endReason" FROM impersonation_sessions WHERE "adminUserId" = $1`, [adminIdle.user.userId]);
    expect(row).toHaveLength(1);
    expect(row[0].endReason).toBe('idle');
  });

  it('ends a session whose startedAt is older than IMPERSONATION_HARD_CAP_HOURS', async () => {
    // INSERT directly: started 5 hours ago (default hard-cap is 4h).
    const longAgo = new Date(Date.now() - 5 * 3_600_000).toISOString();
    await ds.query(
      `INSERT INTO impersonation_sessions
       ("id", "adminUserId", "targetUserId", "targetOrgId", "reason", "startedAt", "expiresAt", "lastActivityAt")
       VALUES (uuidv7(), $1, $2, $3, $4, $5, NOW() + INTERVAL '1 hour', NOW())`,
      [adminCap.user.userId, targetCap.user.userId, seeded.orgs[0].organizationId, 'sweeper cap e2e (SUP-9006B)', longAgo],
    );

    await sweeper.sweep();

    const row = await ds.query<SessionEndReasonRow[]>(`SELECT "endReason" FROM impersonation_sessions WHERE "adminUserId" = $1`, [adminCap.user.userId]);
    expect(row).toHaveLength(1);
    expect(row[0].endReason).toBe('hard_cap');
  });
});
