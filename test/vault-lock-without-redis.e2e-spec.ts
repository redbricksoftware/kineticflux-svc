import { type AddressInfo, connect, createServer, type Server, type Socket } from 'node:net';
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { OrganizationVault, OrgVaultStatusENUM, PermissionENUM, PlatformAuditLog, RoleENUM, SecretAccessLog } from '@kineticflux/shared-dto';
import { bootstrapPlatformUser, bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer } from './helpers/http.js';
import { deleteSeededOrg, seedOrgAndFlow, type SeededFixture } from './helpers/seedFixtures.js';
import { prodValidationPipe } from './helpers/validationPipe.js';

/** Redis behind a switch: `up`, `refusing` connections, or `silent` (accepts, never answers). */
class SwitchedRedis {
  private mode: 'up' | 'refusing' | 'silent' = 'up';
  private readonly sockets = new Set<Socket>();
  private readonly server: Server;

  constructor(target: URL) {
    this.server = createServer((client) => {
      this.track(client);
      if (this.mode === 'refusing') return void client.destroy();
      const upstream = this.track(connect(Number(target.port), target.hostname));
      client.on('data', (d) => this.mode === 'up' && upstream.write(d));
      upstream.on('data', (d) => this.mode === 'up' && client.write(d));
      client.on('close', () => upstream.destroy());
      upstream.on('close', () => client.destroy());
    });
  }

  async listen(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    return `redis://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  set(mode: 'up' | 'refusing' | 'silent'): void {
    const wasSilent = this.mode === 'silent';
    this.mode = mode;
    if (mode === 'refusing' || wasSilent) for (const s of this.sockets) s.destroy();
  }

  close(): void {
    this.set('refusing');
    this.server.close();
  }

  private track(socket: Socket): Socket {
    this.sockets.add(socket);
    socket.on('error', () => undefined).on('close', () => this.sockets.delete(socket));
    return socket;
  }
}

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
    process.env.REDIS_URL = await redis.listen();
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
    process.env.REDIS_URL = before.redisUrl;
  });

  it('the lock keeps its rate limit while Redis works', async () => {
    const res = await post(`/organizations/${org.org.organizationId}/vault/lock`, owner).expect(200);
    expect(res.headers['x-ratelimit-limit']).toBe('300');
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
      await post(`/organizations/${org.org.organizationId}/vault/verify-token`, owner).send({ token: 'x' }).expect(500);
      await post('/auth/login').send({ emailOrUserName: 'a@e2e.test', password: 'x' }).expect(500);
    });
  });
});
