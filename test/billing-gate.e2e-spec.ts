import type { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import nock from 'nock';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { FlowRun, PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { GlobalExceptionFilter } from '../src/exception.filter.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { billingAnswers } from './helpers/billingStandIn.js';
import { httpServer } from './helpers/http.js';
import { deleteSeededOrg, seedOrgAndFlow, type SeededFixture } from './helpers/seedFixtures.js';

/** The suite's billing stand-in gives everyone credits; the gate must still refuse without an answer. */
describe('credit gate when billing does not answer (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let fixture: SeededFixture;
  let user: BootstrappedUser;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();
    ds = moduleRef.get(DataSource);
    fixture = await seedOrgAndFlow(ds);
    user = await bootstrapTestUser(ds, fixture.org.organizationId, moduleRef.get(JwtService), [PermissionENUM.FLOW_EXECUTE, PermissionENUM.FLOW_READ], RoleENUM.ADMIN);
  });

  afterAll(async () => {
    await deleteSeededOrg(ds, fixture.org.organizationId);
    await deleteBootstrappedUser(ds, user);
    await app.close();
  });

  const startRun = () => request(httpServer(app)).post(`/organizations/${fixture.org.organizationId}/flows/${fixture.flow.flowId}/runs`).set('Authorization', `Bearer ${user.accessToken}`).send({});
  const runs = () => ds.getRepository(FlowRun).count({ where: { organizationId: fixture.org.organizationId } });

  it('refuses a run with 503 and creates none, then accepts it once billing answers', async () => {
    billingAnswers('no answer');
    expect((await startRun()).status).toBe(503);
    expect(await runs()).toBe(0);

    nock.cleanAll();
    expect((await startRun()).status).toBe(201);
    expect(await runs()).toBe(1);
  });
});
