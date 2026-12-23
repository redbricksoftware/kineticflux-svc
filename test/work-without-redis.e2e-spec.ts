import type { NestExpressApplication } from '@nestjs/platform-express';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { FlowRun, PermissionENUM } from '@kineticflux/shared-dto';
import { collectRoutes } from '../test-support/routeTable.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer, jsonBody } from './helpers/http.js';
import { deleteSeededOrg, seedOrgAndFlow, type SeededFixture } from './helpers/seedFixtures.js';
import { SwitchedRedis } from './helpers/switchedRedis.js';
import { setRedisUrl } from './helpers/testRedis.js';
import { prodValidationPipe } from './helpers/validationPipe.js';

/** svc-916-01: without Redis a signed-in request works or answers 503, and readiness says what is true (D42). */
describe('Working without Redis (e2e)', () => {
  const redis = new SwitchedRedis(new URL(process.env.REDIS_URL ?? 'redis://localhost:6379'));
  const before = { redisUrl: process.env.REDIS_URL, nodeEnv: process.env.NODE_ENV };
  let app: NestExpressApplication;
  let ds: DataSource;
  let fixture: SeededFixture;
  let user: BootstrappedUser;
  let org: string;
  let address = 0;

  const call = (method: 'get' | 'post' | 'patch', path: string, from = `198.51.100.${++address}`): request.Test => request(httpServer(app))[method](path).set('X-Forwarded-For', from).set('Authorization', `Bearer ${user.accessToken}`);

  const inBatches = async (paths: string[], work: (path: string) => Promise<void>): Promise<void> => {
    for (let i = 0; i < paths.length; i += 20) await Promise.all(paths.slice(i, i + 20).map(work));
  };

  beforeAll(async () => {
    setRedisUrl(process.env, await redis.listen());
    const { AppModule } = await import('../src/app.module.js'); // reads REDIS_URL when it is imported
    const { GlobalExceptionFilter } = await import('../src/exception.filter.js');
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication<NestExpressApplication>();
    app.set('trust proxy', true);
    app.useGlobalPipes(prodValidationPipe());
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();
    ds = module.get(DataSource);
    fixture = await seedOrgAndFlow(ds);
    org = `/organizations/${fixture.org.organizationId}`;
    user = await bootstrapTestUser(ds, fixture.org.organizationId, module.get(JwtService), Object.values(PermissionENUM));
    process.env.NODE_ENV = 'development'; // rate limits are off under 'test'
  });
  afterEach(() => redis.set('up'));
  afterAll(async () => {
    process.env.NODE_ENV = before.nodeEnv;
    await deleteSeededOrg(ds, fixture.org.organizationId);
    await deleteBootstrappedUser(ds, user);
    await app.close();
    redis.close();
    setRedisUrl(process.env, before.redisUrl);
  });

  it('answers 500 on no route that reads', async () => {
    const { AppModule } = await import('../src/app.module.js');
    const ids: Record<string, string> = { orgId: fixture.org.organizationId, organizationId: fixture.org.organizationId, flowId: fixture.flow.flowId };
    // Streams do not end, and a callback of a vendor is not called by a person who is signed in.
    const paths = (await collectRoutes(AppModule)).filter((r) => r.method === 'GET' && !/stream|events$|oauth\/callback$/.test(r.path)).map((r) => r.path.replace(/:(\w+)/g, (_, name: string) => ids[name] ?? randomUUID()));
    expect(paths.length).toBeGreaterThan(100);
    redis.set('refusing');
    const failed: string[] = [];
    await inBatches(paths, async (path) => {
      if ((await call('get', path)).status === 500) failed.push(path);
    });
    expect(failed).toEqual([]);
  });

  describe.each(['refusing', 'silent'] as const)('while Redis is %s', (mode) => {
    it('reads and saves', async () => {
      redis.set(mode);
      await call('get', `${org}/flows`).expect(200);
      await call('get', `${org}/flows/${fixture.flow.flowId}`).expect(200);
      await call('get', `${org}/connectors`).expect(200);
      await call('patch', `${org}/flows/${fixture.flow.flowId}`)
        .send({ name: `renamed ${mode}` })
        .expect(200);
    });

    it('refuses to start a run, and creates none', async () => {
      const runs = (): Promise<number> => ds.getRepository(FlowRun).countBy({ flow: { flowId: fixture.flow.flowId } });
      const count = await runs();
      redis.set(mode);
      const res = await call('post', `${org}/flows/${fixture.flow.flowId}/runs`).send({ mode: 'test' }).expect(503);
      expect(res.headers['retry-after']).toBe('5');
      expect(await runs()).toBe(count);
    });

    it('still limits the requests of one address', async () => {
      const from = `192.0.2.${mode.length}`;
      redis.set(mode);
      const statuses: number[] = [];
      await inBatches(Array<string>(301).fill(`${org}/flows`), async (path) => {
        statuses.push((await call('get', path, from)).status);
      });
      expect([200, 429].map((status) => statuses.filter((s) => s === status).length)).toEqual([300, 1]);
    });

    it('answers 503 where a stricter limit must be counted by all servers', async () => {
      redis.set(mode);
      const res = await call('post', `${org}/connectors/slack/oauth/start`).send({}).expect(503);
      expect(jsonBody<{ code: string }>(res).code).toBe('REDIS_UNAVAILABLE');
    });

    it('is ready, says that Redis is away, and answers before the probe of the orchestrator gives up', async () => {
      redis.set(mode);
      const started = Date.now();
      const res = await call('get', '/health/ready').expect(200);
      expect(Date.now() - started).toBeLessThan(900);
      expect(jsonBody<{ degraded: string[] }>(res).degraded).toContain('redis is unreachable from this pod');
    });
  });
});
