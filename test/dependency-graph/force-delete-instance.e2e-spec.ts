import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { ConnectorInstance, ConnectorInstanceUsage, Flow, FlowDependencyEdge, FlowVersion, PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { AppModule } from '../../src/app.module.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from '../helpers/authBootstrap.js';
import { httpServer, jsonBody } from '../helpers/http.js';
import { deleteSeededOrg } from '../helpers/seedFixtures.js';
import { prodValidationPipe } from '../helpers/validationPipe.js';
import { deleteConnectorInstance, seedFlowWithConnectorInstanceVertex, type DependencyGraphFixture } from './dependency-graph.test-helpers.js';

const PERMISSIONS = [PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_DELETE, PermissionENUM.FLOW_PUBLISH, PermissionENUM.CONNECTOR_MANAGE, PermissionENUM.ORG_DEPENDENCY_GRAPH_ADMIN];

/** svc-034-01: deleting a connector instance over HTTP, by what the flow that uses it looks like. */
describe('delete a connector instance that a flow uses (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let fixture: DependencyGraphFixture;
  let admin: BootstrappedUser;
  let orgId: string;
  let flowId: string;
  let connectorInstanceId: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(prodValidationPipe());
    await app.init();
    ds = moduleRef.get(DataSource);
    jwt = moduleRef.get(JwtService);
  });

  afterAll(() => app.close());

  // One flow with a draft that uses the instance; its published version does not.
  beforeEach(async () => {
    fixture = await seedFlowWithConnectorInstanceVertex(ds);
    orgId = fixture.seeded.org.organizationId;
    flowId = fixture.seeded.flow.flowId;
    connectorInstanceId = fixture.connectorInstance.connectorInstanceId;
    admin = await bootstrapTestUser(ds, orgId, jwt, PERMISSIONS, RoleENUM.ADMIN);
  });

  afterEach(async () => {
    await deleteConnectorInstance(ds, fixture.connectorInstance);
    await deleteSeededOrg(ds, orgId);
    await deleteBootstrappedUser(ds, admin);
  });

  const exists = () => ds.getRepository(ConnectorInstance).existsBy({ connectorInstanceId, organizationId: orgId });
  const remove = (force = false) =>
    request(httpServer(app))
      .delete(`/organizations/${orgId}/connectors/${connectorInstanceId}`)
      .query(force ? { force: 'true' } : {})
      .set('Authorization', `Bearer ${admin.accessToken}`);
  const publish = () => request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/publish`).set('Authorization', `Bearer ${admin.accessToken}`);
  const edges = () => ds.getRepository(FlowDependencyEdge).countBy({ organizationId: orgId, targetId: connectorInstanceId });
  async function until(condition: () => Promise<boolean>): Promise<void> {
    for (let i = 0; i < 60 && !(await condition()); i++) await new Promise((r) => setTimeout(r, 50));
    expect(await condition()).toBe(true);
  }

  it('used by a draft only: needs force', async () => {
    expect(jsonBody<{ code: string }>(await remove().expect(409)).code).toBe('CONNECTOR_INSTANCE_IN_USE');
    await remove(true).expect(204);
    expect(await exists()).toBe(false);
  });

  it('a draft whose connection was taken away can still be saved (svc-049-01)', async () => {
    await remove(true).expect(204);
    const draft = await ds.getRepository(Flow).findOneByOrFail({ flowId, organizationId: orgId });
    const { data } = await ds.getRepository(FlowVersion).findOneByOrFail({ flowVersionId: draft.draftVersionId!, organizationId: orgId });
    await request(httpServer(app)).patch(`/organizations/${orgId}/flows/${flowId}`).set('Authorization', `Bearer ${admin.accessToken}`).send({ data }).expect(200);
  });

  it('used by the published version: refused, also with force', async () => {
    await publish().expect(200);
    await until(async () => (await edges()) > 0);
    expect(jsonBody<{ code: string }>(await remove(true).expect(409)).code).toBe('CONNECTOR_INSTANCE_IN_USE');
    expect(await exists()).toBe(true);
  });

  it('used by the published version of a deleted flow: can be deleted', async () => {
    await publish().expect(200);
    await until(async () => (await edges()) > 0);
    await request(httpServer(app)).delete(`/organizations/${orgId}/flows/${flowId}`).set('Authorization', `Bearer ${admin.accessToken}`).expect(204);
    await until(async () => (await edges()) === 0);
    await remove().expect(204);
    expect(await exists()).toBe(false);
  });

  it('a publish that starts during a forced delete waits for it, and is refused', async () => {
    let publishing: Promise<request.Response> | undefined;
    let done = false;
    await ds.transaction(async (em) => {
      await em.findOneOrFail(ConnectorInstance, { where: { connectorInstanceId, organizationId: orgId }, lock: { mode: 'pessimistic_write' } });
      publishing = publish().then((res) => {
        done = true;
        return res;
      });
      await new Promise((r) => setTimeout(r, 500));
      expect(done).toBe(false);
      await em.delete(ConnectorInstanceUsage, { connectorInstanceId, organizationId: orgId });
      await em.delete(ConnectorInstance, { connectorInstanceId, organizationId: orgId });
    });
    const res = await publishing!;
    expect(res.status).toBe(422);
    expect(jsonBody<{ errors: unknown[] }>(res).errors).toEqual([{ code: 'MISSING_REQUIRED_INPUT', nodeId: fixture.vertexId, inputName: 'connectorInstanceId' }]);
  });

  describe('the connection of a version is gone', () => {
    const missing = () => [{ code: 'MISSING_REQUIRED_INPUT', nodeId: fixture.vertexId, inputName: 'connectorInstanceId' }];
    const draft = () => ds.getRepository(Flow).findOneByOrFail({ flowId, organizationId: orgId });

    it('svc-915-03: a revert to it is refused and says which step has no connection', async () => {
      const { draftVersionId, publishedVersionId } = await draft();
      await remove(true).expect(204);
      const res = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/revert/${draftVersionId}`).set('Authorization', `Bearer ${admin.accessToken}`);
      expect(res.status).toBe(422);
      expect(jsonBody<{ message: string; errors: unknown[] }>(res)).toMatchObject({ message: expect.stringContaining(`"${fixture.vertexId}"`) as string, errors: missing() });
      expect((await draft()).publishedVersionId).toBe(publishedVersionId);
    });

    it('svc-915-07: a draft can be saved while it is deleted, without a usage left behind', async () => {
      const { data } = await ds.getRepository(FlowVersion).findOneByOrFail({ flowVersionId: (await draft()).draftVersionId!, organizationId: orgId });
      let saving: Promise<request.Response> | undefined;
      await ds.transaction(async (em) => {
        await em.findOneOrFail(ConnectorInstance, { where: { connectorInstanceId, organizationId: orgId }, lock: { mode: 'pessimistic_write' } });
        saving = request(httpServer(app))
          .patch(`/organizations/${orgId}/flows/${flowId}`)
          .set('Authorization', `Bearer ${admin.accessToken}`)
          .send({ data })
          .then((res) => res);
        await new Promise((r) => setTimeout(r, 500));
        await em.delete(ConnectorInstanceUsage, { connectorInstanceId, organizationId: orgId });
        await em.delete(ConnectorInstance, { connectorInstanceId, organizationId: orgId });
      });
      const res = await saving!;
      expect(res.status).toBe(200);
      expect(await ds.getRepository(ConnectorInstanceUsage).countBy({ organizationId: orgId, connectorInstanceId })).toBe(0);
    });
  });

  it('a publish and a forced delete at the same time never leave a published flow without its connection', async () => {
    const [published, removed] = await Promise.all([publish(), remove(true)]);
    const flow = await ds.getRepository(Flow).findOneByOrFail({ flowId, organizationId: orgId });
    const live = flow.publishedVersionId === flow.draftVersionId;
    expect([published.status, removed.status]).toEqual(live ? [200, 409] : [422, 204]);
    expect(await exists()).toBe(live);
  });
});
