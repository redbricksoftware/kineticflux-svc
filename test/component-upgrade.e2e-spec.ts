import type { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { Flow, type FlowGraph, FlowVersion, PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module.js';
import { FlowService } from '../src/flows/services/flow.service.js';
import { bootstrapTestUser, type BootstrappedUser, deleteBootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer } from './helpers/http.js';
import { deleteSeededOrg, type SeededFixture, seedOrgAndFlow } from './helpers/seedFixtures.js';
import { prodValidationPipe } from './helpers/validationPipe.js';

const position = { x: 0, y: 0 };
const node = (id: string, componentId: string, componentVersion: number, values: object = {}) => ({ id, type: 'component', position, data: { componentId, componentVersion, ...values } });
/** Version 1 of Delay had the output `data`, which is `passthrough` now. */
const delay = (componentVersion = 1): FlowGraph => ({
  nodes: [node('start', 'generic.manual_trigger', 1), node('wait', 'core.delay', componentVersion, { mode: 'duration', durationMs: 1 }), node('after', 'core.delay', 4, { mode: 'duration', durationMs: 1 })],
  edges: [
    { id: 'e1', source: 'start', sourceHandle: 'trigger', target: 'wait', targetHandle: 'passthrough' },
    { id: 'e2', source: 'wait', sourceHandle: 'data', target: 'after', targetHandle: 'passthrough' },
  ],
  viewport: { x: 0, y: 0, zoom: 1 },
});
const connectorInstanceId = '11111111-1111-4111-8111-111111111111';
/** A price of version 1 may be cents: a person has to say. */
const product = (): FlowGraph => ({
  nodes: [node('start', 'generic.manual_trigger', 1), node('product', 'bigcommerce.create_product', 1, { connectorInstanceId, name: 'Cup', type: 'physical', weight: 3, price: 1999 })],
  edges: [],
  viewport: { x: 0, y: 0, zoom: 1 },
});

describe('steps of an older version of their component (D122, runner-161-03)', () => {
  let app: INestApplication, ds: DataSource, org: SeededFixture, other: SeededFixture, editor: BootstrappedUser, reader: BootstrappedUser;
  const send = (method: 'patch' | 'post' | 'get', path: string, body?: object, user = editor) => request(httpServer(app))[method](`/organizations/${org.org.organizationId}/flows${path}`).set('Authorization', `Bearer ${user.accessToken}`).send(body);
  const stored = async (data: FlowGraph, live = false) => {
    const { flowId } = await ds.getRepository(Flow).save({ organizationId: org.org.organizationId, name: 'old steps', isActive: true });
    const { flowVersionId } = await ds.getRepository(FlowVersion).save({ organizationId: org.org.organizationId, flowId, versionNumber: 1, data, createdByUserId: org.seedUserId, ...(live ? { publishedAt: new Date() } : {}) });
    await ds.getRepository(Flow).update({ flowId }, { draftVersionId: flowVersionId, ...(live ? { publishedVersionId: flowVersionId } : {}) });
    return { flowId, flowVersionId };
  };
  const dataOf = async (flowVersionId: string) => (await ds.getRepository(FlowVersion).findOneByOrFail({ flowVersionId, organizationId: org.org.organizationId })).data;

  beforeAll(async () => {
    app = (await Test.createTestingModule({ imports: [AppModule] }).compile()).createNestApplication();
    app.useGlobalPipes(prodValidationPipe());
    await app.init();
    ds = app.get(DataSource);
    [org, other] = [await seedOrgAndFlow(ds), await seedOrgAndFlow(ds)];
    const jwt = app.get(JwtService);
    editor = await bootstrapTestUser(ds, org.org.organizationId, jwt, [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_READ, PermissionENUM.FLOW_PUBLISH], RoleENUM.ADMIN);
    reader = await bootstrapTestUser(ds, org.org.organizationId, jwt, [PermissionENUM.FLOW_READ], RoleENUM.OPERATOR);
  });
  afterAll(async () => {
    for (const seeded of [org, other]) await deleteSeededOrg(ds, seeded.org.organizationId);
    for (const user of [editor, reader]) await deleteBootstrappedUser(ds, user);
    await app.close();
  });

  describe('POST component-upgrade', () => {
    const upgrade = (body: object, flowId = org.flow.flowId, user = editor) => send('post', `/${flowId}/component-upgrade`, body, user);

    it('gives the graph of the canvas with the live versions, and saves nothing', async () => {
      const versions = () => ds.getRepository(FlowVersion).countBy({ flowId: org.flow.flowId, organizationId: org.org.organizationId });
      const before = await versions();
      const res = await upgrade({ graph: delay() });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ steps: [{ nodeId: 'wait', from: 1, to: 4, status: 'upgraded', outputs: [{ from: 'data', to: 'passthrough', wires: 1 }] }] });
      expect((res.body as { graph: FlowGraph }).graph.edges[1]).toMatchObject({ sourceHandle: 'passthrough' });
      expect(await versions()).toBe(before);
    });

    it('moves the chosen steps only, and asks until it has an answer', async () => {
      expect((await upgrade({ graph: delay(), nodeIds: ['after'] })).body).toMatchObject({ steps: [] });
      expect((await upgrade({ graph: product() })).body).toMatchObject({ steps: [{ status: 'decide', questions: [{ input: 'price', old: 1999, proposed: '19.99' }] }] });
      const answered = await upgrade({ graph: product(), decisions: { product: { price: { value: '20' } } } });
      expect(answered.body).toMatchObject({ steps: [{ status: 'upgraded' }], graph: { nodes: [{}, { data: { price: '20', weight: '3' } }] } });
    });

    it('takes what a person says of a step without a version', async () => {
      const graph = delay();
      delete graph.nodes[1].data.componentVersion;
      expect((await upgrade({ graph })).body).toMatchObject({ steps: [{ status: 'unstamped' }] });
      expect((await upgrade({ graph, unstamped: { wait: 'first' } })).body).toMatchObject({ steps: [{ status: 'upgraded' }] });
    });

    it.each([
      [{}, 400],
      [{ graph: delay(), nodeIds: 'wait' }, 400],
      [{ graph: delay(), nodeIds: [1] }, 400],
      [{ graph: delay(), decisions: { wait: 'x' } }, 400],
      [{ graph: delay(), decisions: { wait: { durationMs: 5 } } }, 400],
      [{ graph: delay(), decisions: { wait: { durationMs: { keep: false } } } }, 400],
      [{ graph: delay(), unstamped: { wait: 'second' } }, 400],
      [{ graph: { nodes: 'x', edges: [] } }, 422],
      [{ graph: { nodes: [null], edges: [] } }, 422],
      [{ graph: { nodes: [], edges: [null] } }, 422],
    ])('refuses %j with %i', async (body, status) => {
      expect((await upgrade(body)).status).toBe(status);
    });

    it('is for who may edit the flow, and for a flow of the organization', async () => {
      expect((await upgrade({ graph: delay() }, org.flow.flowId, reader)).status).toBe(403);
      expect((await upgrade({ graph: delay() }, other.flow.flowId)).status).toBe(404);
    });
  });

  it('publishes an old step that a run moves by itself, and stores it as it was', async () => {
    const { flowId, flowVersionId } = await stored(delay());
    const res = await send('post', `/${flowId}/publish`, {});
    expect([res.status, res.body as unknown]).toMatchObject([200, { publishedVersionId: flowVersionId }]);
    expect(await dataOf(flowVersionId)).toEqual(delay());
  });

  const question = { code: 'COMPONENT_UPGRADE', nodeId: 'product', from: 1, to: 3, status: 'decide', questions: [expect.objectContaining({ input: 'price' }) as unknown] };
  it('does not take a step live that waits for an answer, by publish or by going back, also when it was live once', async () => {
    const draft = await stored(product());
    const live = await stored(product(), true);
    for (const path of [`/${draft.flowId}/publish`, `/${live.flowId}/publish`, `/${draft.flowId}/revert/${draft.flowVersionId}`, `/${live.flowId}/revert/${live.flowVersionId}`]) {
      const res = await send('post', path, {});
      expect([path, res.status, res.body as unknown]).toMatchObject([path, 422, { errors: [question] }]);
      expect(res.text).not.toContain('1999');
    }
  });

  it('refuses a step of a version that this server does not know yet: 409, and nothing is saved or published', async () => {
    const refused = [409, { code: 'COMPONENT_VERSION_NEWER', errors: [{ nodeId: 'wait', from: 99, to: 4, status: 'newer' }] }];
    const { flowId, flowVersionId } = await stored(delay(99));
    for (const res of [await send('patch', `/${flowId}`, { data: delay(99) }), await send('post', '', { name: 'newer', data: delay(99) }), await send('post', `/${flowId}/publish`, {}), await send('post', `/${flowId}/revert/${flowVersionId}`, {})]) {
      expect([res.status, res.body as unknown]).toMatchObject(refused);
    }
    expect(await ds.getRepository(FlowVersion).countBy({ flowId, organizationId: org.org.organizationId })).toBe(1);
  });

  it.each([0, -1_000_000_000, 1.5, 1e300, '4', null, [4]])('refuses the version %j of a step before it is moved or saved', async (componentVersion) => {
    const graph = delay();
    graph.nodes[1].data.componentVersion = componentVersion;
    const refused = [422, { message: 'Flow graph invalid', errors: [{ code: 'INVALID_TYPE', nodeId: 'wait', inputName: 'componentVersion', expected: 'a whole number of at least 1' }] }];
    for (const res of [await send('patch', `/${org.flow.flowId}`, { data: graph }), await send('post', '', { name: 'version', data: graph }), await send('post', `/${org.flow.flowId}/component-upgrade`, { graph })]) {
      expect([res.status, res.body as unknown]).toEqual(refused);
    }
  });

  it('the readiness check finds nothing at a step that a run moves, and the open question of another', async () => {
    const readiness = (graph: FlowGraph) => app.get(FlowService).collectReadiness(org.org.organizationId, graph);
    expect(await readiness(delay())).toEqual([]);
    expect(await readiness(product())).toContainEqual(expect.objectContaining(question));
  });

  it('saves an old step as it was sent, and a new flow with an open question stays a draft', async () => {
    const saved = await send('patch', `/${org.flow.flowId}`, { data: delay() });
    expect(saved.status).toBe(200);
    expect((saved.body as { draftVersion: { data: FlowGraph } }).draftVersion.data).toEqual(delay());
    const created = await send('post', '', { name: 'question', data: product() });
    expect([created.status, created.body as unknown]).toMatchObject([201, { publishedVersionId: null }]);
  });
});
