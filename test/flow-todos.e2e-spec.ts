import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { Flow, FlowTodoItem, FlowTodoKindENUM, PermissionENUM } from '@kineticflux/shared-dto';
import type { FlowTodoItemRead } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { seedOrgAndFlow, deleteSeededOrg } from './helpers/seedFixtures.js';
import { httpServer } from './helpers/http.js';

/**
 * Flow Todos & Ideas e2e.
 * 1. RBAC: FLOW_READ-only user GETs 200 but 403s on POST/PATCH/DELETE
 * 2. Happy path: create → list order → complete (attribution) → uncomplete (re-append) → delete
 * 3. Attribution: completing user ≠ authoring user — completedByUserId must be the ACTOR, not createdByUserId
 * 4. Cross-org isolation: orgB path + orgA flow → 404 on every route
 * 5. Validation: empty/oversized/whitespace text, unknown field, bad enum → 400 (create + patch)
 * 6. Cap: 200 pre-seeded rows → POST 422
 * 7. Cascade: deleting the flow removes its items
 */
describe('Flow Todos & Ideas (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;

  let orgAId: string;
  let flowAId: string;
  let orgBId: string;
  let flowBId: string;
  let editorA: BootstrappedUser; // FLOW_READ + FLOW_EDIT
  let readerA: BootstrappedUser; // FLOW_READ only
  let editorA2: BootstrappedUser; // second FLOW_EDIT user in orgA — attribution test needs a distinct actor
  let editorB: BootstrappedUser;

  const base = (orgId: string, flowId: string) => `/organizations/${orgId}/flows/${flowId}/todos`;
  const auth = (u: BootstrappedUser) => ({ Authorization: `Bearer ${u.accessToken}` });

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    ds = app.get(DataSource);
    jwt = app.get(JwtService);

    const a = await seedOrgAndFlow(ds);
    orgAId = a.org.organizationId;
    flowAId = a.flow.flowId;
    const b = await seedOrgAndFlow(ds);
    orgBId = b.org.organizationId;
    flowBId = b.flow.flowId;

    editorA = await bootstrapTestUser(ds, orgAId, jwt, [PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT]);
    readerA = await bootstrapTestUser(ds, orgAId, jwt, [PermissionENUM.FLOW_READ]);
    editorA2 = await bootstrapTestUser(ds, orgAId, jwt, [PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT]);
    editorB = await bootstrapTestUser(ds, orgBId, jwt, [PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT]);
  });

  afterAll(async () => {
    await ds.getRepository(FlowTodoItem).delete({ organizationId: orgAId });
    await ds.getRepository(FlowTodoItem).delete({ organizationId: orgBId });
    await deleteBootstrappedUser(ds, editorA);
    await deleteBootstrappedUser(ds, readerA);
    await deleteBootstrappedUser(ds, editorA2);
    await deleteBootstrappedUser(ds, editorB);
    await deleteSeededOrg(ds, orgAId);
    await deleteSeededOrg(ds, orgBId);
    await app.close();
  });

  it('RBAC: reader GETs 200, 403s on mutations', async () => {
    await request(httpServer(app)).get(base(orgAId, flowAId)).set(auth(readerA)).expect(200);
    await request(httpServer(app)).post(base(orgAId, flowAId)).set(auth(readerA)).send({ text: 'x', kind: FlowTodoKindENUM.TODO }).expect(403);
    const fakeId = '018f1a2b-3c4d-7e5f-8a9b-0c1d2e3f4a5b';
    await request(httpServer(app))
      .patch(`${base(orgAId, flowAId)}/${fakeId}`)
      .set(auth(readerA))
      .send({ completed: true })
      .expect(403);
    await request(httpServer(app))
      .delete(`${base(orgAId, flowAId)}/${fakeId}`)
      .set(auth(readerA))
      .expect(403);
  });

  it('happy path: create, order, complete with attribution, uncomplete re-appends, delete', async () => {
    const first = (await request(httpServer(app)).post(base(orgAId, flowAId)).set(auth(editorA)).send({ text: 'wire the trigger', kind: FlowTodoKindENUM.TODO }).expect(201)).body as FlowTodoItemRead;
    expect(first.sortOrder).toBe(1000);
    expect(first.createdByName).toBe(editorA.user.name);
    expect(first.completedAt).toBeNull();

    const second = (await request(httpServer(app)).post(base(orgAId, flowAId)).set(auth(editorA)).send({ text: 'branch on deal size', kind: FlowTodoKindENUM.IDEA }).expect(201)).body as FlowTodoItemRead;
    expect(second.sortOrder).toBe(2000);

    // complete the FIRST item → it sinks below the still-open second item
    const done = (
      await request(httpServer(app))
        .patch(`${base(orgAId, flowAId)}/${first.flowTodoItemId}`)
        .set(auth(editorA))
        .send({ completed: true })
        .expect(200)
    ).body as FlowTodoItemRead;
    expect(done.completedAt).not.toBeNull();
    expect(done.completedByUserId).toBe(editorA.user.userId);
    expect(done.completedByName).toBe(editorA.user.name);

    const list = (await request(httpServer(app)).get(base(orgAId, flowAId)).set(auth(readerA)).expect(200)).body as FlowTodoItemRead[];
    expect(list.map((i) => i.flowTodoItemId)).toEqual([second.flowTodoItemId, first.flowTodoItemId]);

    // uncomplete → re-appends AFTER the open second item
    const reopened = (
      await request(httpServer(app))
        .patch(`${base(orgAId, flowAId)}/${first.flowTodoItemId}`)
        .set(auth(editorA))
        .send({ completed: false })
        .expect(200)
    ).body as FlowTodoItemRead;
    expect(reopened.completedAt).toBeNull();
    expect(reopened.completedByUserId).toBeNull();
    expect(reopened.sortOrder).toBeGreaterThan(second.sortOrder);

    // text + kind edit
    const edited = (
      await request(httpServer(app))
        .patch(`${base(orgAId, flowAId)}/${first.flowTodoItemId}`)
        .set(auth(editorA))
        .send({ text: 'wire the SFDC trigger', kind: FlowTodoKindENUM.IDEA })
        .expect(200)
    ).body as FlowTodoItemRead;
    expect(edited.text).toBe('wire the SFDC trigger');
    expect(edited.kind).toBe(FlowTodoKindENUM.IDEA);

    await request(httpServer(app))
      .delete(`${base(orgAId, flowAId)}/${first.flowTodoItemId}`)
      .set(auth(editorA))
      .expect(204);
    await request(httpServer(app))
      .delete(`${base(orgAId, flowAId)}/${second.flowTodoItemId}`)
      .set(auth(editorA))
      .expect(204);
    const empty = (await request(httpServer(app)).get(base(orgAId, flowAId)).set(auth(editorA)).expect(200)).body as FlowTodoItemRead[];
    expect(empty).toEqual([]);
  });

  it('attribution: completing user is the ACTOR, not the author', async () => {
    // editorA authors the item; editorA2 (a distinct FLOW_EDIT user in the
    // same org) completes it. A bug that attributes completion to
    // createdByUserId instead of the acting user's id would pass the happy
    // path above (same user authors and completes there) but must fail here.
    const item = (await request(httpServer(app)).post(base(orgAId, flowAId)).set(auth(editorA)).send({ text: 'authored by A, completed by A2', kind: FlowTodoKindENUM.TODO }).expect(201)).body as FlowTodoItemRead;
    expect(item.createdByUserId).toBe(editorA.user.userId);

    const completed = (
      await request(httpServer(app))
        .patch(`${base(orgAId, flowAId)}/${item.flowTodoItemId}`)
        .set(auth(editorA2))
        .send({ completed: true })
        .expect(200)
    ).body as FlowTodoItemRead;
    expect(completed.completedByUserId).toBe(editorA2.user.userId);
    expect(completed.completedByName).toBe(editorA2.user.name);
    expect(completed.createdByUserId).toBe(editorA.user.userId);
    expect(completed.createdByName).toBe(editorA.user.name);

    await request(httpServer(app))
      .delete(`${base(orgAId, flowAId)}/${item.flowTodoItemId}`)
      .set(auth(editorA))
      .expect(204);
  });

  it('cross-org isolation: orgB path with orgA flow → 404 everywhere', async () => {
    const item = (await request(httpServer(app)).post(base(orgAId, flowAId)).set(auth(editorA)).send({ text: 'org A item', kind: FlowTodoKindENUM.TODO }).expect(201)).body as FlowTodoItemRead;

    await request(httpServer(app)).get(base(orgBId, flowAId)).set(auth(editorB)).expect(404);
    await request(httpServer(app)).post(base(orgBId, flowAId)).set(auth(editorB)).send({ text: 'x', kind: FlowTodoKindENUM.TODO }).expect(404);
    await request(httpServer(app))
      .patch(`${base(orgBId, flowBId)}/${item.flowTodoItemId}`)
      .set(auth(editorB))
      .send({ completed: true })
      .expect(404);
    await request(httpServer(app))
      .delete(`${base(orgBId, flowBId)}/${item.flowTodoItemId}`)
      .set(auth(editorB))
      .expect(404);

    await request(httpServer(app))
      .delete(`${base(orgAId, flowAId)}/${item.flowTodoItemId}`)
      .set(auth(editorA))
      .expect(204);
  });

  it('validation: empty text, whitespace text, >500 chars, unknown field, bad kind → 400 (create + patch)', async () => {
    await request(httpServer(app)).post(base(orgAId, flowAId)).set(auth(editorA)).send({ text: '', kind: FlowTodoKindENUM.TODO }).expect(400);
    await request(httpServer(app)).post(base(orgAId, flowAId)).set(auth(editorA)).send({ text: '   ', kind: FlowTodoKindENUM.TODO }).expect(400);
    await request(httpServer(app))
      .post(base(orgAId, flowAId))
      .set(auth(editorA))
      .send({ text: 'x'.repeat(501), kind: FlowTodoKindENUM.TODO })
      .expect(400);
    await request(httpServer(app)).post(base(orgAId, flowAId)).set(auth(editorA)).send({ text: 'x', kind: FlowTodoKindENUM.TODO, completedAt: new Date().toISOString() }).expect(400);
    await request(httpServer(app)).post(base(orgAId, flowAId)).set(auth(editorA)).send({ text: 'x', kind: 'BOGUS' }).expect(400);

    // Same validation rules apply on PATCH.
    const seed = (await request(httpServer(app)).post(base(orgAId, flowAId)).set(auth(editorA)).send({ text: 'seed for patch validation', kind: FlowTodoKindENUM.TODO }).expect(201)).body as FlowTodoItemRead;
    await request(httpServer(app))
      .patch(`${base(orgAId, flowAId)}/${seed.flowTodoItemId}`)
      .set(auth(editorA))
      .send({ text: 'x'.repeat(501) })
      .expect(400);
    await request(httpServer(app))
      .patch(`${base(orgAId, flowAId)}/${seed.flowTodoItemId}`)
      .set(auth(editorA))
      .send({ kind: 'BOGUS' })
      .expect(400);
    await request(httpServer(app))
      .delete(`${base(orgAId, flowAId)}/${seed.flowTodoItemId}`)
      .set(auth(editorA))
      .expect(204);
  });

  it('cap: POST 422 once the flow holds 200 items', async () => {
    const c = await seedOrgAndFlow(ds);
    const editorC = await bootstrapTestUser(ds, c.org.organizationId, jwt, [PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT]);
    const repo = ds.getRepository(FlowTodoItem);
    await repo.save(
      Array.from({ length: 200 }, (_, n) =>
        repo.create({
          organizationId: c.org.organizationId,
          flowId: c.flow.flowId,
          text: `seed ${n}`,
          kind: FlowTodoKindENUM.TODO,
          sortOrder: (n + 1) * 1000,
          completedAt: null,
          completedByUserId: null,
          createdByUserId: editorC.user.userId,
        }),
      ),
      { chunk: 50 },
    );
    await request(httpServer(app)).post(base(c.org.organizationId, c.flow.flowId)).set(auth(editorC)).send({ text: 'one too many', kind: FlowTodoKindENUM.TODO }).expect(422);

    await repo.delete({ organizationId: c.org.organizationId });
    await deleteBootstrappedUser(ds, editorC);
    await deleteSeededOrg(ds, c.org.organizationId);
  });

  it('cascade: deleting the flow removes its items', async () => {
    const d = await seedOrgAndFlow(ds);
    const editorD = await bootstrapTestUser(ds, d.org.organizationId, jwt, [PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT]);
    await request(httpServer(app)).post(base(d.org.organizationId, d.flow.flowId)).set(auth(editorD)).send({ text: 'doomed', kind: FlowTodoKindENUM.TODO }).expect(201);

    await ds.getRepository(Flow).delete({ flowId: d.flow.flowId, organizationId: d.org.organizationId });
    const remaining = await ds.getRepository(FlowTodoItem).count({ where: { organizationId: d.org.organizationId } });
    expect(remaining).toBe(0);

    await deleteBootstrappedUser(ds, editorD);
    await deleteSeededOrg(ds, d.org.organizationId);
  });
});
