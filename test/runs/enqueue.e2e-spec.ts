import { JwtService } from '@nestjs/jwt';
import { INestApplication } from '@nestjs/common';
import { prodValidationPipe } from '../helpers/validationPipe.js';
import { Test } from '@nestjs/testing';
import { FlowRun, RunStatusENUM } from '@kineticflux/shared-dto';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
import { AppModule } from '../../src/app.module.js';
import { httpServer, jsonBody } from '../helpers/http.js';
import { spawnWorker, type SpawnedWorker } from '../helpers/spawnWorker.js';
import { seedOrgAndFlow, deleteSeededOrg } from '../helpers/seedFixtures.js';
import { bootstrapTestUser, deleteBootstrappedUser } from '../helpers/authBootstrap.js';

/** POST /runs created-run response. */
interface RunCreated {
  flowRunId: string;
}

describe('POST /organizations/:orgId/flows/:flowId/run (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let worker: SpawnedWorker;
  let jwt: JwtService;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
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

  it('enqueues a run and the worker drives it to SUCCEEDED', async () => {
    // The step gets its value from its settings: a request may only give inputs to triggers.
    const { org, flow } = await seedOrgAndFlow(ds, {
      flowGraph: { nodes: [{ id: 'v1', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'echo', value: 'hello' } }], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
    });
    const bootstrapped = await bootstrapTestUser(ds, org.organizationId, jwt);

    try {
      const res = await request(httpServer(app)).post(`/organizations/${org.organizationId}/flows/${flow.flowId}/runs`).set('Authorization', `Bearer ${bootstrapped.accessToken}`).send({}).expect(201);

      const flowRunId = jsonBody<RunCreated>(res).flowRunId;
      expect(flowRunId).toMatch(/^[0-9a-f-]{36}$/);

      const repo = ds.getRepository(FlowRun);
      const start = Date.now();
      let final = await repo.findOneOrFail({ where: { flowRunId } });
      while (final.status !== RunStatusENUM.SUCCEEDED && final.status !== RunStatusENUM.FAILED) {
        if (Date.now() - start > 60_000) throw new Error(`stuck at ${final.status}`);
        await new Promise((r) => setTimeout(r, 250));
        final = await repo.findOneOrFail({ where: { flowRunId } });
      }
      expect(final.status).toBe(RunStatusENUM.SUCCEEDED);
      expect(final.workerId).toMatch(/:\d+$/);
      // `result` is `select: false` on FlowRun (large jsonb, excluded from the
      // default selection), so the polling `findOneOrFail` above never loads it
      // (`final.result` is undefined even though the worker wrote it). Re-fetch
      // with `result` explicitly added to assert the terminal envelope. (R3-XPKG1)
      const withResult = await repo.createQueryBuilder('fr').where('fr.flowRunId = :flowRunId', { flowRunId }).addSelect('fr.result').getOneOrFail();
      expect(withResult.result).toEqual({ outputs: { v1: { value: 'hello' } } });
    } finally {
      // Delete org (and its FlowRuns) before user to satisfy actorUserId FK.
      await deleteSeededOrg(ds, org.organizationId);
      await deleteBootstrappedUser(ds, bootstrapped);
    }
  });

  it('rejects POST /run without FLOW_EXECUTE permission with 403', async () => {
    const { org, flow } = await seedOrgAndFlow(ds);
    const bootstrapped = await bootstrapTestUser(ds, org.organizationId, jwt, []); // no perms

    try {
      await request(httpServer(app)).post(`/organizations/${org.organizationId}/flows/${flow.flowId}/runs`).set('Authorization', `Bearer ${bootstrapped.accessToken}`).send({ inputs: {} }).expect(403);
    } finally {
      // Delete org (and its FlowRuns) before user to satisfy actorUserId FK.
      await deleteSeededOrg(ds, org.organizationId);
      await deleteBootstrappedUser(ds, bootstrapped);
    }
  });
});
