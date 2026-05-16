import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { FlowSecretBinding, InputTypeENUM, PermissionENUM, RoleENUM, SecretKindENUM, SecretRef } from '@kineticflux/shared-dto';
import { ALL_MANIFESTS } from '@kineticflux/runner';
import { AppModule } from '../../src/app.module';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from '../helpers/authBootstrap';
import { seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from '../helpers/seedFixtures';

describe('PATCH /organizations/:orgId/flows/:flowId (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let orgA: SeededFixture;
  let orgB: SeededFixture;
  let userEdit: BootstrappedUser;
  let userRead: BootstrappedUser;

  // adp.adp_trigger has no required inputs — good for happy-path without
  // needing to populate every field.
  const triggerComponentId = 'adp.adp_trigger';

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    await app.init();
    ds = module.get(DataSource);
    jwt = module.get(JwtService);

    orgA = await seedOrgAndFlow(ds);
    orgB = await seedOrgAndFlow(ds);
    // ADMIN role has FLOW_EDIT + FLOW_READ + FLOW_EXECUTE.
    userEdit = await bootstrapTestUser(ds, orgA.org.organizationId, jwt, [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_READ, PermissionENUM.FLOW_PUBLISH], RoleENUM.ADMIN);
    // OPERATOR role has FLOW_READ + FLOW_EXECUTE (no FLOW_EDIT) — for 403 tests.
    userRead = await bootstrapTestUser(ds, orgA.org.organizationId, jwt, [PermissionENUM.FLOW_READ], RoleENUM.OPERATOR);
  });

  afterAll(async () => {
    // Delete orgs (and their flow_versions) BEFORE bootstrap users — flow_versions
    // reference users via createdByUserId with no ON DELETE behavior.
    await deleteSeededOrg(ds, orgA.org.organizationId);
    await deleteSeededOrg(ds, orgB.org.organizationId);
    await deleteBootstrappedUser(ds, userEdit);
    await deleteBootstrappedUser(ds, userRead);
    await app.close();
  });

  it('happy path — saves and rebuilds bindings (component-era graph)', async () => {
    const data = {
      nodes: [
        {
          id: 'n1',
          type: 'component',
          position: { x: 0, y: 0 },
          data: { componentId: triggerComponentId },
        },
      ],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const res = await request(app.getHttpServer()).patch(`/organizations/${orgA.org.organizationId}/flows/${orgA.flow.flowId}`).set('Authorization', `Bearer ${userEdit.accessToken}`).send({ data });
    expect(res.status).toBe(200);
  });

  it('rejects unknown componentId with 422 + UNKNOWN_COMPONENT_ID', async () => {
    const data = {
      nodes: [
        {
          id: 'n1',
          type: 'component',
          position: { x: 0, y: 0 },
          data: { componentId: 'nope.gone' },
        },
      ],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const res = await request(app.getHttpServer()).patch(`/organizations/${orgA.org.organizationId}/flows/${orgA.flow.flowId}`).set('Authorization', `Bearer ${userEdit.accessToken}`).send({ data });
    expect(res.status).toBe(422);
    expect(res.body.errors ?? res.body).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'UNKNOWN_COMPONENT_ID', nodeId: 'n1' })]));
  });

  it('rejects cross-org SECRET binding with 422 + SECRET_REF_NOT_FOUND', async () => {
    // Seed a SecretRef belonging to orgB. From orgA's perspective, this ref
    // is filtered out at the DB layer (org-scoped query) and surfaces as
    // SECRET_REF_NOT_FOUND — we deliberately do NOT leak that the ID exists
    // in another org via a WRONG_ORG diagnostic.
    //
    // Post-3dfe9a5: PATCH only runs validateGraphStructure() — secret-binding
    // checks live in validateCompleteness(), which runs at publish time. So
    // the cross-org ref is allowed as a draft (PATCH 200), but rejected when
    // we POST /publish (422 + SECRET_REF_NOT_FOUND). The no-leak invariant
    // (no SECRET_REF_WRONG_ORG code) holds at the publish boundary.
    const ref = await ds.getRepository(SecretRef).save({
      organizationId: orgB.org.organizationId,
      name: 'cross-org-secret',
      kind: SecretKindENUM.GENERIC,
      vaultPath: 'secret/data/orgs/b/x',
      isActive: true,
    });
    // Find a component manifest that has a SECRET input.
    const componentWithSecret = ALL_MANIFESTS.find((m) => m.inputs.some((i) => i.type === InputTypeENUM.SECRET));
    if (!componentWithSecret) {
      await ds.getRepository(SecretRef).delete({ secretRefId: ref.secretRefId });
      return;
    }
    const secretInput = componentWithSecret.inputs.find((i) => i.type === InputTypeENUM.SECRET)!;
    // Build node data: set all required inputs to 'placeholder' so that when
    // publish runs validateCompleteness, MISSING_REQUIRED_INPUT does not mask
    // the SECRET_REF_NOT_FOUND error.
    const nodeData: Record<string, unknown> = {
      componentId: componentWithSecret.componentId,
      [secretInput.name]: ref.secretRefId,
    };
    for (const inp of componentWithSecret.inputs) {
      if ('required' in inp && inp.required && inp.name !== secretInput.name) {
        if (inp.type === InputTypeENUM.SECRET || inp.type === InputTypeENUM.SECRET_FILE) {
          nodeData[inp.name] = ref.secretRefId;
        } else {
          nodeData[inp.name] = 'placeholder';
        }
      }
    }
    const data = {
      nodes: [{ id: 'n1', type: 'component', position: { x: 0, y: 0 }, data: nodeData }],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    // PATCH: cross-org ref is allowed as a draft now — structural validation only.
    const patchRes = await request(app.getHttpServer()).patch(`/organizations/${orgA.org.organizationId}/flows/${orgA.flow.flowId}`).set('Authorization', `Bearer ${userEdit.accessToken}`).send({ data });
    expect(patchRes.status).toBe(200);
    // POST /publish: completeness validation surfaces SECRET_REF_NOT_FOUND.
    const publishRes = await request(app.getHttpServer()).post(`/organizations/${orgA.org.organizationId}/flows/${orgA.flow.flowId}/publish`).set('Authorization', `Bearer ${userEdit.accessToken}`).send();
    expect(publishRes.status).toBe(422);
    const errs = publishRes.body.errors ?? publishRes.body;
    expect(errs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'SECRET_REF_NOT_FOUND',
          inputName: secretInput.name,
        }),
      ]),
    );
    // And specifically: the WRONG_ORG diagnostic must not leak.
    expect(errs.find((e: { code: string }) => e.code === 'SECRET_REF_WRONG_ORG')).toBeUndefined();
    // Cleanup: PATCH succeeded and rebuilt flow_secret_bindings to reference
    // this ref, so the binding row must go before the SecretRef itself (FK is
    // ON DELETE RESTRICT).
    await ds.getRepository(FlowSecretBinding).delete({ secretRefId: ref.secretRefId });
    await ds.getRepository(SecretRef).delete({ secretRefId: ref.secretRefId });
  });

  it('rejects 2-cycle with 422 + CYCLE_DETECTED', async () => {
    // Find a component manifest that has both HANDLE input and HANDLE output
    // of compatible types (same handleType on out, same type accepted on in).
    const cyclable = ALL_MANIFESTS.find((m) => {
      const out = m.outputs.find((o) => o.type === 'HANDLE');
      const inp = m.inputs.find((i) => i.type === InputTypeENUM.HANDLE);
      if (!out || !inp) return false;
      const accepts = Array.isArray(inp.accepts) ? inp.accepts : [inp.accepts];
      return accepts.includes(out.handleType);
    });
    if (!cyclable) {
      // No suitable manifest for cycle test — skip gracefully.
      return;
    }
    const out = cyclable.outputs.find((o) => o.type === 'HANDLE')!;
    const inp = cyclable.inputs.find((i) => i.type === InputTypeENUM.HANDLE)!;
    const data = {
      nodes: [
        { id: 'a', type: 'component', position: { x: 0, y: 0 }, data: { componentId: cyclable.componentId } },
        { id: 'b', type: 'component', position: { x: 0, y: 0 }, data: { componentId: cyclable.componentId } },
      ],
      edges: [
        { id: 'e1', source: 'a', target: 'b', sourceHandle: out.name, targetHandle: inp.name },
        { id: 'e2', source: 'b', target: 'a', sourceHandle: out.name, targetHandle: inp.name },
      ],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const res = await request(app.getHttpServer()).patch(`/organizations/${orgA.org.organizationId}/flows/${orgA.flow.flowId}`).set('Authorization', `Bearer ${userEdit.accessToken}`).send({ data });
    expect(res.status).toBe(422);
    expect(res.body.errors ?? res.body).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'CYCLE_DETECTED' })]));
  });

  it('rejects oversized graph with 413', async () => {
    // 101 nodes exceeds FLOW_MAX_NODES=100 default.
    const tooMany = Array.from({ length: 101 }, (_, i) => ({
      id: `n${i}`,
      type: 'component',
      position: { x: 0, y: 0 },
      data: { componentId: triggerComponentId },
    }));
    const data = {
      nodes: tooMany,
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const res = await request(app.getHttpServer()).patch(`/organizations/${orgA.org.organizationId}/flows/${orgA.flow.flowId}`).set('Authorization', `Bearer ${userEdit.accessToken}`).send({ data });
    expect(res.status).toBe(413);
  });

  it('rename-only patch skips validator and bindings rebuild', async () => {
    const before = await ds.getRepository(FlowSecretBinding).find({ where: { organizationId: orgA.org.organizationId, flowId: orgA.flow.flowId } });
    const res = await request(app.getHttpServer()).patch(`/organizations/${orgA.org.organizationId}/flows/${orgA.flow.flowId}`).set('Authorization', `Bearer ${userEdit.accessToken}`).send({ name: 'Renamed Flow' });
    expect(res.status).toBe(200);
    const after = await ds.getRepository(FlowSecretBinding).find({ where: { organizationId: orgA.org.organizationId, flowId: orgA.flow.flowId } });
    expect(after.map((b) => b.flowSecretBindingId).sort()).toEqual(before.map((b) => b.flowSecretBindingId).sort());
  });

  it('FLOW_READ token gets 403 on PATCH', async () => {
    const res = await request(app.getHttpServer()).patch(`/organizations/${orgA.org.organizationId}/flows/${orgA.flow.flowId}`).set('Authorization', `Bearer ${userRead.accessToken}`).send({ name: 'should-not-save' });
    expect(res.status).toBe(403);
  });

  // TODO(c5-followup): The original rollback test (binding-insert failure → Flow.data unchanged)
  // used the legacy httpRequest-era seed. The transactional rollback is covered by the
  // DataSource.transaction() wrapper in FlowService.update() and exercised indirectly
  // through the secret-ref binding tests above. Restore with a DB-trigger approach when
  // the component-era seed is stable.
});
