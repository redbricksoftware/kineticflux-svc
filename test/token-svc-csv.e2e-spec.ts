import type { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { createServer, get, type ClientRequest, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DataSource } from 'typeorm';
import { PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import { bootstrapPlatformUser, bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer } from './helpers/http.js';
import { deleteSeededOrg, seedOrgAndFlow } from './helpers/seedFixtures.js';

interface Outcome {
  status?: number;
  type?: string;
  body: string;
  complete: boolean;
}

/**
 * Downloads whose upstream connection drops, with a real server as token-svc: a mocked
 * stream fails in ways a socket does not (svc-917-01). An error that svc does not
 * catch would end the process, and fails the test that runs at that moment.
 */
describe('CSV downloads from a token-svc that drops the connection (e2e)', () => {
  const before = process.env.TOKEN_SVC_BASE_URL;
  let answerCsv: (res: ServerResponse) => void;
  /** Downloads that svc still holds open at token-svc. */
  let open = 0;
  const tokenSvc = createServer((req, res) => {
    if (!req.url?.includes('.csv')) return void res.setHeader('Content-Type', 'application/json').end(JSON.stringify({ id: 'known' }));
    open += 1;
    res.on('close', () => (open -= 1));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    answerCsv(res);
  });

  let app: INestApplication;
  let ds: DataSource;
  let orgId: string;
  let admin: BootstrappedUser;
  let member: BootstrappedUser;
  let port: number;

  beforeAll(async () => {
    await new Promise<void>((resolve) => tokenSvc.listen(0, '127.0.0.1', resolve));
    process.env.TOKEN_SVC_BASE_URL = `http://127.0.0.1:${(tokenSvc.address() as AddressInfo).port}`;
    const { AppModule } = await import('../src/app.module.js'); // reads TOKEN_SVC_BASE_URL when it is imported
    const { GlobalExceptionFilter } = await import('../src/exception.filter.js');
    app = (await Test.createTestingModule({ imports: [AppModule] }).compile()).createNestApplication();
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.listen(0, '127.0.0.1');
    port = (httpServer(app).address() as AddressInfo).port;
    ds = app.get(DataSource);
    const jwt = app.get(JwtService, { strict: false });
    orgId = (await seedOrgAndFlow(ds)).org.organizationId;
    admin = await bootstrapPlatformUser(ds, jwt, [PermissionENUM.PLATFORM_ADMIN]);
    member = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.FLOW_READ], RoleENUM.MEMBER);
  });
  afterAll(async () => {
    process.env.TOKEN_SVC_BASE_URL = before;
    await deleteBootstrappedUser(ds, admin);
    await deleteBootstrappedUser(ds, member);
    await deleteSeededOrg(ds, orgId);
    await app.close();
    tokenSvc.closeAllConnections();
    tokenSvc.close();
  });
  afterEach(async () => {
    // The connections of svc to token-svc end with the download, whoever ended it.
    for (let i = 0; open > 0 && i < 100; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(open).toBe(0);
  });

  const routes: [string, () => [string, BootstrappedUser]][] = [
    ['the export of an admin', () => [`/admin/token-svc/orgs/${orgId}/exports/${randomUUID()}.csv`, admin]],
    ['the usage of an organization', () => [`/organizations/${orgId}/token-svc/usage.csv?from=2026-06-01&to=2026-07-01`, member]],
  ];

  describe.each(routes)('%s', (_name, route) => {
    const download = (onRequest: (req: ClientRequest) => void = () => undefined, onData: (req: ClientRequest) => void = () => undefined): Promise<Outcome> =>
      new Promise((resolve) => {
        const [path, user] = route();
        let body = '';
        const req = get({ host: '127.0.0.1', port, path, agent: false, headers: { Authorization: `Bearer ${user.accessToken}` } }, (res) => {
          const settle = (): void => resolve({ status: res.statusCode, type: res.headers['content-type'], body, complete: res.complete });
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => {
            body += chunk;
            onData(req);
          });
          res.on('error', settle).on('close', settle);
        });
        req.on('error', () => resolve({ body, complete: false }));
        onRequest(req);
      });
    /** Several at once, so that the moments differ. */
    const downloads = (...hooks: Parameters<typeof download>): Promise<Outcome[]> => Promise.all(Array.from({ length: 20 }, () => download(...hooks)));

    it('breaks off when the connection drops after the first bytes: no error text in the file', async () => {
      const upstreams: ServerResponse[] = [];
      answerCsv = (res) => {
        upstreams.push(res);
        res.write('id,cost\n');
      };
      const outcomes = await downloads(undefined, () => upstreams.shift()?.destroy());
      expect(outcomes).toEqual(outcomes.map(() => ({ status: 200, type: 'text/csv; charset=utf-8', body: 'id,cost\n', complete: false })));
    });

    it('breaks off or answers 502 when the connection drops at once', async () => {
      answerCsv = (res) => void res.write('id,cost\n', () => res.destroy());
      for (const { status, complete, body } of await downloads()) expect(status === 502 ? body : { status, complete }).toEqual(status === 502 ? 'upstream error' : { status: 200, complete: false });
    });

    it('answers 502 when the connection drops before the first byte', async () => {
      answerCsv = (res) => {
        res.flushHeaders();
        setTimeout(() => res.destroy(), 50);
      };
      const outcomes = await downloads();
      expect(outcomes).toEqual(outcomes.map(() => ({ status: 502, type: 'text/plain; charset=utf-8', body: 'upstream error', complete: true })));
    });

    it('survives that both sides go away at the same moment', async () => {
      const upstreams: ServerResponse[] = [];
      answerCsv = (res) => {
        upstreams.push(res);
        res.write('id,cost\n');
      };
      const outcomes = await downloads(undefined, (req) => {
        upstreams.shift()?.destroy();
        req.destroy();
      });
      expect(outcomes.every(({ complete }) => !complete)).toBe(true);
    });

    it('lets go of token-svc when the client went away before the answer', async () => {
      const clients: ClientRequest[] = [];
      const waiting: ServerResponse[] = [];
      answerCsv = (res) => {
        if (waiting.push(res) < 20) return;
        for (const req of clients) req.destroy();
        // Later than svc hears that the clients are gone.
        setTimeout(() => waiting.forEach((r) => r.write('id,cost\n')), 200);
      };
      await downloads((req) => void clients.push(req));
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
  });
});
