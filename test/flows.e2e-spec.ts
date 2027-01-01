import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { seedOrgAndFlow, deleteSeededOrg } from './helpers/seedFixtures.js';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { jsonBody, httpServer } from './helpers/http.js';

// ─── Response body shapes returned by the flow endpoints ─────────────────────
interface FlowBody {
  flowId: string;
  name: string;
  description: string | null;
  isActive: boolean;
  icon: string | null;
  gradient: string | null;
  flowFailureContact: string | null;
  data?: unknown;
}
interface RunBody {
  flowRunId: string;
  status: string;
}
interface ErrorBody {
  code: string;
}
interface VersionsBody {
  items: unknown[];
}
// GET /organizations/:orgId/flows returns a cursor-paginated envelope, not a
// bare array (XC-dos-limits-F2, a7a98749: 200-item server-side cap).
interface FlowListBody {
  items: FlowBody[];
  nextCursor: string | null;
}

/**
 * Full Flows CRUD e2e suite (Spec D §11).
 *
 * Covers:
 *  1. Happy-path CRUD walk: create → list → get → patch (set/clear description)
 *     → disable → (list sees isActive=false) → enable
 *  2. Cross-org isolation: list scopes to org B; GET for org-A flow via org-B returns 404
 *  3. VIEWER permission: can list, cannot create (403)
 *  4. Disabled-flow run guard: POST /runs → 409 FLOW_DISABLED
 *  5. Plural /runs URL: enqueues a run and creates a FlowRun row in QUEUED status
 *  6. Plural /vertices/:vid/runs URL: route is registered (not 404)
 *  7. Event emission: flow.created fires; flow.disabled fires only on state change
 *
 * Helper conventions (matching existing svc/test/ suites):
 *  - `seedOrgAndFlow(ds)`  — creates org + seeded flow, returns { org, flow }
 *  - `deleteSeededOrg(ds, orgId)` — FK-safe teardown
 *  - `bootstrapTestUser(ds, orgId, jwt, perms, role)` — mints user + JWT
 *  - `deleteBootstrappedUser(ds, bootstrapped)` — teardown
 */
describe('Flows CRUD (e2e)', () => {
  describe('the plain credentials of a trigger (svc-933-05)', () => {
    const graph = () => ({
      nodes: [
        { id: randomUUID(), type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'generic.webhook_trigger', apiKey: 'hunter2', samplePayload: '{"a":1}' } },
        { id: randomUUID(), type: 'component', position: { x: 0, y: 90 }, data: { componentId: 'whatsapp.whatsapp_messages_trigger', verifyToken: 'blue-42x', eventTypes: ['messages'] } },
        { id: randomUUID(), type: 'component', position: { x: 90, y: 0 }, data: { componentId: 'kineticflux.http_request', url: '[REDACTED]' } },
      ],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    });
    type Graph = ReturnType<typeof graph>;
    const url = (flowId: string) => `/organizations/${flowOrg}/flows/${flowId}`;
    let flowOrg: string;
    let editor: BootstrappedUser;
    let reader: BootstrappedUser;
    let flowId: string;
    beforeEach(async () => {
      const seeded = await seedOrgAndFlow(ds, { flowGraph: graph() });
      flowOrg = seeded.org.organizationId;
      flowId = seeded.flow.flowId;
      editor = await bootstrapTestUser(ds, flowOrg, jwt, [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_READ], RoleENUM.ADMIN);
      reader = await bootstrapTestUser(ds, flowOrg, jwt, [PermissionENUM.FLOW_READ], RoleENUM.VIEWER);
    });
    afterEach(async () => {
      await ds.query('DELETE FROM webhook_deliveries WHERE "organizationId" = $1', [flowOrg]);
      await deleteSeededOrg(ds, flowOrg);
      await deleteBootstrappedUser(ds, editor);
      await deleteBootstrappedUser(ds, reader);
    });
    const read = async (who: BootstrappedUser) => {
      const flow = jsonBody<{ draftVersion: { flowVersionId: string; data: Graph } | null; publishedVersion: { flowVersionId: string; data: Graph } | null }>(
        await request(httpServer(app)).get(url(flowId)).set('Authorization', `Bearer ${who.accessToken}`).expect(200),
      );
      const current = (flow.draftVersion ?? flow.publishedVersion)!;
      const version = jsonBody<{ data: Graph }>(
        await request(httpServer(app))
          .get(`${url(flowId)}/versions/${current.flowVersionId}`)
          .set('Authorization', `Bearer ${who.accessToken}`)
          .expect(200),
      );
      return { flow, data: current.data, version: version.data };
    };
    const save = (data: Graph) => request(httpServer(app)).patch(url(flowId)).set('Authorization', `Bearer ${editor.accessToken}`).send({ data });

    it('are not shown to a member who may only read, and are to an editor', async () => {
      const seen = await read(reader);
      expect(JSON.stringify(seen.flow)).not.toMatch(/hunter2|blue-42x/);
      expect(JSON.stringify(seen.version)).not.toMatch(/hunter2|blue-42x/);
      expect(seen.data.nodes[0].data).toMatchObject({ apiKey: '[REDACTED]', samplePayload: '{"a":1}' });
      const own = await read(editor);
      for (const data of [own.data, own.version]) expect([data.nodes[0].data, data.nodes[1].data]).toEqual([expect.objectContaining({ apiKey: 'hunter2' }), expect.objectContaining({ verifyToken: 'blue-42x' })]);
    });

    it('the apiKey typed into the step of a webhook is not what its calls are checked against (svc-933-08)', async () => {
      const publisher = await bootstrapTestUser(ds, flowOrg, jwt, [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_READ, PermissionENUM.FLOW_PUBLISH], RoleENUM.ADMIN);
      const data = graph();
      data.nodes = [data.nodes[0]];
      const saved = jsonBody<{ triggerSecrets?: Record<string, { signingSecret: string }> }>(await save(data).expect(200));
      const secret = saved.triggerSecrets![data.nodes[0].id].signingSecret;
      await request(httpServer(app))
        .post(`${url(flowId)}/publish`)
        .set('Authorization', `Bearer ${publisher.accessToken}`)
        .expect(200);
      const [{ triggerId }] = await ds.query<Array<{ triggerId: string }>>('SELECT "triggerId" FROM triggers WHERE "flowId" = $1 AND "vertexId" = $2', [flowId, data.nodes[0].id]);
      const statusWith = async (headers: Record<string, string>) => (await request(httpServer(app)).post(`/webhooks/${flowId}/${triggerId}`).set(headers).send({ a: 1 })).status;
      expect([await statusWith({}), await statusWith({ 'X-Api-Key': 'hunter2' }), await statusWith({ 'X-Api-Key': secret })]).toEqual([401, 401, 202]);
      await deleteBootstrappedUser(ds, publisher);
    });

    it('a publish that names a version publishes that one or none (svc-955-04)', async () => {
      const publisher = await bootstrapTestUser(ds, flowOrg, jwt, [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_READ, PermissionENUM.FLOW_PUBLISH], RoleENUM.ADMIN);
      const publish = (body?: object) =>
        request(httpServer(app))
          .post(`${url(flowId)}/publish`)
          .set('Authorization', `Bearer ${publisher.accessToken}`)
          .send(body);
      const data = graph();
      data.nodes = [data.nodes[0]];
      const first = jsonBody<{ draftVersionId: string }>(await save(data).expect(200)).draftVersionId;
      const second = jsonBody<{ draftVersionId: string }>(await save(data).expect(200)).draftVersionId;
      expect(second).not.toBe(first);
      const stale = await publish({ expectedVersionId: first }).expect(409);
      expect(stale.body).toMatchObject({ code: 'FLOW_VERSION_STALE', currentVersionId: second, updatedByUserId: editor.user.userId });
      expect((await read(editor)).flow.publishedVersion?.flowVersionId).not.toBe(second);
      await publish({ expectedVersionId: 'x' }).expect(400);
      expect(jsonBody<{ publishedVersionId: string }>(await publish({ expectedVersionId: second }).expect(200)).publishedVersionId).toBe(second);
      // Also when it is published already, and without a body as before.
      await publish({ expectedVersionId: first }).expect(409);
      await publish().expect(200);
      await deleteBootstrappedUser(ds, publisher);
    });

    it('are kept when the mark for a hidden value is saved, and an ordinary text that looks like it is not touched', async () => {
      const { data } = await read(reader);
      data.nodes[1].data.verifyToken = 'green-77y';
      await save(data).expect(200);
      const after = await read(editor);
      expect(after.data.nodes.map((n) => n.data)).toEqual([expect.objectContaining({ apiKey: 'hunter2' }), expect.objectContaining({ verifyToken: 'green-77y' }), expect.objectContaining({ url: '[REDACTED]' })]);
    });

    describe('a save that would store the mark in place of a credential is refused (svc-941-03)', () => {
      const HEADERS = [
        { key: 'Authorization', value: 'Bearer sk_' + 'live_51HqSaveMark0a1b2c3d4e5f' },
        { key: 'X-A', value: '1' },
      ];
      const SAMPLES = [{ label: 'Captured', source: 'CAPTURED_RUN', data: { city: 'Bern' } }];
      beforeEach(async () => {
        const { data } = await read(editor);
        Object.assign(data.nodes[2].data, { url: 'https://zero.example', headers: HEADERS, __sampleOutputs: SAMPLES });
        await save(data).expect(200);
      });
      type Loose = Array<{ id: string; data: Record<string, unknown> }>;
      const change = async (who: BootstrappedUser, edit: (nodes: Loose) => void) => {
        const { data } = await read(who);
        edit(data.nodes);
        return save(data);
      };
      const refused = (nodeId: unknown, inputName: string) => ({ code: 'HIDDEN_VALUE', message: expect.stringContaining('[REDACTED]') as string, errors: [{ code: 'HIDDEN_VALUE', nodeId, inputName, message: expect.any(String) as string }] });

      it('when another row of the same table was changed', async () => {
        const answer = await change(reader, (nodes) => ((nodes[2].data.headers as typeof HEADERS)[1].value = '2'));
        expect(answer.status).toBe(422);
        const { data } = await read(editor);
        expect(answer.body).toMatchObject(refused(data.nodes[2].id, 'headers'));
        expect(data.nodes[2].data).toMatchObject({ headers: HEADERS });
      });

      it('when a step was duplicated', async () => {
        const id = randomUUID();
        const copy = await change(reader, (nodes) => nodes.push({ ...structuredClone(nodes[0]), id }));
        expect(copy.status).toBe(422);
        expect(copy.body).toMatchObject(refused(id, 'apiKey'));
        const headers = await change(reader, (nodes) => nodes.push({ ...structuredClone(nodes[2]), id }));
        expect(headers.body).toMatchObject(refused(id, 'headers'));
        expect((await read(editor)).data.nodes).toHaveLength(3);
      });

      it('when a flow is created with it', async () => {
        const { data } = await read(reader);
        const created = await request(httpServer(app)).post(`/organizations/${flowOrg}/flows`).set('Authorization', `Bearer ${editor.accessToken}`).send({ name: 'copy', data });
        expect(created.status).toBe(422);
        expect((created.body as { errors: Array<{ inputName: string }> }).errors.map((e) => e.inputName)).toEqual(['apiKey', 'verifyToken', 'headers']);
      });

      it('but not when the step was only moved and renamed, or an ordinary text is the same as the mark', async () => {
        expect((await change(reader, (nodes) => nodes.reverse())).status).toBe(200);
        expect((await read(editor)).data.nodes.map((n) => n.data)).toEqual([expect.objectContaining({ headers: HEADERS, __sampleOutputs: SAMPLES }), expect.objectContaining({ verifyToken: 'blue-42x' }), expect.objectContaining({ apiKey: 'hunter2' })]);
        expect((await change(editor, (nodes) => (nodes.find((n) => 'headers' in n.data)!.data.url = '[REDACTED]'))).status).toBe(200);
        expect((await change(editor, (nodes) => (nodes.find((n) => 'headers' in n.data)!.data.url = 'https://a.example/[REDACTED]'))).status).toBe(200);
        expect((await read(editor)).data.nodes.find((n) => 'headers' in n.data)?.data).toMatchObject({ url: 'https://a.example/[REDACTED]', headers: HEADERS });
      });
    });
  });

  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;

  // Org A actors
  let orgAId: string;
  let editorA: BootstrappedUser; // ADMIN — FLOW_EDIT + FLOW_READ + FLOW_EXECUTE
  let viewerA: BootstrappedUser; // VIEWER — FLOW_READ only
  let deleterA: BootstrappedUser; // ADMIN — FLOW_DELETE + FLOW_EDIT + FLOW_READ

  // Org B actor
  let orgBId: string;
  let editorB: BootstrappedUser;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = module.createNestApplication({ rawBody: true });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();

    ds = module.get(DataSource);
    jwt = module.get(JwtService);

    // Seed two independent orgs; each seedOrgAndFlow call also creates a flow
    // which we won't use in most tests — the tests create their own flows.
    const fixtureA = await seedOrgAndFlow(ds);
    const fixtureB = await seedOrgAndFlow(ds);

    orgAId = fixtureA.org.organizationId;
    orgBId = fixtureB.org.organizationId;

    editorA = await bootstrapTestUser(ds, orgAId, jwt, [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_PUBLISH, PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EXECUTE], RoleENUM.ADMIN);

    // VIEWER role — FLOW_READ only (no FLOW_EDIT, no FLOW_EXECUTE)
    viewerA = await bootstrapTestUser(ds, orgAId, jwt, [PermissionENUM.FLOW_READ], RoleENUM.VIEWER);

    // ADMIN role — also has FLOW_DELETE in addition to FLOW_EDIT + FLOW_READ
    deleterA = await bootstrapTestUser(ds, orgAId, jwt, [PermissionENUM.FLOW_DELETE, PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_READ], RoleENUM.ADMIN);

    editorB = await bootstrapTestUser(ds, orgBId, jwt, [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EXECUTE], RoleENUM.ADMIN);
  });

  afterAll(async () => {
    // Delete orgs (and their flow_versions) BEFORE bootstrap users — flow_versions
    // reference users via createdByUserId with no ON DELETE behavior.
    await deleteSeededOrg(ds, orgAId);
    await deleteSeededOrg(ds, orgBId);
    await deleteBootstrappedUser(ds, editorA);
    await deleteBootstrappedUser(ds, viewerA);
    await deleteBootstrappedUser(ds, deleterA);
    await deleteBootstrappedUser(ds, editorB);
    await app.close();
  });

  // ---------------------------------------------------------------------------
  // 1. Happy-path CRUD walk
  // ---------------------------------------------------------------------------

  describe('happy path: create → list → get → patch → disable → enable', () => {
    let flowId: string;

    it('creates a flow and returns 201 with isActive=true', async () => {
      const res = await request(httpServer(app)).post(`/organizations/${orgAId}/flows`).set('Authorization', `Bearer ${editorA.accessToken}`).send({ name: 'Smoke Test Flow', description: 'first flow' }).expect(201);
      const body = jsonBody<FlowBody>(res);

      expect(body.flowId).toEqual(expect.any(String));
      expect(body.name).toBe('Smoke Test Flow');
      expect(body.description).toBe('first flow');
      expect(body.isActive).toBe(true);

      flowId = body.flowId;
    });

    it('lists flows and returns FlowRowDTO[] without data field', async () => {
      const res = await request(httpServer(app)).get(`/organizations/${orgAId}/flows`).set('Authorization', `Bearer ${editorA.accessToken}`).expect(200);
      const rows = jsonBody<FlowListBody>(res).items;

      expect(Array.isArray(rows)).toBe(true);
      expect(rows.length).toBeGreaterThanOrEqual(1);
      // FlowRowDTO must NOT expose the full graph blob
      const row = rows.find((f) => f.flowId === flowId);
      expect(row).toBeDefined();
      expect(row).not.toHaveProperty('data');
      expect(row).toHaveProperty('isActive', true);
    });

    it('GET :flowId returns full Flow entity including data field', async () => {
      const res = await request(httpServer(app)).get(`/organizations/${orgAId}/flows/${flowId}`).set('Authorization', `Bearer ${editorA.accessToken}`).expect(200);
      const body = jsonBody<FlowBody>(res);

      expect(body.flowId).toBe(flowId);
      expect(body.data).toBeDefined();
    });

    it('PATCH :flowId sets description', async () => {
      const res = await request(httpServer(app)).patch(`/organizations/${orgAId}/flows/${flowId}`).set('Authorization', `Bearer ${editorA.accessToken}`).send({ description: 'updated description' }).expect(200);

      expect(jsonBody<FlowBody>(res).description).toBe('updated description');
    });

    it('PATCH :flowId clears description with null', async () => {
      const res = await request(httpServer(app)).patch(`/organizations/${orgAId}/flows/${flowId}`).set('Authorization', `Bearer ${editorA.accessToken}`).send({ description: null }).expect(200);

      expect(jsonBody<FlowBody>(res).description).toBeNull();
    });

    it('POST :flowId/disable returns 200 with isActive=false', async () => {
      const res = await request(httpServer(app)).post(`/organizations/${orgAId}/flows/${flowId}/disable`).set('Authorization', `Bearer ${editorA.accessToken}`).expect(200);

      expect(jsonBody<FlowBody>(res).isActive).toBe(false);
    });

    it('list after disable shows isActive=false for the flow', async () => {
      const res = await request(httpServer(app)).get(`/organizations/${orgAId}/flows`).set('Authorization', `Bearer ${editorA.accessToken}`).expect(200);

      const row = jsonBody<FlowListBody>(res).items.find((f) => f.flowId === flowId);
      expect(row).toBeDefined();
      expect(row?.isActive).toBe(false);
    });

    it('POST :flowId/enable returns 200 with isActive=true', async () => {
      const res = await request(httpServer(app)).post(`/organizations/${orgAId}/flows/${flowId}/enable`).set('Authorization', `Bearer ${editorA.accessToken}`).expect(200);

      expect(jsonBody<FlowBody>(res).isActive).toBe(true);
    });

    it('POST /flows persists icon and gradient and round-trips through GET', async () => {
      const created = await request(httpServer(app)).post(`/organizations/${orgAId}/flows`).set('Authorization', `Bearer ${editorA.accessToken}`).send({ name: 'Iconic', icon: 'Workflow', gradient: '4' }).expect(201);
      const createdBody = jsonBody<FlowBody>(created);

      expect(createdBody.icon).toBe('Workflow');
      expect(createdBody.gradient).toBe('4');

      const fetched = await request(httpServer(app)).get(`/organizations/${orgAId}/flows/${createdBody.flowId}`).set('Authorization', `Bearer ${editorA.accessToken}`).expect(200);
      const fetchedBody = jsonBody<FlowBody>(fetched);

      expect(fetchedBody.icon).toBe('Workflow');
      expect(fetchedBody.gradient).toBe('4');
    });

    it('PATCH /flows updates icon and gradient', async () => {
      const created = await request(httpServer(app)).post(`/organizations/${orgAId}/flows`).set('Authorization', `Bearer ${editorA.accessToken}`).send({ name: 'Patchable', icon: 'Mail', gradient: '0' }).expect(201);
      const createdFlowId = jsonBody<FlowBody>(created).flowId;

      await request(httpServer(app)).patch(`/organizations/${orgAId}/flows/${createdFlowId}`).set('Authorization', `Bearer ${editorA.accessToken}`).send({ icon: 'Bot', gradient: '7' }).expect(200);

      const fetched = await request(httpServer(app)).get(`/organizations/${orgAId}/flows/${createdFlowId}`).set('Authorization', `Bearer ${editorA.accessToken}`).expect(200);
      const fetchedBody = jsonBody<FlowBody>(fetched);

      expect(fetchedBody.icon).toBe('Bot');
      expect(fetchedBody.gradient).toBe('7');
    });
  });

  // ---------------------------------------------------------------------------
  // 2. Cross-org isolation
  // ---------------------------------------------------------------------------

  describe('cross-org isolation', () => {
    it('org B list does not contain org A flows', async () => {
      const createRes = await request(httpServer(app)).post(`/organizations/${orgAId}/flows`).set('Authorization', `Bearer ${editorA.accessToken}`).send({ name: 'A-only flow' }).expect(201);

      const listRes = await request(httpServer(app)).get(`/organizations/${orgBId}/flows`).set('Authorization', `Bearer ${editorB.accessToken}`).expect(200);
      const listBody = jsonBody<FlowListBody>(listRes).items;

      const names = listBody.map((f) => f.name);
      expect(names).not.toContain('A-only flow');

      // also: the ID is not present
      const ids = listBody.map((f) => f.flowId);
      expect(ids).not.toContain(jsonBody<FlowBody>(createRes).flowId);
    });

    it('GET org-A flow via org-B URL returns 404 (org-scoped, not 403)', async () => {
      const createRes = await request(httpServer(app)).post(`/organizations/${orgAId}/flows`).set('Authorization', `Bearer ${editorA.accessToken}`).send({ name: 'private-to-A' }).expect(201);

      await request(httpServer(app))
        .get(`/organizations/${orgBId}/flows/${jsonBody<FlowBody>(createRes).flowId}`)
        .set('Authorization', `Bearer ${editorB.accessToken}`)
        .expect(404);
    });

    it('PATCH org-A flow via org-B URL returns 404', async () => {
      const createRes = await request(httpServer(app)).post(`/organizations/${orgAId}/flows`).set('Authorization', `Bearer ${editorA.accessToken}`).send({ name: 'patch-target-A' }).expect(201);

      await request(httpServer(app))
        .patch(`/organizations/${orgBId}/flows/${jsonBody<FlowBody>(createRes).flowId}`)
        .set('Authorization', `Bearer ${editorB.accessToken}`)
        .send({ name: 'should not save' })
        .expect(404);
    });
  });

  // ---------------------------------------------------------------------------
  // 3. VIEWER permission
  // ---------------------------------------------------------------------------

  describe('VIEWER permission gating', () => {
    it('VIEWER can list flows (FLOW_READ)', async () => {
      await request(httpServer(app)).get(`/organizations/${orgAId}/flows`).set('Authorization', `Bearer ${viewerA.accessToken}`).expect(200);
    });

    it('VIEWER cannot create flows (no FLOW_EDIT) — 403', async () => {
      await request(httpServer(app)).post(`/organizations/${orgAId}/flows`).set('Authorization', `Bearer ${viewerA.accessToken}`).send({ name: 'viewer-created' }).expect(403);
    });

    it('VIEWER cannot disable a flow (no FLOW_EDIT) — 403', async () => {
      const createRes = await request(httpServer(app)).post(`/organizations/${orgAId}/flows`).set('Authorization', `Bearer ${editorA.accessToken}`).send({ name: 'viewer-disable-target' }).expect(201);

      await request(httpServer(app))
        .post(`/organizations/${orgAId}/flows/${jsonBody<FlowBody>(createRes).flowId}/disable`)
        .set('Authorization', `Bearer ${viewerA.accessToken}`)
        .expect(403);
    });
  });

  // ---------------------------------------------------------------------------
  // 4. Disabled-flow run guard → 409 FLOW_DISABLED
  // ---------------------------------------------------------------------------

  describe('disabled flow rejects POST /runs with 409 FLOW_DISABLED', () => {
    it('returns 409 with code=FLOW_DISABLED after disabling the flow', async () => {
      const createRes = await request(httpServer(app)).post(`/organizations/${orgAId}/flows`).set('Authorization', `Bearer ${editorA.accessToken}`).send({ name: 'will-be-disabled' }).expect(201);

      const flowId: string = jsonBody<FlowBody>(createRes).flowId;

      await request(httpServer(app)).post(`/organizations/${orgAId}/flows/${flowId}/disable`).set('Authorization', `Bearer ${editorA.accessToken}`).expect(200);

      const runRes = await request(httpServer(app)).post(`/organizations/${orgAId}/flows/${flowId}/runs`).set('Authorization', `Bearer ${editorA.accessToken}`).send({ inputs: {} });

      expect(runRes.status).toBe(409);
      expect(jsonBody<ErrorBody>(runRes).code).toBe('FLOW_DISABLED');
    });
  });

  // ---------------------------------------------------------------------------
  // 5. Plural /runs URL enqueues and creates FlowRun in QUEUED state
  // ---------------------------------------------------------------------------

  describe('plural /runs URL', () => {
    it('enqueues a run and creates a FlowRun row with status QUEUED', async () => {
      const createRes = await request(httpServer(app)).post(`/organizations/${orgAId}/flows`).set('Authorization', `Bearer ${editorA.accessToken}`).send({ name: 'kickoff-target' }).expect(201);

      const flowId: string = jsonBody<FlowBody>(createRes).flowId;

      // A new flow is a draft, also for somebody who may publish it.
      expect(jsonBody<{ publishedVersionId: string | null }>(createRes).publishedVersionId).toBeNull();
      await request(httpServer(app)).post(`/organizations/${orgAId}/flows/${flowId}/runs`).set('Authorization', `Bearer ${editorA.accessToken}`).send({ inputs: {} }).expect(409);
      const publishRes = await request(httpServer(app)).post(`/organizations/${orgAId}/flows/${flowId}/publish`).set('Authorization', `Bearer ${editorA.accessToken}`).expect(200);
      expect(publishRes.body).toMatchObject({ publishedVersionNumber: 1 });

      const runRes = await request(httpServer(app)).post(`/organizations/${orgAId}/flows/${flowId}/runs`).set('Authorization', `Bearer ${editorA.accessToken}`).send({ inputs: {} });

      expect([200, 201]).toContain(runRes.status);
      const runBody = jsonBody<RunBody>(runRes);
      expect(runBody.flowRunId).toEqual(expect.any(String));

      const getRes = await request(httpServer(app)).get(`/organizations/${orgAId}/runs/${runBody.flowRunId}`).set('Authorization', `Bearer ${editorA.accessToken}`).expect(200);

      // The run is enqueued. A worker spawned by a parallel test suite may
      // pick it up and transition it to RUNNING/SUCCEEDED before this assertion
      // runs, so accept any non-terminal-failed status.
      expect(['QUEUED', 'RUNNING', 'SUCCEEDED']).toContain(jsonBody<RunBody>(getRes).status);
    });
  });

  // ---------------------------------------------------------------------------
  // 6. Plural /vertices/:vid/runs URL is registered (not 404)
  // ---------------------------------------------------------------------------

  describe('plural /vertices/:vid/runs URL', () => {
    // SVC-TEST-001 (2026-07-02) skipped this as a REAL PRODUCT BUG:
    // VertexRunService built `new Graph(..., defaultRegistry)` from the runner's
    // engine-level component registry, which NOTHING in an svc process ever
    // registers into — so the endpoint threw "unknown component type" → 500 for
    // every componentId and had almost certainly never worked in a deployed
    // environment.
    //
    // Fixed by decision D1 (delegate-to-worker): svc is not an execution host.
    // The handler now enqueues a SINGLE_VERTEX FlowRun and blocks on
    // RunTerminalWaiter. Un-skipped accordingly. Real end-to-end execution
    // (worker actually runs the component and the output comes back inline) is
    // proven in test/runs/singleVertexRun.e2e-spec.ts, which spawns a worker —
    // this tier has none, so the assertion here stays what it was designed to
    // be: the route is registered and the handler survives the request.
    const originalSyncTimeout = process.env.VERTEX_RUN_SYNC_TIMEOUT_MS;
    beforeAll(() => {
      // No worker runs in the parallel e2e tier, so the run stays QUEUED and the
      // synchronous wait rides its deadline out. Shorten it from the 60s default
      // so this costs ~2s instead of a minute.
      process.env.VERTEX_RUN_SYNC_TIMEOUT_MS = '2000';
    });
    afterAll(() => {
      if (originalSyncTimeout === undefined) delete process.env.VERTEX_RUN_SYNC_TIMEOUT_MS;
      else process.env.VERTEX_RUN_SYNC_TIMEOUT_MS = originalSyncTimeout;
    });

    it('route is registered and does not return 404', async () => {
      const createRes = await request(httpServer(app))
        .post(`/organizations/${orgAId}/flows`)
        .set('Authorization', `Bearer ${editorA.accessToken}`)
        .send({
          name: 'single-vertex-flow',
          data: {
            nodes: [
              {
                id: 'v1',
                type: 'component',
                position: { x: 0, y: 0 },
                data: { componentId: 'adp.adp_trigger' },
              },
            ],
            edges: [],
            viewport: { x: 0, y: 0, zoom: 1 },
          },
        })
        .expect(201);

      const res = await request(httpServer(app))
        .post(`/organizations/${orgAId}/flows/${jsonBody<FlowBody>(createRes).flowId}/vertices/v1/runs`)
        .set('Authorization', `Bearer ${editorA.accessToken}`)
        .send({ inputs: {} });

      // Route is registered and the handler is alive. Accept 200/201 (the run
      // reached a terminal state — possible when a sibling suite's worker drains
      // the shared queue), 504 (enqueued, still QUEUED at the wait deadline —
      // the expected outcome in this workerless tier), 400/422 on a
      // validation/business-rule rejection, 429 if the per-org bucket is
      // exhausted, or 503 when the queue is unavailable. NOT 404 (unregistered
      // route) and NOT 500 (unhandled exception — the original bug).
      expect([200, 201, 400, 422, 429, 503, 504]).toContain(res.status);
    });
  });

  // ---------------------------------------------------------------------------
  // 6b. Error-edge wiring (audit W1+W2): the served/validated manifests carry
  // the executor-injected __error__ port, so an error edge SAVES cleanly.
  // ---------------------------------------------------------------------------

  describe('error-edge save (W1+W2)', () => {
    const errorEdgeGraph = (targetHandle: string) => ({
      nodes: [
        { id: 'src', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.http_request' } },
        { id: 'h', type: 'component', position: { x: 300, y: 0 }, data: { componentId: 'core.error-handler' } },
      ],
      edges: [{ id: 'e1', source: 'src', target: 'h', sourceHandle: '__error__', targetHandle }],
      viewport: { x: 0, y: 0, zoom: 1 },
    });

    it('POST /flows with __error__ → error-handler.caughtError saves (201, not UNKNOWN_OUTPUT_HANDLE)', async () => {
      await request(httpServer(app))
        .post(`/organizations/${orgAId}/flows`)
        .set('Authorization', `Bearer ${editorA.accessToken}`)
        .send({ name: 'error-edge-flow', data: errorEdgeGraph('caughtError') })
        .expect(201);
    });

    it('POST /flows with __error__ → DATA input saves (RunError stringifiable, W2)', async () => {
      await request(httpServer(app))
        .post(`/organizations/${orgAId}/flows`)
        .set('Authorization', `Bearer ${editorA.accessToken}`)
        .send({ name: 'error-edge-into-data-flow', data: errorEdgeGraph('fallbackValue') })
        .expect(201);
    });

    it('POST /flows with __error__ → INTEGER input still 422s (HANDLE_TYPE_MISMATCH)', async () => {
      const graph = errorEdgeGraph('caughtError');
      // Rewire the error edge into http_request's own INTEGER input on a second node.
      graph.nodes.push({ id: 'sink', type: 'component', position: { x: 600, y: 0 }, data: { componentId: 'kineticflux.http_request' } });
      graph.edges = [{ id: 'e1', source: 'src', target: 'sink', sourceHandle: '__error__', targetHandle: 'timeoutSeconds' }];
      const res = await request(httpServer(app)).post(`/organizations/${orgAId}/flows`).set('Authorization', `Bearer ${editorA.accessToken}`).send({ name: 'error-edge-mismatch-flow', data: graph }).expect(422);
      expect(JSON.stringify(res.body)).toContain('HANDLE_TYPE_MISMATCH');
    });
  });

  // ---------------------------------------------------------------------------
  // 6c. Malformed-graph rejection (roulette F1)
  // Before the fix, a `data` graph missing `nodes`/`edges` (e.g. `{}`) passed the
  // DTO validator, then svc's enforceSizeLimits dereferenced `data.nodes.length`
  // and TypeError'd into an HTTP 500. Now IsBoundedFlowGraph rejects it at the DTO
  // boundary. The ValidationPipe maps class-validator failures to 400 (its default
  // errorHttpStatusCode), so the client-facing code is 400 — the point of this test
  // is that it is a deterministic 4xx, NOT a 500. (svc's belt-and-braces 422 guard
  // in enforceSizeLimits covers internal callers that bypass the DTO; unit-tested.)
  // ---------------------------------------------------------------------------
  describe('malformed graph rejection (F1)', () => {
    it('POST /flows with data:{} returns 400, not 500', async () => {
      const res = await request(httpServer(app)).post(`/organizations/${orgAId}/flows`).set('Authorization', `Bearer ${editorA.accessToken}`).send({ name: 'malformed-empty-graph', data: {} });
      expect(res.status).toBe(400);
    });

    it('POST /flows with a graph missing edges returns 400, not 500', async () => {
      const res = await request(httpServer(app))
        .post(`/organizations/${orgAId}/flows`)
        .set('Authorization', `Bearer ${editorA.accessToken}`)
        .send({ name: 'malformed-no-edges', data: { nodes: [] } });
      expect(res.status).toBe(400);
    });

    it('PATCH /flows with data:{} returns 400, not 500', async () => {
      const created = await request(httpServer(app)).post(`/organizations/${orgAId}/flows`).set('Authorization', `Bearer ${editorA.accessToken}`).send({ name: 'patch-malformed-target' }).expect(201);
      const flowId = jsonBody<FlowBody>(created).flowId;
      const res = await request(httpServer(app)).patch(`/organizations/${orgAId}/flows/${flowId}`).set('Authorization', `Bearer ${editorA.accessToken}`).send({ data: {} });
      expect(res.status).toBe(400);
    });
  });

  // ---------------------------------------------------------------------------
  // 7. Event emission
  // ---------------------------------------------------------------------------

  describe('event emission', () => {
    it('emits flow.created with flowId and organizationId on POST /flows', async () => {
      // KFEventEmitterV2 is provided per-module, so app.get() returns a
      // different instance from the one FlowService injected. Spy on the
      // underlying EventEmitter2 singleton instead — KFEventEmitterV2.sendMessage
      // dispatches via eventEmitter.emit(name, payload).
      const emitter = app.get(EventEmitter2);
      const spy = jest.spyOn(emitter, 'emit');
      spy.mockClear();

      const res = await request(httpServer(app)).post(`/organizations/${orgAId}/flows`).set('Authorization', `Bearer ${editorA.accessToken}`).send({ name: 'event-flow-created' }).expect(201);

      expect(spy).toHaveBeenCalledWith(
        'flow.created',
        expect.objectContaining({
          flowId: jsonBody<FlowBody>(res).flowId,
          organizationId: orgAId,
        }),
      );

      spy.mockRestore();
    });

    it('emits flow.disabled only on first disable, not on idempotent re-call', async () => {
      const createRes = await request(httpServer(app)).post(`/organizations/${orgAId}/flows`).set('Authorization', `Bearer ${editorA.accessToken}`).send({ name: 'event-flow-disable-idempotent' }).expect(201);

      const flowId: string = jsonBody<FlowBody>(createRes).flowId;
      const emitter = app.get(EventEmitter2);
      const spy = jest.spyOn(emitter, 'emit');

      // --- first disable: should emit ---
      spy.mockClear();
      await request(httpServer(app)).post(`/organizations/${orgAId}/flows/${flowId}/disable`).set('Authorization', `Bearer ${editorA.accessToken}`).expect(200);

      expect(spy).toHaveBeenCalledWith('flow.disabled', expect.objectContaining({ flowId, organizationId: orgAId }));

      // --- second disable (idempotent): must NOT emit flow.disabled again ---
      spy.mockClear();
      await request(httpServer(app)).post(`/organizations/${orgAId}/flows/${flowId}/disable`).set('Authorization', `Bearer ${editorA.accessToken}`).expect(200);

      expect(spy).not.toHaveBeenCalledWith('flow.disabled', expect.anything());

      spy.mockRestore();
    });
  });

  // ---------------------------------------------------------------------------
  // 8. flowFailureContact round-trip
  // ---------------------------------------------------------------------------

  describe('flowFailureContact (per-flow notification recipient)', () => {
    it('round-trips on create + PATCH + null-clear', async () => {
      // 1. Create flow with the field set
      const created = await request(httpServer(app)).post(`/organizations/${orgAId}/flows`).set('Authorization', `Bearer ${editorA.accessToken}`).send({ name: 'NotifyFlow', flowFailureContact: 'owner@acme.com' }).expect(201);
      const createdBody = jsonBody<FlowBody>(created);
      expect(createdBody.flowFailureContact).toBe('owner@acme.com');
      const notifyFlowId = createdBody.flowId;

      // 2. GET returns it
      const fetched = await request(httpServer(app)).get(`/organizations/${orgAId}/flows/${notifyFlowId}`).set('Authorization', `Bearer ${editorA.accessToken}`).expect(200);
      expect(jsonBody<FlowBody>(fetched).flowFailureContact).toBe('owner@acme.com');

      // 3. PATCH to new value
      await request(httpServer(app)).patch(`/organizations/${orgAId}/flows/${notifyFlowId}`).set('Authorization', `Bearer ${editorA.accessToken}`).send({ flowFailureContact: 'new@acme.com' }).expect(200);
      const afterPatch = await request(httpServer(app)).get(`/organizations/${orgAId}/flows/${notifyFlowId}`).set('Authorization', `Bearer ${editorA.accessToken}`).expect(200);
      expect(jsonBody<FlowBody>(afterPatch).flowFailureContact).toBe('new@acme.com');

      // 4. PATCH null clears
      await request(httpServer(app)).patch(`/organizations/${orgAId}/flows/${notifyFlowId}`).set('Authorization', `Bearer ${editorA.accessToken}`).send({ flowFailureContact: null }).expect(200);
      const afterClear = await request(httpServer(app)).get(`/organizations/${orgAId}/flows/${notifyFlowId}`).set('Authorization', `Bearer ${editorA.accessToken}`).expect(200);
      expect(jsonBody<FlowBody>(afterClear).flowFailureContact).toBeNull();
    });

    it('rejects invalid email on create', async () => {
      await request(httpServer(app)).post(`/organizations/${orgAId}/flows`).set('Authorization', `Bearer ${editorA.accessToken}`).send({ name: 'Bad', flowFailureContact: 'not-an-email' }).expect(400);
    });
  });

  // ---------------------------------------------------------------------------
  // 9. Soft-delete: DELETE /organizations/:orgId/flows/:flowId
  // ---------------------------------------------------------------------------

  describe('DELETE /organizations/:orgId/flows/:flowId', () => {
    it('204 on success, then 404 on second call', async () => {
      const createRes = await request(httpServer(app)).post(`/organizations/${orgAId}/flows`).set('Authorization', `Bearer ${deleterA.accessToken}`).send({ name: 'delete-target-idempotent' }).expect(201);

      const flowId: string = jsonBody<FlowBody>(createRes).flowId;

      const r1 = await request(httpServer(app)).delete(`/organizations/${orgAId}/flows/${flowId}`).set('Authorization', `Bearer ${deleterA.accessToken}`);
      expect(r1.status).toBe(204);

      const r2 = await request(httpServer(app)).delete(`/organizations/${orgAId}/flows/${flowId}`).set('Authorization', `Bearer ${deleterA.accessToken}`);
      expect(r2.status).toBe(404);
    });

    it('403 when caller lacks FLOW_DELETE', async () => {
      const createRes = await request(httpServer(app)).post(`/organizations/${orgAId}/flows`).set('Authorization', `Bearer ${editorA.accessToken}`).send({ name: 'delete-target-403' }).expect(201);

      const flowId: string = jsonBody<FlowBody>(createRes).flowId;

      const r = await request(httpServer(app)).delete(`/organizations/${orgAId}/flows/${flowId}`).set('Authorization', `Bearer ${viewerA.accessToken}`);
      expect(r.status).toBe(403);
    });

    it('after delete, GET /flows omits it', async () => {
      const createRes = await request(httpServer(app)).post(`/organizations/${orgAId}/flows`).set('Authorization', `Bearer ${deleterA.accessToken}`).send({ name: 'delete-target-list-check' }).expect(201);

      const flowId: string = jsonBody<FlowBody>(createRes).flowId;

      await request(httpServer(app)).delete(`/organizations/${orgAId}/flows/${flowId}`).set('Authorization', `Bearer ${deleterA.accessToken}`).expect(204);

      const listRes = await request(httpServer(app)).get(`/organizations/${orgAId}/flows`).set('Authorization', `Bearer ${deleterA.accessToken}`).expect(200);

      expect(jsonBody<FlowListBody>(listRes).items.map((f) => f.flowId)).not.toContain(flowId);
    });

    it('after delete, GET /flows/:id returns 404', async () => {
      const createRes = await request(httpServer(app)).post(`/organizations/${orgAId}/flows`).set('Authorization', `Bearer ${deleterA.accessToken}`).send({ name: 'delete-target-get-check' }).expect(201);

      const flowId: string = jsonBody<FlowBody>(createRes).flowId;

      await request(httpServer(app)).delete(`/organizations/${orgAId}/flows/${flowId}`).set('Authorization', `Bearer ${deleterA.accessToken}`).expect(204);

      const getRes = await request(httpServer(app)).get(`/organizations/${orgAId}/flows/${flowId}`).set('Authorization', `Bearer ${deleterA.accessToken}`);
      expect(getRes.status).toBe(404);
    });

    // Snapshot-view depends on the History tab in the Settings drawer being
    // viewable when a run's parent flow has been soft-deleted. Guard against
    // a future regression that JOINs flow_versions → flows with an implicit
    // `deletedAt IS NULL` filter.
    it('after delete, GET /flows/:id/versions still returns the version row', async () => {
      const createRes = await request(httpServer(app)).post(`/organizations/${orgAId}/flows`).set('Authorization', `Bearer ${deleterA.accessToken}`).send({ name: 'delete-target-versions-check' }).expect(201);

      const flowId: string = jsonBody<FlowBody>(createRes).flowId;

      await request(httpServer(app)).delete(`/organizations/${orgAId}/flows/${flowId}`).set('Authorization', `Bearer ${deleterA.accessToken}`).expect(204);

      const versionsRes = await request(httpServer(app)).get(`/organizations/${orgAId}/flows/${flowId}/versions`).set('Authorization', `Bearer ${deleterA.accessToken}`).expect(200);
      const versionsBody = jsonBody<VersionsBody>(versionsRes);
      expect(Array.isArray(versionsBody.items)).toBe(true);
      expect(versionsBody.items.length).toBeGreaterThan(0);
    });
  });
});
