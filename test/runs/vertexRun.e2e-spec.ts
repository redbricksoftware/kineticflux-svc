import { JwtService } from '@nestjs/jwt';
import { INestApplication } from '@nestjs/common';
import { prodValidationPipe } from '../helpers/validationPipe.js';
import { Test } from '@nestjs/testing';
import { FlowRun, FlowRunKindENUM, PermissionENUM, RunStatusENUM } from '@kineticflux/shared-dto';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { httpServer } from '../helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg } from '../helpers/seedFixtures.js';
import { bootstrapTestUser, deleteBootstrappedUser } from '../helpers/authBootstrap.js';

/** Without a worker. singleVertexRun.e2e-spec.ts runs a step on a real one. */
describe('POST /organizations/:orgId/flows/:flowId/vertices/:vertexId/run (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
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
  });

  afterAll(async () => {
    await app?.close();
  });

  it('leaves the step to the worker, and hands out the run to ask for when none has finished it in time', async () => {
    const { org, flow } = await seedOrgAndFlow(ds);
    const bootstrapped = await bootstrapTestUser(ds, org.organizationId, jwt, [PermissionENUM.FLOW_EXECUTE, PermissionENUM.FLOW_EDIT]);

    const limit = process.env.VERTEX_RUN_SYNC_TIMEOUT_MS;
    process.env.VERTEX_RUN_SYNC_TIMEOUT_MS = '1000';

    try {
      const res = await request(httpServer(app))
        .post(`/organizations/${org.organizationId}/flows/${flow.flowId}/vertices/v1/runs`)
        .set('Authorization', `Bearer ${bootstrapped.accessToken}`)
        .send({ inputs: { value: 'hi' } })
        .expect(504);

      const run = await ds.getRepository(FlowRun).findOneByOrFail({ organizationId: org.organizationId });
      expect(res.body).toMatchObject({ code: 'VERTEX_RUN_TIMEOUT', flowRunId: run.flowRunId });
      expect(run).toMatchObject({ kind: FlowRunKindENUM.SINGLE_VERTEX, targetVertexId: 'v1', status: RunStatusENUM.QUEUED });
    } finally {
      if (limit === undefined) delete process.env.VERTEX_RUN_SYNC_TIMEOUT_MS;
      else process.env.VERTEX_RUN_SYNC_TIMEOUT_MS = limit;
      await deleteBootstrappedUser(ds, bootstrapped);
      await deleteSeededOrg(ds, org.organizationId);
    }
  });

  it('rejects with 404 when the flow is in a different org', async () => {
    const { org: orgA } = await seedOrgAndFlow(ds);
    const { org: orgB, flow: flowB } = await seedOrgAndFlow(ds);
    const bootstrapped = await bootstrapTestUser(ds, orgA.organizationId, jwt, [PermissionENUM.FLOW_EXECUTE, PermissionENUM.FLOW_EDIT]);

    try {
      await request(httpServer(app))
        .post(`/organizations/${orgA.organizationId}/flows/${flowB.flowId}/vertices/v1/runs`)
        .set('Authorization', `Bearer ${bootstrapped.accessToken}`)
        .send({ inputs: { value: 'hi' } })
        .expect(404);
    } finally {
      await deleteBootstrappedUser(ds, bootstrapped);
      await deleteSeededOrg(ds, orgA.organizationId);
      await deleteSeededOrg(ds, orgB.organizationId);
    }
  });
});
