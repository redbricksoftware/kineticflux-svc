/**
 * GET /organizations/:orgId/runs/:flowRunId/step-trace against a stand-in for S3 on
 * 127.0.0.1. The browser may not fetch from the bucket itself. (web-928-06)
 */
import { createServer, get as httpGet, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DestinationKindENUM, FlowRun, PermissionENUM, RoleENUM, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { RunArtifact } from '@kineticflux/shared-dto/run-artifact/run-artifact.entity';
import request from 'supertest';
import { DataSource, In } from 'typeorm';
import { AppModule } from '../src/app.module.js';
import { StepTraceService } from '../src/artifacts/services/stepTrace.service.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer } from './helpers/http.js';
import { deleteSeededOrg, seedOrgAndFlow, type SeededFixture } from './helpers/seedFixtures.js';

const BUCKET = 'platform-traces';
const LINES = '{"vertexId":"a","ts":1}\n{"vertexId":"b","ts":2}';
const ENV = { KF_S3_BUCKET: BUCKET, KF_S3_REGION: 'us-east-1', KF_S3_ACCESS_KEY_ID: 'test', KF_S3_SECRET_ACCESS_KEY: 'test' };

async function until(what: () => boolean): Promise<void> {
  for (let i = 0; i < 300 && !what(); i++) await new Promise((r) => setTimeout(r, 50));
  expect(what()).toBe(true);
}

describe('Step trace of a finished run (e2e)', () => {
  const before = Object.fromEntries([...Object.keys(ENV), 'KF_S3_ENDPOINT'].map((k) => [k, process.env[k]]));
  let app: INestApplication;
  let ds: DataSource;
  let store: Server;
  let answer: (res: ServerResponse, req: IncomingMessage) => void;
  let asked: string[];
  let fixtures: SeededFixture[];
  let reader: BootstrappedUser;
  let stranger: BootstrappedUser;
  let noReader: BootstrappedUser;
  /** The first is the one that most tests read. */
  let runIds: string[];
  let flowRunId: string;

  const path = (org = 0, run = flowRunId) => `/organizations/${fixtures[org].org.organizationId}/runs/${run}/step-trace`;
  const read = (user = reader, where = path()) =>
    request(httpServer(app))
      .get(where)
      .set('Authorization', `Bearer ${user.accessToken}`)
      .buffer(true)
      .parse((res, done) => {
        let text = '';
        res.on('data', (chunk: Buffer) => (text += chunk.toString()));
        res.on('end', () => done(null, text));
        res.on('error', (err: Error) => done(err, text));
      });
  const trace = async (expiresAt: Date | null, metadataJson: Record<string, unknown> = { kind: 'step-trace', schemaVersion: 1 }, run = flowRunId) => {
    const repo = ds.getRepository(RunArtifact);
    const organizationId = fixtures[0].org.organizationId;
    await repo.save(
      repo.create({
        organizationId,
        flowRunId: run,
        vertexId: 'run',
        destinationKind: DestinationKindENUM.S3,
        destinationRef: { connectorInstanceId: '__platform_s3__', bucket: BUCKET, bucketKey: `step-traces/${organizationId}/${run}/steps.jsonl`, region: 'us-east-1' },
        filename: 'steps.jsonl',
        mimeType: 'application/x-ndjson',
        sizeBytes: String(LINES.length),
        checksum: 'a'.repeat(64),
        metadataJson,
        expiresAt,
      }),
    );
  };
  const inAnHour = () => new Date(Date.now() + 3_600_000);
  const refuse = (status: number, code: string) => (res: ServerResponse) => res.writeHead(status, { 'content-type': 'application/xml' }).end(`<Error><Code>${code}</Code><Message>secret detail</Message></Error>`);

  beforeAll(async () => {
    store = createServer((req, res) => {
      asked.push(`${req.method} ${req.url?.split('?')[0]}`);
      answer(res, req);
    });
    await new Promise<void>((resolve) => store.listen(0, '127.0.0.1', resolve));
    Object.assign(process.env, ENV, { KF_S3_ENDPOINT: `http://127.0.0.1:${(store.address() as AddressInfo).port}` });

    app = (await Test.createTestingModule({ imports: [AppModule] }).compile()).createNestApplication();
    await app.listen(0, '127.0.0.1');
    ds = app.get(DataSource);
    const jwt = app.get(JwtService);
    fixtures = [await seedOrgAndFlow(ds), await seedOrgAndFlow(ds)];
    const [own, other] = fixtures.map((f) => f.org.organizationId);
    reader = await bootstrapTestUser(ds, own, jwt, [PermissionENUM.FLOW_READ], RoleENUM.ADMIN);
    noReader = await bootstrapTestUser(ds, own, jwt, [], RoleENUM.MEMBER);
    stranger = await bootstrapTestUser(ds, other, jwt, [PermissionENUM.FLOW_READ], RoleENUM.ADMIN);
    const runs = ds.getRepository(FlowRun);
    const saved = await runs.save(
      Array.from({ length: 6 }, () =>
        runs.create({
          organizationId: own,
          flowId: fixtures[0].flow.flowId,
          status: RunStatusENUM.SUCCEEDED,
          triggeredBy: RunTriggerENUM.API,
          priorityTier: RunPriorityTierENUM.DEFAULT,
          attempt: 1,
          maxRetries: 3,
          autoRetry: false,
          inputs: {},
          flowSnapshot: fixtures[0].flow as unknown as FlowRun['flowSnapshot'],
        }),
      ),
    );
    runIds = saved.map((run) => run.flowRunId);
    [flowRunId] = runIds;
  });

  beforeEach(async () => {
    asked = [];
    answer = (res) => res.writeHead(200, { 'content-length': LINES.length, 'content-type': 'application/octet-stream' }).end(LINES);
    await ds.getRepository(RunArtifact).delete({ flowRunId: In(runIds) });
  });

  afterAll(async () => {
    await ds.getRepository(RunArtifact).delete({ flowRunId: In(runIds) });
    await ds.getRepository(FlowRun).delete({ flowRunId: In(runIds) });
    for (const user of [reader, noReader, stranger]) await deleteBootstrappedUser(ds, user).catch(() => undefined);
    for (const f of fixtures) await deleteSeededOrg(ds, f.org.organizationId).catch(() => undefined);
    await app?.close();
    store.closeAllConnections();
    store.close();
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('gives its lines, for no cache and no other type', async () => {
    await trace(inAnHour());
    const res = await read().expect(200);
    expect(res.body).toBe(LINES);
    expect(res.headers).toMatchObject({ 'content-type': 'application/x-ndjson; charset=utf-8', 'x-content-type-options': 'nosniff', 'cache-control': 'private, no-store' });
    expect(asked).toEqual([`GET /${BUCKET}/step-traces/${fixtures[0].org.organizationId}/${flowRunId}/steps.jsonl`]);
  });

  it('is only for those who may read the runs of the organization', async () => {
    await trace(inAnHour());
    await request(httpServer(app)).get(path()).expect(401);
    await read(noReader).expect(403);
    await read(stranger).expect(403);
    await read(stranger, path(1)).expect(404);
    await read(reader, path(0, 'not-an-id')).expect(400);
    expect(asked).toEqual([]);
  });

  it('is not found without a trace, with an expired one, and when the file is gone', async () => {
    await read().expect(404);
    await trace(inAnHour(), { kind: 'something else' });
    await read().expect(404);
    await trace(new Date(Date.now() - 1000));
    await read().expect(404);
    expect(asked).toEqual([]);

    await ds.getRepository(RunArtifact).delete({ flowRunId: In(runIds) });
    await trace(null);
    answer = refuse(404, 'NoSuchKey');
    await read().expect(404);
  });

  it('is a 502 when the store refuses, or breaks off before the first byte, without its words', async () => {
    await trace(inAnHour());
    answer = refuse(403, 'AccessDenied');
    expect(JSON.stringify((await read().expect(502)).body)).not.toContain('secret detail');
    answer = (res) => {
      res.writeHead(200, { 'content-length': 100 });
      res.flushHeaders();
      setTimeout(() => res.destroy(), 50);
    };
    await read().expect(502);
  });

  it('breaks off when the store breaks off in the middle: half a trace is not a whole one', async () => {
    await trace(inAnHour());
    answer = (res) => {
      res.writeHead(200, { 'content-length': 1000 });
      res.write('{"vertexId":"a"}\n');
      setTimeout(() => res.destroy(), 100);
    };
    await expect(read()).rejects.toThrow(/aborted|hang up/);
  });

  it('hides the credentials in a file that was stored with them, and nothing else hands the file out (svc-1011-01)', async () => {
    await trace(inAnHour());
    const line = (password: string, text: string) => JSON.stringify({ vertexId: 'a', ts: 1, block: { type: 'tool_use', toolInput: { url: 'https://x', password }, text } });
    answer = (res) => res.writeHead(200).end(`${line('by-name', `sk-ant-api03-${'A'.repeat(92)}`)}\n${line('', 'x')}`);
    expect((await read().expect(200)).body).toBe(`${line('[REDACTED]', '[REDACTED]')}\n${line('', 'x')}`);

    const list = await request(httpServer(app)).get(path().replace('step-trace', 'artifacts')).set('Authorization', `Bearer ${reader.accessToken}`).expect(200);
    expect(list.body).toEqual([expect.objectContaining({ filename: 'steps.jsonl', signedUrl: null })]);
  });

  it('puts a line in the place of one that it cannot read, also the first, and goes on', async () => {
    await trace(inAnHour());
    answer = (res) => res.writeHead(200).end(`{"block":{"password":"x"\n${LINES}`);
    expect((await read().expect(200)).body).toBe(`{"vertexId":"","ts":"","block":{"type":"error","reason":"unknown","message":"This part of the trace could not be read."}}\n${LINES}`);
  });

  it('is found by ids in capitals, and an empty file is an empty answer', async () => {
    await trace(inAnHour());
    answer = (res) => res.writeHead(200, { 'content-length': 0 }).end();
    expect((await read(reader, path(0, flowRunId.toUpperCase())).expect(200)).body).toBe('');
    expect(asked).toEqual([`GET /${BUCKET}/step-traces/${fixtures[0].org.organizationId}/${flowRunId}/steps.jsonl`]);
  });

  describe('with short limits', () => {
    const limits = { firstByteMs: 300, idleMs: 300 };
    let service: StepTraceService;
    let usual: object;
    beforeEach(() => {
      service = app.get(StepTraceService);
      const { firstByteMs, idleMs } = service as unknown as typeof limits;
      usual = { firstByteMs, idleMs };
      Object.assign(service, limits);
    });
    afterEach(() => Object.assign(service, usual));

    it.each([
      ['answer', false],
      ['send a byte', true],
    ])('is a 502 when the store does not %s in time', async (_what, answers) => {
      await trace(inAnHour());
      answer = (res) => (answers ? res.writeHead(200).flushHeaders() : undefined);
      await read().expect(502);
    });

    it('breaks off for a reader that takes nothing, who then has room again; the sixth at once is a 429', async () => {
      for (const run of runIds) await trace(inAnHour(), undefined, run);
      // Time for the sixth to come while all five are still there, on a busy machine too.
      Object.assign(service, { firstByteMs: 10_000, idleMs: 5_000 });
      const piece = `${JSON.stringify({ vertexId: 'a', block: { type: 'text', text: 'x'.repeat(100_000) } })}\n`;
      let open = 0;
      answer = (res) => {
        open++;
        res.on('close', () => open--);
        res.writeHead(200);
        const more = (): void => {
          while (!res.destroyed && res.write(piece));
          res.once('drain', () => setTimeout(more, 1));
        };
        more();
      };
      const { port } = httpServer(app).address() as AddressInfo;
      const sockets = Array.from({ length: 5 }, (_, n) => {
        const socket = connect(port, '127.0.0.1');
        socket.on('error', () => undefined);
        socket.write(`GET ${path(0, runIds[n])} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${reader.accessToken}\r\n\r\n`);
        // Nobody reads it, so the kernel takes some and then no more.
        return socket.pause();
      });
      await until(() => open === 5);
      const busy = await request(httpServer(app)).get(path(0, runIds[5])).set('Authorization', `Bearer ${reader.accessToken}`).expect(429);
      // The exception filter makes the header of it.
      expect(busy.body).toMatchObject({ code: 'STEP_TRACE_BUSY', retryAfterSeconds: 30 });

      await until(() => open === 0);
      answer = (res) => res.writeHead(200).end(LINES);
      await read().expect(200);
      sockets.forEach((socket) => socket.destroy());
    });
  });

  it('is passed on while the store still sends, and no longer read when the reader has left', async () => {
    await trace(inAnHour());
    let closed = false;
    answer = (res) => {
      res.on('close', () => (closed = true));
      res.writeHead(200, { 'content-length': 1000 }).write('{"vertexId":"a"}\n');
    };
    const { port } = httpServer(app).address() as AddressInfo;
    const client = httpGet({ host: '127.0.0.1', port, path: path(), headers: { authorization: `Bearer ${reader.accessToken}` } });
    client.on('error', () => undefined);
    const res = await new Promise<IncomingMessage>((resolve) => client.on('response', resolve));
    res.on('error', () => undefined);
    const first = await new Promise<Buffer>((resolve) => res.once('data', resolve));
    expect(first.toString()).toBe('{"vertexId":"a"}\n');
    expect(closed).toBe(false);
    client.destroy();
    await until(() => closed);
  });

  it.each([
    ['answered', false],
    ['sent the first byte', true],
  ])('does not go on with a store that has not %s when the reader leaves', async (_what, answers) => {
    await trace(inAnHour());
    let closed = false;
    answer = (res) => {
      res.on('close', () => (closed = true));
      if (answers) res.writeHead(200).flushHeaders();
    };
    const { port } = httpServer(app).address() as AddressInfo;
    const client = httpGet({ host: '127.0.0.1', port, path: path(), headers: { authorization: `Bearer ${reader.accessToken}` } });
    client.on('error', () => undefined);
    await until(() => asked.length === 1);
    await new Promise((r) => setTimeout(r, 200));
    client.destroy();
    await until(() => closed);
    expect(asked).toHaveLength(1);
  });
});
