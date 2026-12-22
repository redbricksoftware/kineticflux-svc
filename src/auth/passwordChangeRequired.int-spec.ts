import { config as loadEnv } from 'dotenv';
loadEnv();

import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import * as bcrypt from 'bcrypt';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { User } from '@kineticflux/shared-dto';
import type { AdminUserService as AdminUserServiceType } from './services/adminUser.service.js';
import { GlobalExceptionFilter } from '../exception.filter.js';
import { httpServer, jsonBody } from '../../test/helpers/http.js';

/**
 * PL-1 — end-to-end lifecycle of the forced temp-password change, against a
 * real Nest app + real HTTP (not mocked repos): an account flagged
 * mustChangePassword (none is created that way since D35, but some exist) -> a genuine POST /auth/login with the temp password ->
 * the global PasswordChangeRequiredGuard blocks every non-allowlisted route ->
 * POST /auth/change-password clears the flag and mints a fresh session -> the
 * old (pre-change) access token is dead (tokenVersion bump).
 *
 * Boots the full AppModule the same way `runs-module-wiring.smoke.int-spec.ts`
 * does (env fallbacks + a post-env dynamic import, since a static import would
 * resolve `process.env.DB_HOST` et al at decorator-evaluation time, before this
 * file's own env lines run) and drives it over real HTTP the same way
 * `test/global-rbac-guard.e2e-spec.ts` does (supertest against
 * `app.getHttpServer()`). Kept under `src/auth/*.int-spec.ts` rather than
 * `test/*.e2e-spec.ts` — the int tier already boots the full AppModule for HTTP
 * assertions (see the sibling smoke above) and this feature is entirely
 * auth-module-local; it needs none of the e2e tier's extra nock/IMDS
 * scaffolding (test/setup-env.ts) or Vault/testcontainer specifics beyond what
 * `npm run test:int` already provisions via global-setup-vault.
 *
 * Run via `npm run test:int`.
 */
describe('PL-1 forced password-change lifecycle (int)', () => {
  let app: INestApplication;
  let moduleRef: TestingModule;
  let ds: DataSource;
  let adminUsers: AdminUserServiceType;
  let userId: string | undefined;

  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const email = `pl1-lifecycle-${stamp}@e2e.test`;
  // Both pass the real assertPasswordStrength gate (>=12 chars, zxcvbn score
  // >= 3 with the util's real dictionary — verified against the actual
  // @zxcvbn-ts options, not asserted from a mock).
  const TEMP_PASSWORD = 'correct-horse-battery-staple-92';
  const NEW_PASSWORD = 'purple-glacier-hallway-nebula-63';

  beforeAll(async () => {
    // Mirrors runs-module-wiring.smoke.int-spec.ts: non-overriding fallbacks
    // (dotenv/config above + the int tier's setup-env-vars.ts setupFile have
    // already populated process.env from .env / the npm script by the time
    // this runs, in every environment that has one) so a bare `jest --config`
    // invocation without a local .env still boots.
    process.env.DB_PASSWORD ??= 'mysecretpassword';
    process.env.REDIS_URL ??= 'redis://localhost:6379';
    process.env.JWT_ACCESS_SECRET ??= 'int-access-secret-with-enough-entropy-for-prod-check';
    process.env.JWT_REFRESH_SECRET ??= 'int-refresh-secret-with-enough-entropy-for-prod-check';

    // AppModule must load AFTER the env fallbacks above; a static top-of-file
    // import would resolve too early (same reasoning as the sibling smoke).
    const { AppModule } = await import('../app.module.js');
    const { AdminUserService } = await import('./services/adminUser.service.js');

    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    // Mirrors main.ts's bootstrap() — TestingModule.createNestApplication()
    // does NOT run main.ts, so without this the ForbiddenException body would
    // be Nest's bare default shape ({code, message}, no statusCode/error),
    // not the real wire shape production callers actually see.
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();

    ds = moduleRef.get(DataSource);
    adminUsers = moduleRef.get(AdminUserService);
  }, 30000);

  afterAll(async () => {
    if (userId) await ds.getRepository(User).delete({ userId });
    await app.close();
  });

  it('runs the full admin-create -> forced-change -> cleared lifecycle', async () => {
    // 1. An account from before D35, when staff chose a temporary password.
    const created = await adminUsers.create({ emailOrUserName: email, name: 'PL1 Lifecycle' });
    userId = created.userId;
    await ds.getRepository(User).update({ userId }, { hashedPassword: await bcrypt.hash(TEMP_PASSWORD, 12), mustChangePassword: true });

    // 2. POST /auth/login (temp password) -> 200; body.user.mustChangePassword === true.
    const loginRes = await request(httpServer(app)).post('/auth/login').send({ emailOrUserName: email, password: TEMP_PASSWORD }).expect(200);
    const loginBody = jsonBody<{ accessToken: string; user: { mustChangePassword: boolean } }>(loginRes);
    expect(loginBody.user.mustChangePassword).toBe(true);
    const oldToken = loginBody.accessToken;
    expect(typeof oldToken).toBe('string');

    // 3. GET /organizations (authenticated, @NoPermissionCheck(), NOT
    //    @AllowedDuringPasswordChange — svc-H4 / passwordChangeAllowlist spec's
    //    frozen 3-route list is {changePassword, profile, useraccess}) with the
    //    token -> 403, body.code === 'PASSWORD_CHANGE_REQUIRED'. This user has
    //    zero role memberships, so absent the PL-1 gate the route would 200
    //    with an empty org list (OrganizationService.list's own visibility
    //    filter, not RBAC) — the 403 here is proof the password gate itself
    //    fired, not some unrelated authz failure.
    const gatedRes = await request(httpServer(app)).get('/organizations').set('Authorization', `Bearer ${oldToken}`).expect(403);
    const gatedBody = jsonBody<{ code?: string; statusCode?: number }>(gatedRes);
    expect(gatedBody.code).toBe('PASSWORD_CHANGE_REQUIRED');
    expect(gatedBody.statusCode).toBe(403);

    // 4. GET /auth/profile -> 200 (allowlisted).
    await request(httpServer(app)).get('/auth/profile').set('Authorization', `Bearer ${oldToken}`).expect(200);

    // 5. POST /auth/change-password { oldPassword: temp, newPassword: strong } ->
    //    200; body.user.mustChangePassword === false; new accessToken present.
    const changeRes = await request(httpServer(app)).post('/auth/change-password').set('Authorization', `Bearer ${oldToken}`).send({ oldPassword: TEMP_PASSWORD, newPassword: NEW_PASSWORD }).expect(200);
    const changeBody = jsonBody<{ accessToken: string; user: { mustChangePassword: boolean } }>(changeRes);
    expect(changeBody.user.mustChangePassword).toBe(false);
    expect(typeof changeBody.accessToken).toBe('string');
    expect(changeBody.accessToken).not.toBe(oldToken);
    const newToken = changeBody.accessToken;

    // 6. Repeat step 3 with the NEW token -> not 403-PASSWORD_CHANGE_REQUIRED
    //    (RBAC/visibility result is fine — this user has zero memberships, so
    //    OrganizationService.list's own filter returns an empty page, 200).
    const afterRes = await request(httpServer(app)).get('/organizations').set('Authorization', `Bearer ${newToken}`);
    if (afterRes.status === 403) {
      expect(jsonBody<{ code?: string }>(afterRes).code).not.toBe('PASSWORD_CHANGE_REQUIRED');
    } else {
      expect(afterRes.status).toBe(200);
    }

    // 7. Old token from step 2 -> 401 (tokenVersion bumped by change-password).
    await request(httpServer(app)).get('/auth/profile').set('Authorization', `Bearer ${oldToken}`).expect(401);
  });
});
