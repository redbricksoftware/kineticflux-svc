import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { FlowVersion, PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import { AppModule } from '../../src/app.module.js';
import { prodValidationPipe } from '../helpers/validationPipe.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from '../helpers/authBootstrap.js';
import { seedOrgAndFlow, deleteSeededOrg } from '../helpers/seedFixtures.js';
import { jsonBody, httpServer } from '../helpers/http.js';

interface FlowBody {
  flowId: string;
  draftVersionId: string | null;
  publishedVersionId: string | null;
}

interface ConflictBody {
  code: string;
  currentVersionId: string;
  currentVersionNumber: number | null;
  updatedByUserId: string | null;
  updatedAt: string | null;
}

// `type: 'component'` + a real `componentId` is what validateGraphStructure
// accepts — a bare `genericNode` with empty data 422s before the concurrency
// check is ever reached, which is how this spec failed on its first real run.
const graphWith = (nodeId: string) => ({
  nodes: [{ id: nodeId, type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.http_request' } }],
  edges: [],
  viewport: { x: 0, y: 0, zoom: 1 },
});

/**
 * W9.4 / WEB-BUG-004 — optimistic-concurrency enforcement on the flow-save PATCH.
 *
 * The headline test is a genuine race: two PATCHes fired together, both carrying
 * the SAME token read from one prior GET. It is race-shaped rather than
 * sequential-with-a-hand-fed-stale-token because FlowService.update() opens a
 * transaction and takes a pessimistic_write lock on the flows row — the second
 * transaction blocks on SELECT … FOR UPDATE until the first commits, then reads
 * the draftVersionId the first one just moved and rejects. The database resolves
 * the race; this test does not stage it.
 */
describe('Flow save optimistic locking (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;

  let orgId: string;
  let editor: BootstrappedUser;
  let otherEditor: BootstrappedUser;

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();

    app = module.createNestApplication();
    app.useGlobalPipes(prodValidationPipe());
    await app.init();

    ds = module.get(DataSource);
    jwt = module.get(JwtService);

    const fixture = await seedOrgAndFlow(ds);
    orgId = fixture.org.organizationId;

    editor = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_READ], RoleENUM.ADMIN);
    otherEditor = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_READ], RoleENUM.ADMIN);
  });

  afterAll(async () => {
    await deleteSeededOrg(ds, orgId);
    await deleteBootstrappedUser(ds, editor);
    await deleteBootstrappedUser(ds, otherEditor);
    await app.close();
  });

  /** Creates a flow and returns its id plus its current version token. */
  async function createFlow(name: string): Promise<{ flowId: string; token: string }> {
    const created = await request(httpServer(app)).post(`/organizations/${orgId}/flows`).set('Authorization', `Bearer ${editor.accessToken}`).send({ name }).expect(201);
    const flowId = jsonBody<FlowBody>(created).flowId;
    return { flowId, token: await readToken(flowId) };
  }

  /** Reads the flow's current token exactly as the editor does: draft, else published. */
  async function readToken(flowId: string): Promise<string> {
    const res = await request(httpServer(app)).get(`/organizations/${orgId}/flows/${flowId}`).set('Authorization', `Bearer ${editor.accessToken}`).expect(200);
    const body = jsonBody<FlowBody>(res);
    const token = body.draftVersionId ?? body.publishedVersionId;
    expect(token).toBeTruthy();
    return token!;
  }

  const countVersions = (flowId: string): Promise<number> => ds.getRepository(FlowVersion).count({ where: { flowId } });

  // ───────────────────────────────────────────────────────────────────────────
  // The acceptance test
  // ───────────────────────────────────────────────────────────────────────────

  it('two concurrent PATCHes with the same token: one commits, the other gets 409', async () => {
    const { flowId, token } = await createFlow('Race Flow');
    const before = await countVersions(flowId);

    // Both requests carry the SAME token — neither knows about the other. Fired
    // together; the pessimistic_write lock inside update() serializes them.
    const [a, b] = await Promise.all([
      request(httpServer(app))
        .patch(`/organizations/${orgId}/flows/${flowId}`)
        .set('Authorization', `Bearer ${editor.accessToken}`)
        .send({ data: graphWith('from-a'), expectedVersionId: token }),
      request(httpServer(app))
        .patch(`/organizations/${orgId}/flows/${flowId}`)
        .set('Authorization', `Bearer ${otherEditor.accessToken}`)
        .send({ data: graphWith('from-b'), expectedVersionId: token }),
    ]);

    const statuses = [a.status, b.status].sort((x, y) => x - y);
    expect(statuses).toEqual([200, 409]);

    // Exactly one save was durable — the loser must not have written a version.
    expect(await countVersions(flowId)).toBe(before + 1);

    const loser = a.status === 409 ? a : b;
    expect(jsonBody<ConflictBody>(loser).code).toBe('FLOW_VERSION_STALE');
  });

  it('the 409 carries enough for the client to recover without a second call', async () => {
    const { flowId, token } = await createFlow('Payload Flow');

    // Another editor saves, moving the pointer out from under `token`.
    await request(httpServer(app))
      .patch(`/organizations/${orgId}/flows/${flowId}`)
      .set('Authorization', `Bearer ${otherEditor.accessToken}`)
      .send({ data: graphWith('theirs') })
      .expect(200);

    const res = await request(httpServer(app))
      .patch(`/organizations/${orgId}/flows/${flowId}`)
      .set('Authorization', `Bearer ${editor.accessToken}`)
      .send({ data: graphWith('mine'), expectedVersionId: token })
      .expect(409);

    const body = jsonBody<ConflictBody>(res);
    expect(body.code).toBe('FLOW_VERSION_STALE');
    expect(body.currentVersionId).toBe(await readToken(flowId));
    expect(body.currentVersionId).not.toBe(token);
    expect(body.currentVersionNumber).toEqual(expect.any(Number));
    expect(body.updatedByUserId).toBe(otherEditor.user.userId);
    expect(body.updatedAt).toEqual(expect.any(String));
  });

  it('re-sending with the token from the 409 succeeds (the overwrite path)', async () => {
    const { flowId, token } = await createFlow('Overwrite Flow');

    await request(httpServer(app))
      .patch(`/organizations/${orgId}/flows/${flowId}`)
      .set('Authorization', `Bearer ${otherEditor.accessToken}`)
      .send({ data: graphWith('theirs') })
      .expect(200);

    const conflict = await request(httpServer(app))
      .patch(`/organizations/${orgId}/flows/${flowId}`)
      .set('Authorization', `Bearer ${editor.accessToken}`)
      .send({ data: graphWith('mine'), expectedVersionId: token })
      .expect(409);

    // This is exactly what the conflict dialog's "Overwrite their version" does.
    await request(httpServer(app))
      .patch(`/organizations/${orgId}/flows/${flowId}`)
      .set('Authorization', `Bearer ${editor.accessToken}`)
      .send({ data: graphWith('mine'), expectedVersionId: jsonBody<ConflictBody>(conflict).currentVersionId })
      .expect(200);
  });

  // ───────────────────────────────────────────────────────────────────────────
  // Negative controls — these must keep passing or the feature is a brick
  // ───────────────────────────────────────────────────────────────────────────

  it('NEGATIVE CONTROL: a save with the correct token succeeds', async () => {
    const { flowId, token } = await createFlow('Correct Token Flow');

    await request(httpServer(app))
      .patch(`/organizations/${orgId}/flows/${flowId}`)
      .set('Authorization', `Bearer ${editor.accessToken}`)
      .send({ data: graphWith('n1'), expectedVersionId: token })
      .expect(200);
  });

  it('NEGATIVE CONTROL: a second save using the token from the first RESPONSE succeeds (no refetch)', async () => {
    // The editor advances its token from the PATCH response rather than
    // refetching — refetching is what would trip the canvas reseed effect.
    const { flowId, token } = await createFlow('Chained Save Flow');

    const first = await request(httpServer(app))
      .patch(`/organizations/${orgId}/flows/${flowId}`)
      .set('Authorization', `Bearer ${editor.accessToken}`)
      .send({ data: graphWith('n1'), expectedVersionId: token })
      .expect(200);

    const next = jsonBody<FlowBody>(first).draftVersionId;
    expect(next).toBeTruthy();
    expect(next).not.toBe(token);

    await request(httpServer(app))
      .patch(`/organizations/${orgId}/flows/${flowId}`)
      .set('Authorization', `Bearer ${editor.accessToken}`)
      .send({ data: graphWith('n2'), expectedVersionId: next! })
      .expect(200);
  });

  it('NEGATIVE CONTROL: a save with NO token succeeds (Assist / programmatic path)', async () => {
    const { flowId } = await createFlow('No Token Flow');

    await request(httpServer(app))
      .patch(`/organizations/${orgId}/flows/${flowId}`)
      .set('Authorization', `Bearer ${editor.accessToken}`)
      .send({ data: graphWith('n1') })
      .expect(200);
  });

  it('NEGATIVE CONTROL: a scalar-only patch with a STALE token succeeds', async () => {
    // The check is gated on `data`. A rename must never be rejected because the
    // graph moved — nobody races over the name field.
    const { flowId, token } = await createFlow('Scalar Flow');

    await request(httpServer(app))
      .patch(`/organizations/${orgId}/flows/${flowId}`)
      .set('Authorization', `Bearer ${otherEditor.accessToken}`)
      .send({ data: graphWith('theirs') })
      .expect(200);

    await request(httpServer(app)).patch(`/organizations/${orgId}/flows/${flowId}`).set('Authorization', `Bearer ${editor.accessToken}`).send({ name: 'Renamed Anyway', expectedVersionId: token }).expect(200);
  });

  it('rejects a malformed token at the DTO boundary (400, not 409)', async () => {
    const { flowId } = await createFlow('Malformed Token Flow');

    await request(httpServer(app))
      .patch(`/organizations/${orgId}/flows/${flowId}`)
      .set('Authorization', `Bearer ${editor.accessToken}`)
      .send({ data: graphWith('n1'), expectedVersionId: 'not-a-uuid' })
      .expect(400);
  });
});
