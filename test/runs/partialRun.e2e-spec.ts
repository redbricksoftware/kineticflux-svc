import { JwtService } from '@nestjs/jwt';
import { INestApplication } from '@nestjs/common';
import { prodValidationPipe } from '../helpers/validationPipe.js';
import { Test } from '@nestjs/testing';
import { COMPONENT_NODE_TYPE, Flow, FlowRun, FlowRunKindENUM, PartialRunPreviewResponseDTO, PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { seedOrgAndFlow, deleteSeededOrg } from '../helpers/seedFixtures.js';
import { bootstrapTestUser, deleteBootstrappedUser } from '../helpers/authBootstrap.js';
import { httpServer, jsonBody } from '../helpers/http.js';

/** Created-partial-run response (mirrors PartialRunCreatedResponseDTO). */
interface PartialRunCreated {
  flowRunId: string;
  kind: string;
}

/** Error envelope shape emitted by the global exception filter. */
interface ErrorEnvelope {
  code?: string;
  message?: { code?: string };
}

// Convenience graph builders
function componentGraph(vertexId: string) {
  return {
    nodes: [{ id: vertexId, type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: {} }],
    edges: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  };
}

function triggerGraph(vertexId: string) {
  return {
    nodes: [{ id: vertexId, type: 'trigger', position: { x: 0, y: 0 }, data: {} }],
    edges: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  };
}

describe('POST /organizations/:orgId/flows/:flowId/runs/partial (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(prodValidationPipe());
    await app.init();
    jwt = app.get(JwtService);
    ds = app.get(DataSource);
  });

  afterAll(async () => {
    await app?.close();
  });

  describe('201: creates a partial FlowRun for a user with FLOW_EXECUTE + FLOW_EDIT', () => {
    it('returns 201 with kind PARTIAL, a uuid flowRunId, and persists the row', async () => {
      const { org, flow } = await seedOrgAndFlow(ds, { flowGraph: componentGraph('v-1') });
      const bootstrapped = await bootstrapTestUser(ds, org.organizationId, jwt, [PermissionENUM.FLOW_EXECUTE, PermissionENUM.FLOW_EDIT]);

      try {
        const res = await request(httpServer(app)).post(`/organizations/${org.organizationId}/flows/${flow.flowId}/runs/partial`).set('Authorization', `Bearer ${bootstrapped.accessToken}`).send({ targetVertexId: 'v-1' });

        expect(res.status).toBe(201);
        const created = jsonBody<PartialRunCreated>(res);
        expect(created).toMatchObject({ kind: FlowRunKindENUM.PARTIAL });
        expect(typeof created.flowRunId).toBe('string');
        expect(created.flowRunId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

        // Confirm DB row
        const row = await ds.getRepository(FlowRun).findOne({
          where: { flowRunId: created.flowRunId },
        });
        expect(row).toBeDefined();
        expect(row?.kind).toBe(FlowRunKindENUM.PARTIAL);
        expect(row?.targetVertexId).toBe('v-1');
        expect(row?.organizationId).toBe(org.organizationId);
      } finally {
        await deleteSeededOrg(ds, org.organizationId);
        await deleteBootstrappedUser(ds, bootstrapped);
      }
    });
  });

  describe('403: user with FLOW_EXECUTE only is rejected', () => {
    it('returns 403 when user has FLOW_EXECUTE but not FLOW_EDIT', async () => {
      const { org, flow } = await seedOrgAndFlow(ds, { flowGraph: componentGraph('v-1') });
      // OPERATOR role grants FLOW_EXECUTE but not FLOW_EDIT
      const bootstrapped = await bootstrapTestUser(ds, org.organizationId, jwt, [PermissionENUM.FLOW_EXECUTE], RoleENUM.OPERATOR);

      try {
        const res = await request(httpServer(app)).post(`/organizations/${org.organizationId}/flows/${flow.flowId}/runs/partial`).set('Authorization', `Bearer ${bootstrapped.accessToken}`).send({ targetVertexId: 'v-1' });

        expect(res.status).toBe(403);
      } finally {
        await deleteSeededOrg(ds, org.organizationId);
        await deleteBootstrappedUser(ds, bootstrapped);
      }
    });
  });

  describe('403: user with FLOW_EDIT only is rejected', () => {
    it('returns 403 when user has FLOW_EDIT but not FLOW_EXECUTE', async () => {
      const { org, flow } = await seedOrgAndFlow(ds, { flowGraph: componentGraph('v-1') });
      // MEMBER role grants FLOW_EDIT but not FLOW_EXECUTE
      const bootstrapped = await bootstrapTestUser(ds, org.organizationId, jwt, [PermissionENUM.FLOW_EDIT], RoleENUM.MEMBER);

      try {
        const res = await request(httpServer(app)).post(`/organizations/${org.organizationId}/flows/${flow.flowId}/runs/partial`).set('Authorization', `Bearer ${bootstrapped.accessToken}`).send({ targetVertexId: 'v-1' });

        expect(res.status).toBe(403);
      } finally {
        await deleteSeededOrg(ds, org.organizationId);
        await deleteBootstrappedUser(ds, bootstrapped);
      }
    });
  });

  describe('400: targetVertexId references a trigger node', () => {
    it('returns 400 with code INVALID_PARTIAL_TARGET when vertex is not a component node', async () => {
      const { org, flow } = await seedOrgAndFlow(ds, { flowGraph: triggerGraph('v-trigger') });
      const bootstrapped = await bootstrapTestUser(ds, org.organizationId, jwt, [PermissionENUM.FLOW_EXECUTE, PermissionENUM.FLOW_EDIT]);

      try {
        const res = await request(httpServer(app)).post(`/organizations/${org.organizationId}/flows/${flow.flowId}/runs/partial`).set('Authorization', `Bearer ${bootstrapped.accessToken}`).send({ targetVertexId: 'v-trigger' });

        expect(res.status).toBe(400);
        expect(jsonBody<ErrorEnvelope>(res).message?.code ?? jsonBody<ErrorEnvelope>(res).code).toBe('INVALID_PARTIAL_TARGET');
      } finally {
        await deleteSeededOrg(ds, org.organizationId);
        await deleteBootstrappedUser(ds, bootstrapped);
      }
    });
  });

  describe('400: targetVertexId not in flow snapshot', () => {
    // Unified with the non-component case to avoid leaking vertex existence
    // via status code differences (security review SEV-M finding).
    it('returns 400 with code INVALID_PARTIAL_TARGET when vertex id is absent from the graph', async () => {
      const { org, flow } = await seedOrgAndFlow(ds, { flowGraph: componentGraph('v-1') });
      const bootstrapped = await bootstrapTestUser(ds, org.organizationId, jwt, [PermissionENUM.FLOW_EXECUTE, PermissionENUM.FLOW_EDIT]);

      try {
        const res = await request(httpServer(app)).post(`/organizations/${org.organizationId}/flows/${flow.flowId}/runs/partial`).set('Authorization', `Bearer ${bootstrapped.accessToken}`).send({ targetVertexId: 'v-NOPE' });

        expect(res.status).toBe(400);
        expect(jsonBody<ErrorEnvelope>(res).message?.code ?? jsonBody<ErrorEnvelope>(res).code).toBe('INVALID_PARTIAL_TARGET');
      } finally {
        await deleteSeededOrg(ds, org.organizationId);
        await deleteBootstrappedUser(ds, bootstrapped);
      }
    });
  });

  describe('409: disabled flow returns FLOW_DISABLED', () => {
    it('returns 409 with code FLOW_DISABLED when flow.isActive is false', async () => {
      const { org, flow } = await seedOrgAndFlow(ds, { flowGraph: componentGraph('v-1') });
      // Disable the flow directly via the write repo
      await ds.getRepository(Flow).update({ flowId: flow.flowId }, { isActive: false });

      const bootstrapped = await bootstrapTestUser(ds, org.organizationId, jwt, [PermissionENUM.FLOW_EXECUTE, PermissionENUM.FLOW_EDIT]);

      try {
        const res = await request(httpServer(app)).post(`/organizations/${org.organizationId}/flows/${flow.flowId}/runs/partial`).set('Authorization', `Bearer ${bootstrapped.accessToken}`).send({ targetVertexId: 'v-1' });

        expect(res.status).toBe(409);
        expect(jsonBody<ErrorEnvelope>(res).message?.code ?? jsonBody<ErrorEnvelope>(res).code).toBe('FLOW_DISABLED');
      } finally {
        await deleteSeededOrg(ds, org.organizationId);
        await deleteBootstrappedUser(ds, bootstrapped);
      }
    });
  });

  describe('POST partial/preview', () => {
    it('200: returns the reuse plan against seeded historical FlowRuns', async () => {
      const { org, flow } = await seedOrgAndFlow(ds, { flowGraph: componentGraph('v-1') });
      const bootstrapped = await bootstrapTestUser(ds, org.organizationId, jwt, [PermissionENUM.FLOW_EXECUTE, PermissionENUM.FLOW_EDIT]);

      try {
        const res = await request(httpServer(app)).post(`/organizations/${org.organizationId}/flows/${flow.flowId}/runs/partial/preview`).set('Authorization', `Bearer ${bootstrapped.accessToken}`).send({ targetVertexId: 'v-1' });
        expect(res.status).toBe(200);
        const preview = jsonBody<PartialRunPreviewResponseDTO>(res);
        expect(preview).toHaveProperty('reusable');
        expect(preview).toHaveProperty('mustReExecute');
        expect(Array.isArray(preview.reusable)).toBe(true);
        expect(Array.isArray(preview.mustReExecute)).toBe(true);
      } finally {
        await deleteSeededOrg(ds, org.organizationId);
        await deleteBootstrappedUser(ds, bootstrapped);
      }
    });

    it('403: user with FLOW_EXECUTE only is rejected from preview', async () => {
      const { org, flow } = await seedOrgAndFlow(ds, { flowGraph: componentGraph('v-1') });
      const bootstrapped = await bootstrapTestUser(ds, org.organizationId, jwt, [PermissionENUM.FLOW_EXECUTE]);

      try {
        const res = await request(httpServer(app)).post(`/organizations/${org.organizationId}/flows/${flow.flowId}/runs/partial/preview`).set('Authorization', `Bearer ${bootstrapped.accessToken}`).send({ targetVertexId: 'v-1' });
        expect(res.status).toBe(403);
      } finally {
        await deleteSeededOrg(ds, org.organizationId);
        await deleteBootstrappedUser(ds, bootstrapped);
      }
    });
  });

  describe('403: cross-org access is denied', () => {
    it('returns 403 when a user in orgB attempts to run a flow owned by orgA', async () => {
      const { org: orgA, flow: flowA } = await seedOrgAndFlow(ds, {
        flowGraph: componentGraph('v-1'),
      });
      const { org: orgB } = await seedOrgAndFlow(ds);

      // User belongs to orgB — their JWT carries orgB permissions only
      const bootstrappedB = await bootstrapTestUser(ds, orgB.organizationId, jwt, [PermissionENUM.FLOW_EXECUTE, PermissionENUM.FLOW_EDIT]);

      try {
        const res = await request(httpServer(app))
          // Note: orgA's orgId in the path — this is the cross-org attempt
          .post(`/organizations/${orgA.organizationId}/flows/${flowA.flowId}/runs/partial`)
          .set('Authorization', `Bearer ${bootstrappedB.accessToken}`)
          .send({ targetVertexId: 'v-1' });

        expect(res.status).toBe(403);
      } finally {
        await deleteSeededOrg(ds, orgA.organizationId);
        await deleteSeededOrg(ds, orgB.organizationId);
        await deleteBootstrappedUser(ds, bootstrappedB);
      }
    });
  });
});
