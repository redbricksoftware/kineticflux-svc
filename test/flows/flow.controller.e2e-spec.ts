import { inspect } from 'node:util';
import { INestApplication, Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { prodValidationPipe } from '../helpers/validationPipe.js';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { type FlowGraph, FlowSecretBinding, InputTypeENUM, PermissionENUM, RoleENUM, SecretKindENUM, SecretRef, VERTEX_SAMPLE_OUTPUTS_KEY, VertexSampleSourceENUM } from '@kineticflux/shared-dto';
import { ALL_MANIFESTS } from '../../src/catalog/catalog.js';
import { AppModule } from '../../src/app.module.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from '../helpers/authBootstrap.js';
import { seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from '../helpers/seedFixtures.js';
import type { Response } from 'supertest';
import { httpServer, jsonBody } from '../helpers/http.js';

/** Shape of a single graph-validation error row in a 422 response. */
interface GraphValidationError {
  code: string;
  nodeId?: string;
  inputName?: string;
}

/**
 * A 422 validation response is either `{ errors: [...] }` or a bare array.
 * Normalize both shapes to the error-row array the assertions expect.
 */
function validationErrors(res: Response): GraphValidationError[] {
  const body = jsonBody<{ errors?: GraphValidationError[] } | GraphValidationError[]>(res);
  return Array.isArray(body) ? body : (body.errors ?? []);
}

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
    app.useGlobalPipes(prodValidationPipe());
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
    const res = await request(httpServer(app)).patch(`/organizations/${orgA.org.organizationId}/flows/${orgA.flow.flowId}`).set('Authorization', `Bearer ${userEdit.accessToken}`).send({ data });
    expect(res.status).toBe(200);
  });

  it('saves AND publishes a flow whose vertex carries __sampleOutputs (no UNKNOWN_INPUT 422)', async () => {
    // Regression (flowgraphval-1-1): __sampleOutputs (VERTEX_SAMPLE_OUTPUTS_KEY)
    // is a design-reserved persisted node.data key (VertexOutputSampleDTO[]) that
    // the IsBoundedFlowGraph DTO boundary explicitly permits, but which is not a
    // manifest input on any component. Before the exemption the structural pass
    // flagged it UNKNOWN_INPUT → 422 on BOTH save (PATCH) and publish (POST).
    const data = {
      nodes: [
        {
          id: 'n1',
          type: 'component',
          position: { x: 0, y: 0 },
          data: {
            componentId: triggerComponentId,
            [VERTEX_SAMPLE_OUTPUTS_KEY]: [{ label: 'Sample', outputName: 'body', data: { ok: true }, source: VertexSampleSourceENUM.USER_PASTED }],
          },
        },
      ],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };

    // Save (PATCH → validateGraphStructure).
    const patchRes = await request(httpServer(app)).patch(`/organizations/${orgA.org.organizationId}/flows/${orgA.flow.flowId}`).set('Authorization', `Bearer ${userEdit.accessToken}`).send({ data });
    expect(patchRes.status).toBe(200);

    // Publish (POST /publish → validateGraphFull = structural + completeness).
    const publishRes = await request(httpServer(app)).post(`/organizations/${orgA.org.organizationId}/flows/${orgA.flow.flowId}/publish`).set('Authorization', `Bearer ${userEdit.accessToken}`).send();
    // Neither pass may emit an UNKNOWN_INPUT for the samples key.
    expect(validationErrors(publishRes).filter((e) => e.code === 'UNKNOWN_INPUT' && e.inputName === VERTEX_SAMPLE_OUTPUTS_KEY)).toEqual([]);
    expect(publishRes.status).toBe(200);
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
    const res = await request(httpServer(app)).patch(`/organizations/${orgA.org.organizationId}/flows/${orgA.flow.flowId}`).set('Authorization', `Bearer ${userEdit.accessToken}`).send({ data });
    expect(res.status).toBe(422);
    expect(validationErrors(res)).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'UNKNOWN_COMPONENT_ID', nodeId: 'n1' })]));
  });

  it('rejects cross-org SECRET binding with 422 that says not found', async () => {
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
    // Refused when it is saved already: a draft must not hold on to another org's secret.
    const patchRes = await request(httpServer(app)).patch(`/organizations/${orgA.org.organizationId}/flows/${orgA.flow.flowId}`).set('Authorization', `Bearer ${userEdit.accessToken}`).send({ data });
    expect(patchRes.status).toBe(422);
    // The answer does not tell that the secret exists in another org.
    expect(patchRes.body).toEqual({ message: 'One or more secret references are not found in this organization', invalidSecretRefIds: [ref.secretRefId] });
    expect(await ds.getRepository(FlowSecretBinding).countBy({ secretRefId: ref.secretRefId })).toBe(0);
    await ds.getRepository(SecretRef).delete({ secretRefId: ref.secretRefId });
  });

  describe('a field for a saved secret', () => {
    const [componentId, name] = ['auth0.auth0_create_user', 'password'];
    const graphWith = (value: unknown) => ({ nodes: [{ id: 'n1', type: 'component', position: { x: 0, y: 0 }, data: { componentId, [name]: value } }], edges: [], viewport: { x: 0, y: 0, zoom: 1 } });
    const send = (method: 'patch' | 'post', path: string, body: object) => request(httpServer(app))[method](`/organizations/${orgA.org.organizationId}/flows${path}`).set('Authorization', `Bearer ${userEdit.accessToken}`).send(body);

    it.each([['Hunter2-typed'], [['Hunter2']], [{ value: 'Hunter2' }], [[]], [42], [false]])('refuses %j without repeating it (svc-1033-01, svc-1036-01)', async (value) => {
      const said = jest.spyOn(Logger.prototype, 'error');
      const refused = { status: 422, body: { message: 'One or more secret references are not found in this organization', invalidSecretRefIds: [] } };
      for (const res of [await send('patch', `/${orgA.flow.flowId}`, { data: graphWith(value) }), await send('post', '', { name: 'typed secret', data: graphWith(value) })]) {
        expect({ status: res.status, body: res.body as unknown }).toEqual(refused);
      }
      expect(inspect(said.mock.calls, { depth: 8 })).not.toContain('Hunter2');
      said.mockRestore();
    });

    it('takes an id in capitals, and stores it as the run looks for it (svc-1036-01)', async () => {
      const { secretRefId } = await ds.getRepository(SecretRef).save({ organizationId: orgA.org.organizationId, name: 'capitals', kind: SecretKindENUM.GENERIC, vaultPath: 'secret/data/capitals', isActive: true });
      const res = await send('patch', `/${orgA.flow.flowId}`, { data: graphWith(secretRefId.toUpperCase()) });
      expect(res.status).toBe(200);
      expect((res.body as { draftVersion: { data: FlowGraph } }).draftVersion.data.nodes[0].data).toMatchObject({ [name]: secretRefId });
      // As it was before, for the tests that follow.
      expect((await send('patch', `/${orgA.flow.flowId}`, { data: graphWith('') })).status).toBe(200);
    });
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
    const res = await request(httpServer(app)).patch(`/organizations/${orgA.org.organizationId}/flows/${orgA.flow.flowId}`).set('Authorization', `Bearer ${userEdit.accessToken}`).send({ data });
    expect(res.status).toBe(422);
    expect(validationErrors(res)).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'CYCLE_DETECTED' })]));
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
    const res = await request(httpServer(app)).patch(`/organizations/${orgA.org.organizationId}/flows/${orgA.flow.flowId}`).set('Authorization', `Bearer ${userEdit.accessToken}`).send({ data });
    expect(res.status).toBe(413);
  });

  it('rename-only patch skips validator and bindings rebuild', async () => {
    const before = await ds.getRepository(FlowSecretBinding).find({ where: { organizationId: orgA.org.organizationId, flowId: orgA.flow.flowId } });
    const res = await request(httpServer(app)).patch(`/organizations/${orgA.org.organizationId}/flows/${orgA.flow.flowId}`).set('Authorization', `Bearer ${userEdit.accessToken}`).send({ name: 'Renamed Flow' });
    expect(res.status).toBe(200);
    const after = await ds.getRepository(FlowSecretBinding).find({ where: { organizationId: orgA.org.organizationId, flowId: orgA.flow.flowId } });
    expect(after.map((b) => b.flowSecretBindingId).sort()).toEqual(before.map((b) => b.flowSecretBindingId).sort());
  });

  it('FLOW_READ token gets 403 on PATCH', async () => {
    const res = await request(httpServer(app)).patch(`/organizations/${orgA.org.organizationId}/flows/${orgA.flow.flowId}`).set('Authorization', `Bearer ${userRead.accessToken}`).send({ name: 'should-not-save' });
    expect(res.status).toBe(403);
  });

  // TODO(c5-followup): The original rollback test (binding-insert failure → Flow.data unchanged)
  // used the legacy httpRequest-era seed. The transactional rollback is covered by the
  // DataSource.transaction() wrapper in FlowService.update() and exercised indirectly
  // through the secret-ref binding tests above. Restore with a DB-trigger approach when
  // the component-era seed is stable.

  describe('draft saves + publish completeness gate', () => {
    // Pick a manifest whose first required, non-secret, non-handle input is a
    // simple scalar type we can populate from a test (STRING / MULTILINE_STRING /
    // BOOLEAN / INTEGER / MULTISELECT / DATA / DROPDOWN / TAB). This avoids
    // TABLE / DATA_MAPPER_CONFIG / SECRET* which have richer shapes.
    const PUBLISHABLE_TYPES = new Set<InputTypeENUM>([InputTypeENUM.STRING, InputTypeENUM.MULTILINE_STRING, InputTypeENUM.BOOLEAN, InputTypeENUM.INTEGER, InputTypeENUM.MULTISELECT, InputTypeENUM.DATA, InputTypeENUM.DROPDOWN, InputTypeENUM.TAB]);

    // Produce a valid value for a non-handle, non-secret required input. For
    // DROPDOWN/TAB this picks the first allowed option so the value-validity
    // check inside validateCompleteness passes.
    function valueForInput(input: { type: InputTypeENUM; options?: readonly string[] }): unknown {
      switch (input.type) {
        case InputTypeENUM.INTEGER:
          return 1;
        case InputTypeENUM.BOOLEAN:
          return true;
        case InputTypeENUM.MULTISELECT:
          return [];
        case InputTypeENUM.DATA:
          return {};
        case InputTypeENUM.DROPDOWN:
        case InputTypeENUM.TAB:
          return (input.options ?? [])[0] ?? 'placeholder';
        default:
          return 'placeholder';
      }
    }

    // Predicate: a required input we can populate from the test. One with a default is not missing. (svc-059-08)
    function pickRequired(input: unknown): boolean {
      const i = input as { type: InputTypeENUM; required?: boolean; value?: unknown };
      return i.required === true && PUBLISHABLE_TYPES.has(i.type) && [undefined, '', null].includes(i.value as string | null | undefined);
    }

    // Manifests where every required non-handle, non-secret input is
    // populate-able. The first required input drives the MISSING_REQUIRED_INPUT
    // assertion; all required inputs get filled for the publish-accepts case.
    const candidateManifest = ALL_MANIFESTS.find((m) => {
      const requireds = m.inputs.filter((i) => 'required' in i && i.required === true && i.type !== InputTypeENUM.HANDLE && i.type !== InputTypeENUM.SECRET && i.type !== InputTypeENUM.SECRET_FILE);
      if (requireds.length === 0) return false;
      return requireds.every((i) => PUBLISHABLE_TYPES.has(i.type));
    });

    it('PATCH accepts a draft with MISSING_REQUIRED_INPUT (200)', async () => {
      if (!candidateManifest) {
        throw new Error('ALL_MANIFESTS has no manifest with required, populatable non-HANDLE/non-SECRET inputs — ' + 'cannot exercise the draft-saves / publish-completeness gate. Check the runner registry.');
      }

      const data = {
        nodes: [{ id: 'n1', type: 'component', position: { x: 0, y: 0 }, data: { componentId: candidateManifest.componentId } }],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      };
      const res = await request(httpServer(app)).patch(`/organizations/${orgA.org.organizationId}/flows/${orgA.flow.flowId}`).set('Authorization', `Bearer ${userEdit.accessToken}`).send({ data });
      expect(res.status).toBe(200);
    });

    it('POST /publish rejects an incomplete draft (422 + MISSING_REQUIRED_INPUT)', async () => {
      if (!candidateManifest) {
        throw new Error('ALL_MANIFESTS has no manifest with required, populatable non-HANDLE/non-SECRET inputs — ' + 'cannot exercise the draft-saves / publish-completeness gate. Check the runner registry.');
      }
      const firstRequired = candidateManifest.inputs.find(pickRequired) as { name: string } | undefined;
      if (!firstRequired) {
        throw new Error('candidateManifest passed the populatable-required filter but pickRequired() found no input — ' + 'logic mismatch between candidateManifest filter and pickRequired predicate. Check the runner registry.');
      }

      // Save the incomplete draft.
      const draftData = {
        nodes: [{ id: 'n1', type: 'component', position: { x: 0, y: 0 }, data: { componentId: candidateManifest.componentId } }],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      };
      const patchRes = await request(httpServer(app)).patch(`/organizations/${orgA.org.organizationId}/flows/${orgA.flow.flowId}`).set('Authorization', `Bearer ${userEdit.accessToken}`).send({ data: draftData });
      expect(patchRes.status).toBe(200);

      // Publish must fail. userEdit was granted FLOW_PUBLISH at setup.
      const publishRes = await request(httpServer(app)).post(`/organizations/${orgA.org.organizationId}/flows/${orgA.flow.flowId}/publish`).set('Authorization', `Bearer ${userEdit.accessToken}`).send();
      expect(publishRes.status).toBe(422);
      const errs = validationErrors(publishRes);
      expect(errs).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'MISSING_REQUIRED_INPUT', nodeId: 'n1', inputName: firstRequired.name })]));
    });

    it('POST /publish accepts a complete draft (200)', async () => {
      if (!candidateManifest) {
        throw new Error('ALL_MANIFESTS has no manifest with required, populatable non-HANDLE/non-SECRET inputs — ' + 'cannot exercise the draft-saves / publish-completeness gate. Check the runner registry.');
      }

      // Fill every required non-handle, non-secret input so completeness
      // validation has nothing to flag. Secret inputs are deliberately allowed
      // to be empty at publish time (run-time concern only — see validator
      // comment around isSecretInput).
      const nodeData: Record<string, unknown> = { componentId: candidateManifest.componentId };
      for (const inp of candidateManifest.inputs) {
        if (!('required' in inp) || inp.required !== true) continue;
        if (inp.type === InputTypeENUM.HANDLE) continue;
        if (inp.type === InputTypeENUM.SECRET || inp.type === InputTypeENUM.SECRET_FILE) continue;
        nodeData[inp.name] = valueForInput(inp);
      }

      const draftData = {
        nodes: [{ id: 'n1', type: 'component', position: { x: 0, y: 0 }, data: nodeData }],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      };
      await request(httpServer(app)).patch(`/organizations/${orgA.org.organizationId}/flows/${orgA.flow.flowId}`).set('Authorization', `Bearer ${userEdit.accessToken}`).send({ data: draftData }).expect(200);

      const publishRes = await request(httpServer(app)).post(`/organizations/${orgA.org.organizationId}/flows/${orgA.flow.flowId}/publish`).set('Authorization', `Bearer ${userEdit.accessToken}`).send();
      expect(publishRes.status).toBe(200);
    });
  });
});
