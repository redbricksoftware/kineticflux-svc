import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { Redis } from 'ioredis';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { OrganizationVault, OrgVaultStatusENUM, PermissionENUM, PlatformAuditLog, RoleENUM, SecretAccessLog } from '@kineticflux/shared-dto';
import { bootstrapPlatformUser, bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer } from './helpers/http.js';
import { deleteSeededOrg, seedOrgAndFlow, type SeededFixture } from './helpers/seedFixtures.js';
import { SwitchedRedis } from './helpers/switchedRedis.js';
import { setRedisUrl } from './helpers/testRedis.js';
import { prodValidationPipe } from './helpers/validationPipe.js';

/** The lock is decided by a row in Postgres, so it has to work when Redis does not (svc-903-05). */
describe('Locking a vault without Redis (e2e)', () => {
  const redis = new SwitchedRedis(new URL(process.env.REDIS_URL ?? 'redis://localhost:6379'));
  const before = { redisUrl: process.env.REDIS_URL, nodeEnv: process.env.NODE_ENV };
  let app: INestApplication;
  let ds: DataSource;
  let org: SeededFixture;
  let owner: BootstrappedUser;
  let staff: BootstrappedUser;

  const post = (path: string, user?: BootstrappedUser): request.Test => {
    const req = request(httpServer(app)).post(path);
    return user ? req.set('Authorization', `Bearer ${user.accessToken}`) : req;
  };
  const status = async (): Promise<string> => (await ds.getRepository(OrganizationVault).findOneByOrFail({ organizationId: org.org.organizationId })).status;

  beforeAll(async () => {
    setRedisUrl(process.env, await redis.listen());
    const { AppModule } = await import('../src/app.module.js'); // reads REDIS_URL when it is imported
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(prodValidationPipe());
    await app.init();
    ds = module.get(DataSource);
    const jwt = module.get(JwtService);
    org = await seedOrgAndFlow(ds);
    owner = await bootstrapTestUser(ds, org.org.organizationId, jwt, [PermissionENUM.MANAGE_ORG_VAULT], RoleENUM.OWNER);
    staff = await bootstrapPlatformUser(ds, jwt, [PermissionENUM.PLATFORM_ADMIN]);
  });
  beforeEach(async () => {
    process.env.NODE_ENV = 'development'; // rate limits are off under 'test'
    await ds.getRepository(OrganizationVault).upsert({ organizationId: org.org.organizationId, status: OrgVaultStatusENUM.ACTIVE, kekVersion: 1, transitKeyName: 'e2e' }, ['organizationId']);
  });
  afterEach(() => {
    process.env.NODE_ENV = before.nodeEnv;
    redis.set('up');
  });
  afterAll(async () => {
    const organizationId = org.org.organizationId;
    await ds.getRepository(SecretAccessLog).delete({ organizationId });
    await ds.getRepository(OrganizationVault).delete({ organizationId });
    await ds.getRepository(PlatformAuditLog).delete({ actorUserId: staff.user.userId });
    await deleteBootstrappedUser(ds, owner);
    await deleteBootstrappedUser(ds, staff);
    await deleteSeededOrg(ds, organizationId);
    await app.close();
    redis.close();
    setRedisUrl(process.env, before.redisUrl);
  });

  it('the lock keeps its rate limit while Redis works', async () => {
    const res = await post(`/organizations/${org.org.organizationId}/vault/lock`, owner).expect(200);
    expect(res.headers['x-ratelimit-limit']).toBe('300');
  });

  it.each(['organization', 'platform'] as const)('the %s lock is refused once its limit is used up', async (who) => {
    const orgId = org.org.organizationId;
    const lock = (): request.Test => (who === 'platform' ? post(`/admin/organizations/${orgId}/vault/lock`, staff) : post(`/organizations/${orgId}/vault/lock`, owner));
    const client = new Redis(process.env.REDIS_URL!);
    try {
      for (const key of await client.keys('kf:throttle:*')) await client.del(key);
      await lock().expect(200);
      const [counter] = await client.keys('kf:throttle:*');
      expect(await client.get(counter)).toBe('1');
      await client.set(counter, '299', 'KEEPTTL');
      await ds.getRepository(OrganizationVault).update({ organizationId: orgId }, { status: OrgVaultStatusENUM.ACTIVE });
      await lock().expect(200);
      await ds.getRepository(OrganizationVault).update({ organizationId: orgId }, { status: OrgVaultStatusENUM.ACTIVE });
      await lock().expect(429);
      expect(await status()).toBe('ACTIVE');
    } finally {
      for (const key of await client.keys('kf:throttle:*')) await client.del(key);
      client.disconnect();
    }
  });

  describe.each(['refusing', 'silent'] as const)('while Redis is %s', (mode) => {
    it.each(['organization', 'platform'] as const)('the %s lock locks', async (who) => {
      redis.set(mode);
      const orgId = org.org.organizationId;
      const started = Date.now();
      const res = await (who === 'platform' ? post(`/admin/organizations/${orgId}/vault/lock`, staff) : post(`/organizations/${orgId}/vault/lock`, owner));
      expect([res.status, await status()]).toEqual([200, 'LOCKED']);
      expect(Date.now() - started).toBeLessThan(4000);
    });

    it('it still asks who is calling', async () => {
      redis.set(mode);
      await post(`/organizations/${org.org.organizationId}/vault/lock`).expect(401);
      await post(`/admin/organizations/${org.org.organizationId}/vault/lock`, owner).expect(403);
      expect(await status()).toBe('ACTIVE');
    });

    it('no other route is let through without its rate limit', async () => {
      redis.set(mode);
      await post(`/organizations/${org.org.organizationId}/vault/verify-token`, owner).send({ token: 'x' }).expect(503);
      await post('/auth/password-reset/request').send({ emailOrUserName: 'a@e2e.test' }).expect(503);
    });
  });
});
