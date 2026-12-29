/**
 * eval-svc proxy e2e suite.
 *
 * Boots AppModule with the real Postgres/Redis dev stack (same pattern as
 * token-svc.e2e-spec.ts). Upstream eval-svc is mocked at the axios layer
 * using nock against EVAL_SVC_BASE_URL.
 *
 * Test cases:
 *   1. GET /admin/eval-svc/test-cases (PLATFORM_ADMIN) → prefix stripped,
 *      downstream receives Authorization: Bearer <EVAL_INTERNAL_TOKEN>,
 *      user JWT cookie IS forwarded to eval-svc (spec §9).
 *   2. POST /admin/eval-svc/test-cases with a body → body forwarded byte-identical.
 *   3. Non-admin JWT → 403.
 *   4. GET /admin/eval-svc/runs/abc-123/events → Content-Type: text/event-stream,
 *      Connection: keep-alive, downstream SSE stream piped through.
 */
import type http from 'node:http';
import { type AddressInfo, connect as openSocket } from 'node:net';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { Readable } from 'node:stream';
import nock from 'nock';
import request from 'supertest';
import { PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { EVAL_SVC_REDIS_CLIENT, EVAL_SVC_SSE_ACTIVE_KEY } from '../src/eval-svc/eval-svc.constants.js';
import { EvalSvcProxyService } from '../src/eval-svc/eval-svc-proxy.service.js';
import { GlobalExceptionFilter } from '../src/exception.filter.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer, jsonBody } from './helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg } from './helpers/seedFixtures.js';
import { disableUpstreamNet } from './helpers/tokenSvcNock.js';

/** Minimal eval-svc test-case shape asserted by this proxy suite. */
interface EvalTestCaseRow {
  id: string;
  name: string;
}

/** {items, nextCursor} list envelope returned by the eval-svc proxy. */
interface EvalTestCaseList {
  items: EvalTestCaseRow[];
  nextCursor: string | null;
}

const EVAL_SVC_BASE_URL = process.env.EVAL_SVC_BASE_URL ?? 'http://eval-svc.test';
const EVAL_INTERNAL_TOKEN = process.env.EVAL_INTERNAL_TOKEN ?? 'eval-internal-test-token-with-enough-entropy';

/** Nock scope that asserts the internal-token header is present. */
function evalSvcNock(): nock.Scope {
  return nock(EVAL_SVC_BASE_URL).matchHeader('authorization', `Bearer ${EVAL_INTERNAL_TOKEN}`);
}

describe('Eval-svc proxy (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;

  let orgAId: string;
  let platformAdmin: BootstrappedUser; // PLATFORM_ADMIN, organizationId: null
  let memberA: BootstrappedUser; // FLOW_READ in org A only

  beforeAll(async () => {
    disableUpstreamNet();

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();

    ds = moduleRef.get(DataSource);
    jwt = moduleRef.get(JwtService);

    const fixtureA = await seedOrgAndFlow(ds);
    orgAId = fixtureA.org.organizationId;

    // Bootstrap a PLATFORM_ADMIN with a NULL-org membership (mirrors token-svc spec).
    platformAdmin = await bootstrapTestUser(ds, orgAId, jwt, [PermissionENUM.PLATFORM_ADMIN], RoleENUM.PLATFORM_ADMIN);
    platformAdmin = {
      ...platformAdmin,
      accessToken: jwt.sign(
        {
          sub: platformAdmin.user.userId,
          username: platformAdmin.user.emailOrUserName,
          tokenVersion: platformAdmin.user.tokenVersion,
          userPermissions: [{ organizationId: null, permissions: [PermissionENUM.PLATFORM_ADMIN] }],
        },
        { secret: process.env.JWT_ACCESS_SECRET, expiresIn: '15m' },
      ),
    };

    memberA = await bootstrapTestUser(ds, orgAId, jwt, [PermissionENUM.FLOW_READ], RoleENUM.MEMBER);
  });

  afterAll(async () => {
    nock.cleanAll();
    nock.enableNetConnect();
    await deleteBootstrappedUser(ds, platformAdmin);
    await deleteBootstrappedUser(ds, memberA);
    await deleteSeededOrg(ds, orgAId);
    await app.close();
  });

  afterEach(() => nock.cleanAll());

  // ─── Test case 1: prefix stripped + internal token attached ──────────

  describe('prefix stripping and internal token', () => {
    it('GET /admin/eval-svc/test-cases strips prefix and attaches internal token', async () => {
      const upstreamItems = [{ id: 'tc-1', name: 'smoke' }];
      evalSvcNock().get('/test-cases').reply(200, { items: upstreamItems, nextCursor: null });

      const res = await request(httpServer(app)).get('/admin/eval-svc/test-cases').set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(200);

      expect(jsonBody<EvalTestCaseList>(res).items[0].id).toBe('tc-1');
    });

    it('forwards X-Kf-User-Id but never the raw Cookie header (ASMISC-18, spec §9)', async () => {
      // ASMISC-18 (d8fd4f30, 2026-06-04): the proxy used to forward the entire
      // browser Cookie jar downstream — a future svc-set sensitive cookie would
      // have leaked to eval-svc. It now forwards only the validated user id as
      // a targeted X-Kf-User-Id header and never sends Cookie at all.
      const fakeCookie = `kf_refresh=some-refresh-token; kf_session=sess-abc`;
      let capturedHeaders: Record<string, string> = {};
      const scope = nock(EVAL_SVC_BASE_URL)
        .matchHeader('authorization', `Bearer ${EVAL_INTERNAL_TOKEN}`)
        .get('/test-cases')
        .reply((request: Request) => {
          capturedHeaders = Object.fromEntries(request.headers);
          return [200, { items: [], nextCursor: null }];
        });

      await request(httpServer(app)).get('/admin/eval-svc/test-cases').set('Authorization', `Bearer ${platformAdmin.accessToken}`).set('Cookie', fakeCookie).expect(200);

      // scope.isDone() = nock matched the internal-token Authorization header.
      // We assert isDone() on this specific scope rather than pendingMocks()===0
      // because setup-env.ts registers persistent cloud-metadata IMDS
      // suppressor interceptors that are always "pending".
      expect(scope.isDone()).toBe(true);
      expect(capturedHeaders['x-kf-user-id']).toBe(platformAdmin.user.userId);
      expect(capturedHeaders['cookie']).toBeUndefined();
    });

    it('forwards query params to eval-svc', async () => {
      evalSvcNock().get('/test-cases').query({ limit: '5', cursor: 'c1' }).reply(200, { items: [], nextCursor: null });

      await request(httpServer(app)).get('/admin/eval-svc/test-cases?limit=5&cursor=c1').set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(200);
    });
  });

  // ─── Test case 2: POST body forwarded ────────────────────────────────

  describe('POST body forwarding', () => {
    it('POST /admin/eval-svc/test-cases forwards body byte-identical', async () => {
      const requestBody = {
        name: 'billing-smoke',
        systemPrompt: 'You are a billing assistant.',
        userPrompt: 'Convert to invoice JSON.',
        inputData: 'Bill Acme $2400',
        evalType: 'JSON_EXACT',
        expectedJson: { amount: 2400 },
        models: [{ provider: 'ANTHROPIC', modelId: 'claude-sonnet-4-6' }],
      };
      const upstreamResponse = { id: 'tc-new', ...requestBody };

      evalSvcNock().post('/test-cases', requestBody).reply(201, upstreamResponse);

      const res = await request(httpServer(app)).post('/admin/eval-svc/test-cases').set('Authorization', `Bearer ${platformAdmin.accessToken}`).send(requestBody).expect(201);

      const created = jsonBody<EvalTestCaseRow>(res);
      expect(created.id).toBe('tc-new');
      expect(created.name).toBe('billing-smoke');
    });
  });

  // ─── Test case 3: non-admin JWT → 403 ────────────────────────────────

  describe('authorization', () => {
    it('returns 401 when no JWT provided', async () => {
      await request(httpServer(app)).get('/admin/eval-svc/test-cases').expect(401);
    });

    it('returns 403 for org member without PLATFORM_ADMIN', async () => {
      await request(httpServer(app)).get('/admin/eval-svc/test-cases').set('Authorization', `Bearer ${memberA.accessToken}`).expect(403);
    });
  });

  // ─── Test case 4: SSE stream piped through ───────────────────────────

  describe('SSE pass-through', () => {
    it('GET /admin/eval-svc/runs/:id/events returns text/event-stream and pipes content', async () => {
      const sseContent = 'event: cell.status\ndata: {"cellId":"c1","status":"RUNNING"}\n\nevent: run.completed\ndata: {"runId":"r1","status":"COMPLETED"}\n\n';

      // Nock with a streaming reply.
      evalSvcNock()
        .get('/runs/run-abc/events')
        .reply(200, () => Readable.from(sseContent), {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
        });

      const res = await request(httpServer(app))
        .get('/admin/eval-svc/runs/run-abc/events')
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .buffer(true)
        .parse((response, callback) => {
          const chunks: Buffer[] = [];
          response.on('data', (c: Buffer) => chunks.push(c));
          response.on('end', () => callback(null, Buffer.concat(chunks)));
        })
        .expect(200);

      expect(res.headers['content-type']).toMatch(/text\/event-stream/);
      expect(res.headers['cache-control']).toMatch(/no-cache/);
      expect(res.headers['connection']).toMatch(/keep-alive/);
      const body = jsonBody<Buffer>(res).toString('utf8');
      expect(body).toContain('event: cell.status');
      expect(body).toContain('event: run.completed');
    });

    it.each([404, 429, 503])('answers with the %s of eval-svc when the stream is refused (svc-050-03)', async (status) => {
      evalSvcNock().get('/runs/run-abc/events').reply(status, { message: 'no' });
      const res = await request(httpServer(app)).get('/admin/eval-svc/runs/run-abc/events').set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(status);
      expect(res.headers['content-type']).toMatch(/application\/json/);
    });

    it('breaks off when the stream of eval-svc does (svc-050-03)', async () => {
      evalSvcNock()
        .get('/runs/run-abc/events')
        .reply(
          200,
          () =>
            Readable.from(
              (async function* () {
                yield 'event: cell.status\ndata: {}\n\n';
                await new Promise((r) => setTimeout(r, 50));
                throw new Error('gone');
              })(),
            ),
          { 'content-type': 'text/event-stream' },
        );
      await expect(request(httpServer(app)).get('/admin/eval-svc/runs/run-abc/events').set('Authorization', `Bearer ${platformAdmin.accessToken}`).buffer(true)).rejects.toThrow(/aborted|hang up|terminated/);
    });

    describe('a client that leaves during the setup (svc-933-06)', () => {
      const active = async () => Number((await app.get<{ get: (key: string) => Promise<string | null> }>(EVAL_SVC_REDIS_CLIENT, { strict: false }).get(EVAL_SVC_SSE_ACTIVE_KEY)) ?? 0);
      const connect = () => {
        const { port } = httpServer(app).address() as AddressInfo;
        // A plain socket: nock stands between `http` and the server.
        const req = openSocket(port, '127.0.0.1');
        req.write(`GET /admin/eval-svc/runs/run-abc/events HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${platformAdmin.accessToken}\r\n\r\n`);
        req.on('error', () => undefined);
        return req;
      };
      const until = async (what: () => boolean | Promise<boolean>) => {
        const end = Date.now() + 4_000;
        while (!(await what())) {
          if (Date.now() > end) throw new Error('not within 4 s');
          await new Promise((r) => setTimeout(r, 20));
        }
      };
      beforeAll(async () => {
        if (!httpServer(app).listening) await app.listen(0, '127.0.0.1');
      });

      it('while eval-svc has not answered: the slot is given back and the upstream request ends', async () => {
        const before = await active();
        let answer!: () => void;
        const answered = new Promise<void>((resolve) => (answer = resolve));
        evalSvcNock()
          .get('/runs/run-abc/events')
          // Not `delay`: with that, the head of the answer comes at once.
          .reply(async () => {
            await answered;
            return [200, 'x'];
          });
        const forward = jest.spyOn(app.get(EvalSvcProxyService, { strict: false }), 'forwardStream');
        const req = connect();
        await until(() => forward.mock.calls.length > 0);
        req.destroy();
        await until(async () => (await active()) === before);
        await expect(forward.mock.results[0].value).rejects.toThrow();
        forward.mockRestore();
        answer();
      });

      it('at the moment eval-svc answers: the stream is closed and the slot is given back', async () => {
        const before = await active();
        const closed = new Promise((resolve) => httpServer(app).once('request', (_q, res: http.ServerResponse) => res.once('close', resolve)));
        const upstream = new Readable({ read: () => undefined });
        const service = app.get(EvalSvcProxyService, { strict: false });
        const forward = jest.spyOn(service, 'forwardStream').mockImplementation(async () => {
          await closed;
          return { status: 200, data: upstream, headers: {} } as never;
        });
        const req = connect();
        await until(() => forward.mock.calls.length > 0);
        req.destroy();
        await until(async () => upstream.destroyed && (await active()) === before);
        forward.mockRestore();
      });
    });
  });

  // ─── Upstream error propagation ────────────────────────────────────────

  describe('upstream error propagation', () => {
    it('propagates 404 from eval-svc as 404', async () => {
      evalSvcNock().get('/test-cases/no-such-id').reply(404, { code: 'NOT_FOUND', message: 'Test case not found' });

      await request(httpServer(app)).get('/admin/eval-svc/test-cases/no-such-id').set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(404);
    });

    it('propagates 409 from eval-svc as 409', async () => {
      evalSvcNock().post('/test-cases').reply(409, { code: 'NAME_CONFLICT', message: 'Name already exists' });

      await request(httpServer(app)).post('/admin/eval-svc/test-cases').set('Authorization', `Bearer ${platformAdmin.accessToken}`).send({ name: 'duplicate' }).expect(409);
    });
  });
});
