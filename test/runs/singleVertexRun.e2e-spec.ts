import { JwtService } from '@nestjs/jwt';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { FlowRun, FlowRunKindENUM, RunStatusENUM, PermissionENUM } from '@kineticflux/shared-dto';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
import { AppModule } from '../../src/app.module.js';
import { prodValidationPipe } from '../helpers/validationPipe.js';
import { httpServer, jsonBody } from '../helpers/http.js';
import { spawnWorker, type SpawnedWorker } from '../helpers/spawnWorker.js';
import { seedOrgAndFlow, deleteSeededOrg } from '../helpers/seedFixtures.js';
import { bootstrapTestUser, deleteBootstrappedUser } from '../helpers/authBootstrap.js';

/** Response body of POST /flows/:flowId/vertices/:vertexId/runs. */
interface VertexRunBody {
  vertexId: string;
  flowRunId: string;
  status: RunStatusENUM;
  output: unknown;
  error: { type: string | null; message: string | null } | null;
}

/**
 * Acceptance for decision D1 (delegate-to-worker) on the editor's single-vertex
 * test-run endpoint.
 *
 * This is the test that actually proves the fix: svc no longer executes the
 * component in-process against an empty `defaultRegistry` (which 500'd for every
 * componentId), it enqueues a SINGLE_VERTEX FlowRun that a REAL runner worker
 * picks up and executes, and the output comes back inline on the synchronous
 * response. Lives in the serial tier because it spawns a worker process, same as
 * the enqueue + credentialFlow suites.
 *
 * `seedOrgAndFlow` seeds a one-node flow whose vertex `v1` is componentId
 * `echo`, and the worker is booted with the `echoComponent.mjs` bootstrap that
 * registers it — the same fixture pairing `enqueue.e2e-spec.ts` uses.
 */
describe('POST /organizations/:orgId/flows/:flowId/vertices/:vertexId/runs (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let worker: SpawnedWorker;
  let jwt: JwtService;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(prodValidationPipe());
    await app.init();
    jwt = app.get(JwtService);
    ds = app.get(DataSource);

    worker = await spawnWorker({
      queue: 'runs-default',
      concurrency: 1,
      componentBootstrap: resolve(__dirname, '../helpers/echoComponent.mjs'),
    });
  });

  afterAll(async () => {
    await worker?.stop();
    await app?.close();
  });

  it('executes the vertex on the worker and returns its output synchronously', async () => {
    const { org, flow } = await seedOrgAndFlow(ds);
    const bootstrapped = await bootstrapTestUser(ds, org.organizationId, jwt, [PermissionENUM.FLOW_EXECUTE, PermissionENUM.FLOW_EDIT]);

    try {
      const res = await request(httpServer(app))
        .post(`/organizations/${org.organizationId}/flows/${flow.flowId}/vertices/v1/runs`)
        .set('Authorization', `Bearer ${bootstrapped.accessToken}`)
        .send({ inputs: { value: 'hello' } })
        .expect(201);

      const body = jsonBody<VertexRunBody>(res);
      expect(body.status).toBe(RunStatusENUM.SUCCEEDED);
      expect(body.vertexId).toBe('v1');
      // The echo component returns its input — proof a component really ran,
      // seeded from the inputs on THIS request rather than from any upstream.
      expect(body.output).toEqual({ value: 'hello' });
      expect(body.error).toBeNull();
      expect(body.flowRunId).toMatch(/^[0-9a-f-]{36}$/);

      // The persisted run row records what actually happened.
      const row = await ds.getRepository(FlowRun).createQueryBuilder('fr').where('fr.flowRunId = :id', { id: body.flowRunId }).addSelect(['fr.flowSnapshot', 'fr.result']).getOneOrFail();
      expect(row.kind).toBe(FlowRunKindENUM.SINGLE_VERTEX);
      expect(row.targetVertexId).toBe('v1');
      expect(row.status).toBe(RunStatusENUM.SUCCEEDED);
      // A test execution takes exactly one attempt — no silent retries while a
      // human blocks on the response.
      expect(row.autoRetry).toBe(false);
      expect(row.maxRetries).toBe(0);
      // The snapshot IS the unit of execution: one node, no edges.
      expect(row.flowSnapshot.nodes.map((n) => n.id)).toEqual(['v1']);
      expect(row.flowSnapshot.edges).toEqual([]);
    } finally {
      await deleteSeededOrg(ds, org.organizationId);
      await deleteBootstrappedUser(ds, bootstrapped);
    }
  });

  it('returns 400 for a vertex that is not in the flow graph', async () => {
    const { org, flow } = await seedOrgAndFlow(ds);
    const bootstrapped = await bootstrapTestUser(ds, org.organizationId, jwt, [PermissionENUM.FLOW_EXECUTE, PermissionENUM.FLOW_EDIT]);

    try {
      const res = await request(httpServer(app)).post(`/organizations/${org.organizationId}/flows/${flow.flowId}/vertices/does-not-exist/runs`).set('Authorization', `Bearer ${bootstrapped.accessToken}`).send({ inputs: {} }).expect(400);

      expect(jsonBody<{ code: string }>(res).code).toBe('INVALID_VERTEX_TARGET');
    } finally {
      await deleteSeededOrg(ds, org.organizationId);
      await deleteBootstrappedUser(ds, bootstrapped);
    }
  });

  it('rejects the call without FLOW_EXECUTE with 403', async () => {
    const { org, flow } = await seedOrgAndFlow(ds);
    const bootstrapped = await bootstrapTestUser(ds, org.organizationId, jwt, []); // no perms

    try {
      await request(httpServer(app)).post(`/organizations/${org.organizationId}/flows/${flow.flowId}/vertices/v1/runs`).set('Authorization', `Bearer ${bootstrapped.accessToken}`).send({ inputs: {} }).expect(403);
    } finally {
      await deleteSeededOrg(ds, org.organizationId);
      await deleteBootstrappedUser(ds, bootstrapped);
    }
  });
});
