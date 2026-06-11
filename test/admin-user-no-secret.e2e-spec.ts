/**
 * Admin user endpoints must never leak sensitive User columns over the wire.
 *
 * Regression-lock for the web-remediation svc follow-up, which claimed
 * GET /admin/users/:id returns the raw User incl. hashedPassword. It does NOT:
 * adminUser.service hand-builds AdminUserDetailDTO, the column carries @Exclude(),
 * and a global ClassSerializerInterceptor is registered. This e2e proves it
 * end-to-end (controller + interceptor + serialization) — the layer that decides
 * what reaches the browser's React Query cache. The generic interceptor mechanism
 * is separately proven by serialization.e2e-spec.ts.
 *
 * Auth: AdminUserController uses AccessTokenGuard + PermissionsRESTGuard, which
 * read PLATFORM_ADMIN from the JWT (organizationId: null). The platform-scoped
 * RoleMembership row mirrors platform-cost-usage and stays robust to guard changes.
 *
 * DB env (DB_NAME/DB_READ_NAME=kineticflux_svc_test) is set by the npm script,
 * not here — the DataSource resolves the DB name at import time.
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test, TestingModule } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { PermissionENUM, Role, RoleENUM, RoleMembership, User } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { bootstrapPlatformUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer, jsonBody } from './helpers/http.js';

// @Exclude()'d columns on the User entity — none may cross the wire.
const SENSITIVE_USER_KEYS = ['hashedPassword', 'verificationCode', 'verificationCodeExpiry', 'passwordResetCodeHash', 'passwordResetCodeExpiresAt'] as const;

describe('Admin user endpoints never leak secrets (e2e)', () => {
  let app: INestApplication;
  let module: TestingModule;
  let ds: DataSource;
  let jwt: JwtService;

  let platformAdmin: BootstrappedUser;
  let platformMembership: RoleMembership;
  let targetUserId: string;

  beforeAll(async () => {
    module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();

    ds = module.get(DataSource);
    jwt = module.get(JwtService);

    platformAdmin = await bootstrapPlatformUser(ds, jwt, [PermissionENUM.PLATFORM_ADMIN]);

    // Platform-scoped (organizationId IS NULL) membership row — harmless even
    // though PermissionsRESTGuard reads the JWT; mirrors platform-cost-usage.
    const platformRole = await ds.getRepository(Role).findOneOrFail({ where: { roleENUM: RoleENUM.PLATFORM_ADMIN } });
    platformMembership = await ds.getRepository(RoleMembership).save(
      ds.getRepository(RoleMembership).create({
        userId: platformAdmin.user.userId,
        roleId: platformRole.roleId,
        isActive: true,
      }),
    );

    // Give the platform admin's OWN row secrets, so /auth/profile has something
    // to (not) leak.
    await ds.getRepository(User).update({ userId: platformAdmin.user.userId }, { hashedPassword: 'OWN-SECRET-HASH', passwordResetCodeHash: 'OWN-RESET-SECRET' });

    // A separate target user with sensitive columns populated.
    // verificationCode is @Generated('uuid') — let Postgres auto-generate it.
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const target = await ds.getRepository(User).save(
      ds.getRepository(User).create({
        emailOrUserName: `e2e-secret-target-${stamp}@e2e.test`,
        name: `secret-target-${stamp}`,
        isAccountActive: true,
        tokenVersion: 1,
        hashedPassword: 'TARGET-SECRET-HASH',
        passwordResetCodeHash: 'TARGET-RESET-SECRET',
      }),
    );
    targetUserId = target.userId;
  });

  afterAll(async () => {
    if (targetUserId) await ds.getRepository(User).delete({ userId: targetUserId });
    if (platformMembership) await ds.getRepository(RoleMembership).delete({ roleMembershipId: platformMembership.roleMembershipId });
    if (platformAdmin) await deleteBootstrappedUser(ds, platformAdmin);
    await app.close();
  });

  it('GET /admin/users/:userId omits every sensitive User column', async () => {
    const res = await request(httpServer(app)).get(`/admin/users/${targetUserId}`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(200);
    const body = jsonBody<Record<string, unknown>>(res);
    expect(body.userId).toBe(targetUserId);
    for (const k of SENSITIVE_USER_KEYS) expect(body[k]).toBeUndefined();
    // Belt-and-suspenders: the serialized JSON must not contain the secret values.
    expect(JSON.stringify(body)).not.toContain('TARGET-SECRET-HASH');
    expect(JSON.stringify(body)).not.toContain('TARGET-RESET-SECRET');
  });

  it('GET /auth/profile omits every sensitive User column', async () => {
    const res = await request(httpServer(app)).get('/auth/profile').set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(200);
    const body = jsonBody<Record<string, unknown>>(res);
    for (const k of SENSITIVE_USER_KEYS) expect(body[k]).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain('OWN-SECRET-HASH');
    expect(JSON.stringify(body)).not.toContain('OWN-RESET-SECRET');
  });
});
