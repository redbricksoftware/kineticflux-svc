import { JwtService } from '@nestjs/jwt';
import { INestApplication } from '@nestjs/common';
import { prodValidationPipe } from '../helpers/validationPipe.js';
import { Test } from '@nestjs/testing';
import { FlowRun, PermissionENUM } from '@kineticflux/shared-dto';
import { defaultRegistry } from '@kineticflux/runner';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { z } from 'zod';
import { AppModule } from '../../src/app.module.js';
import { httpServer } from '../helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg } from '../helpers/seedFixtures.js';
import { bootstrapTestUser, deleteBootstrappedUser } from '../helpers/authBootstrap.js';

class EchoComponent {
  static displayName = 'Echo';
  static description = 'echo';
  static category = 'utility';
  static icon = 'a';
  static inputs = [{ name: 'value', type: 'string' as const }];
  static outputs = [{ name: 'value', type: 'string' as const }];
  static inputSchema = z.object({ value: z.string() });
  static outputSchema = z.object({ value: z.string() });
  build(ctx: { inputs: { value: string } }): Promise<{ value: string }> {
    return Promise.resolve({ value: ctx.inputs.value });
  }
}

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

    if (!defaultRegistry.has('echo')) {
      defaultRegistry.register('echo', EchoComponent as never);
    }
  });

  afterAll(async () => {
    await app?.close();
  });

  it('runs a single vertex inline and returns the output (no FlowRun row)', async () => {
    const { org, flow } = await seedOrgAndFlow(ds);
    const bootstrapped = await bootstrapTestUser(ds, org.organizationId, jwt, [PermissionENUM.FLOW_EXECUTE, PermissionENUM.FLOW_EDIT]);

    try {
      const before = await ds.getRepository(FlowRun).count({ where: { organizationId: org.organizationId } });

      const res = await request(httpServer(app))
        .post(`/organizations/${org.organizationId}/flows/${flow.flowId}/vertices/v1/runs`)
        .set('Authorization', `Bearer ${bootstrapped.accessToken}`)
        .send({ inputs: { value: 'hi' } })
        .expect(201);

      expect(res.body).toEqual({ vertexId: 'v1', output: { value: 'hi' } });

      const after = await ds.getRepository(FlowRun).count({ where: { organizationId: org.organizationId } });
      expect(after).toBe(before); // no FlowRun row created
    } finally {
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
