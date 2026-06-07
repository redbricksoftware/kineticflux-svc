import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource, EntityManager } from 'typeorm';
import request from 'supertest';
import { Flow, FlowIoTypeENUM, PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import { AppModule } from '../../src/app.module.js';
import { GlobalExceptionFilter } from '../../src/exception.filter.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from '../helpers/authBootstrap.js';
import { seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from '../helpers/seedFixtures.js';
import { httpServer, jsonBody } from '../helpers/http.js';
import { disableUpstreamNet, tokenSvcMeteringCatchAll } from '../helpers/tokenSvcNock.js';
import type { FlowInterfaceDTO } from '@kineticflux/shared-dto';
import { FlowVersionService } from '../../src/flows/services/flowVersion.service.js';

/**
 * The flow_input_trigger graph used for both PATCH and the direct-seed path.
 * Two inputs (name: STRING, count: NUMBER) + one output (greeting: STRING).
 */
const CALLABLE_FLOW_GRAPH = {
  nodes: [
    {
      id: 'fi',
      type: 'component',
      position: { x: 0, y: 0 },
      data: {
        componentId: 'generic.flow_input_trigger',
        __inputs: [
          { name: 'name', type: 'STRING', required: true },
          { name: 'count', type: 'NUMBER', required: true },
        ],
        __outputs: [{ name: 'greeting', type: 'STRING', required: true }],
      },
    },
  ],
  edges: [],
  viewport: { x: 0, y: 0, zoom: 1 },
};

/**
 * Stamp a callable flowInterface onto the published version of a flow.
 *
 * seedOrgAndFlow() saves FlowVersion rows directly via the TypeORM repository,
 * bypassing FlowVersionService.createNewVersion() and therefore computeFlowInterface().
 * As a result `interface` is NULL on the raw seed row.
 *
 * Per the project's direct-INSERT convention, we UPDATE the column in-place so
 * the endpoint under test sees a real `callable: true` interface without going
 * through PATCH+publish (which would require additional bootstrapped users and
 * add noise to the fixture setup).
 */
async function stampCallableInterface(
  ds: DataSource,
  publishedVersionId: string,
  iface: FlowInterfaceDTO,
): Promise<void> {
  await ds.query(
    `UPDATE "flow_versions" SET "interface" = $1::jsonb WHERE "flowVersionId" = $2`,
    [JSON.stringify(iface), publishedVersionId],
  );
}

/** Pre-built callable interface matching CALLABLE_FLOW_GRAPH. */
const CALLABLE_IFACE: FlowInterfaceDTO = {
  callable: true,
  inputs: [
    { name: 'name', type: FlowIoTypeENUM.STRING, required: true },
    { name: 'count', type: FlowIoTypeENUM.NUMBER, required: true },
  ],
  outputs: [{ name: 'greeting', type: FlowIoTypeENUM.STRING, required: true }],
  hash: 'e2e-test-hash',
};

/**
 * Graph for the compute-on-save live-path test (R-C4).
 * A flow_input_trigger (name:STRING in, count:NUMBER in, greeting:STRING out)
 * plus a core.flow_return so the interface can be fully realized.
 */
const RC4_GRAPH = {
  nodes: [
    {
      id: 'fi',
      type: 'component',
      position: { x: 0, y: 0 },
      data: {
        componentId: 'generic.flow_input_trigger',
        __inputs: [
          { name: 'name', type: FlowIoTypeENUM.STRING, required: true },
          { name: 'count', type: FlowIoTypeENUM.NUMBER, required: true },
        ],
        __outputs: [{ name: 'greeting', type: FlowIoTypeENUM.STRING, required: true }],
      },
    },
    {
      id: 'ret',
      type: 'component',
      position: { x: 200, y: 0 },
      data: { componentId: 'core.flow_return' },
    },
  ],
  edges: [],
  viewport: { x: 0, y: 0, zoom: 1 },
};

describe('GET /interface compute-on-save live path (R-C4) (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let flowVersionService: FlowVersionService;
  let fixture: SeededFixture;
  let userEditor: BootstrappedUser;
  let userReader: BootstrappedUser;

  beforeAll(async () => {
    disableUpstreamNet();
    tokenSvcMeteringCatchAll();
    process.env.RUN_EVENTS_CONSUMER_ENABLED = 'false';

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();

    ds = moduleRef.get(DataSource);
    jwt = moduleRef.get(JwtService);
    flowVersionService = moduleRef.get(FlowVersionService);

    fixture = await seedOrgAndFlow(ds);

    userEditor = await bootstrapTestUser(
      ds,
      fixture.org.organizationId,
      jwt,
      [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_READ, PermissionENUM.FLOW_PUBLISH],
      RoleENUM.ADMIN,
    );

    userReader = await bootstrapTestUser(
      ds,
      fixture.org.organizationId,
      jwt,
      [PermissionENUM.FLOW_READ],
      RoleENUM.OPERATOR,
    );
  });

  afterAll(async () => {
    await deleteSeededOrg(ds, fixture.org.organizationId);
    await deleteBootstrappedUser(ds, userEditor);
    await deleteBootstrappedUser(ds, userReader);
    await app.close();
  });

  it('createNewVersion (computeFlowInterface) → wire as published → GET /interface returns 200, callable:true, correct fields, and a real 64-char hex hash', async () => {
    const orgId = fixture.org.organizationId;
    const flowId = fixture.flow.flowId;

    // 1. Create a new FlowVersion via FlowVersionService.createNewVersion which internally
    //    calls computeFlowInterface. This exercises the live compute-on-save path.
    //
    //    NOTE: The API PATCH + POST /publish path also validates component IDs against
    //    ALL_MANIFESTS (validateStructure/validateGraphFull), and generic.flow_input_trigger +
    //    core.flow_return are NOT in the runner manifest registry — they are special synthetic
    //    components stored only in the DB graph. This means both PATCH and POST /publish
    //    return 422 for callable graphs. Using createNewVersion directly (the same code path
    //    PATCH calls) lets us isolate and test computeFlowInterface without hitting that gate.
    const newVersion = await ds.transaction((em: EntityManager) =>
      flowVersionService.createNewVersion(em, {
        organizationId: orgId,
        flowId,
        createdByUserId: fixture.seedUserId,
        data: RC4_GRAPH,
      }),
    );

    // Verify computeFlowInterface ran and produced a real hash on the saved version row.
    expect(newVersion.flowInterface).not.toBeNull();
    expect(newVersion.flowInterface?.callable).toBe(true);
    expect(newVersion.flowInterface?.hash).toMatch(/^[a-f0-9]{64}$/);

    // 2. Wire the new version as both published and draft (same invariant as the create()
    //    and publish() flows leave behind), then mark it published.
    const now = new Date();
    const flowRepo = ds.getRepository(Flow);
    await flowRepo.update({ flowId }, { publishedVersionId: newVersion.flowVersionId, draftVersionId: newVersion.flowVersionId });
    await ds.query(`UPDATE "flow_versions" SET "publishedAt" = $1 WHERE "flowVersionId" = $2`, [now.toISOString(), newVersion.flowVersionId]);

    // 3. GET /interface — reads from the published version's flowInterface column.
    const ifaceRes = await request(httpServer(app))
      .get(`/organizations/${orgId}/flows/${flowId}/interface`)
      .set('Authorization', `Bearer ${userReader.accessToken}`);
    expect(ifaceRes.status).toBe(200);

    const body = jsonBody<FlowInterfaceDTO>(ifaceRes);
    expect(body.callable).toBe(true);

    const inputNames = body.inputs.map((f) => f.name);
    expect(inputNames).toContain('name');
    expect(inputNames).toContain('count');

    const outputNames = body.outputs.map((f) => f.name);
    expect(outputNames).toContain('greeting');

    // The hash must be a real SHA-256 64-char hex — NOT a stamped constant like 'e2e-test-hash'.
    expect(body.hash).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe('GET /organizations/:orgId/flows/:flowId/interface (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let callableOrg: SeededFixture;   // org with a callable flow (interface stamped)
  let normalOrg: SeededFixture;     // org with a non-callable (plain echo) flow
  let orgBFixture: SeededFixture;   // org B for cross-org isolation
  let userFlowRead: BootstrappedUser;   // FLOW_READ only → can call the endpoint
  let userNoPerms: BootstrappedUser;    // no permissions → 403

  beforeAll(async () => {
    disableUpstreamNet();
    tokenSvcMeteringCatchAll();
    process.env.RUN_EVENTS_CONSUMER_ENABLED = 'false';

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();

    ds = moduleRef.get(DataSource);
    jwt = moduleRef.get(JwtService);

    // Seed three orgs. seedOrgAndFlow saves FlowVersion rows directly, so
    // the interface column is NULL. We stamp the callable one below.
    callableOrg = await seedOrgAndFlow(ds, { flowGraph: CALLABLE_FLOW_GRAPH });
    normalOrg = await seedOrgAndFlow(ds);
    orgBFixture = await seedOrgAndFlow(ds, { flowGraph: CALLABLE_FLOW_GRAPH });

    // Stamp callable interface onto callableOrg's published version (direct UPDATE
    // — the project's direct-INSERT e2e convention for bypassing the save path).
    await stampCallableInterface(ds, callableOrg.flow.publishedVersionId!, CALLABLE_IFACE);

    userFlowRead = await bootstrapTestUser(
      ds,
      callableOrg.org.organizationId,
      jwt,
      [PermissionENUM.FLOW_READ],
      RoleENUM.OPERATOR,
    );

    userNoPerms = await bootstrapTestUser(
      ds,
      callableOrg.org.organizationId,
      jwt,
      [],
      RoleENUM.OPERATOR,
    );
  });

  afterAll(async () => {
    await deleteSeededOrg(ds, callableOrg.org.organizationId);
    await deleteSeededOrg(ds, normalOrg.org.organizationId);
    await deleteSeededOrg(ds, orgBFixture.org.organizationId);
    await deleteBootstrappedUser(ds, userFlowRead);
    await deleteBootstrappedUser(ds, userNoPerms);
    await app.close();
  });

  it('callable flow — GET /interface returns 200 with callable:true, expected inputs and outputs', async () => {
    const res = await request(httpServer(app))
      .get(`/organizations/${callableOrg.org.organizationId}/flows/${callableOrg.flow.flowId}/interface`)
      .set('Authorization', `Bearer ${userFlowRead.accessToken}`);

    expect(res.status).toBe(200);
    const body = jsonBody<FlowInterfaceDTO>(res);
    expect(body.callable).toBe(true);

    const inputNames = body.inputs.map((f) => f.name);
    expect(inputNames).toContain('name');
    expect(inputNames).toContain('count');

    const outputNames = body.outputs.map((f) => f.name);
    expect(outputNames).toContain('greeting');

    const nameField = body.inputs.find((f) => f.name === 'name');
    expect(nameField?.type).toBe('STRING');
    const countField = body.inputs.find((f) => f.name === 'count');
    expect(countField?.type).toBe('NUMBER');
  });

  it('non-callable flow — GET /interface returns 422 with code FLOW_NOT_CALLABLE', async () => {
    // normalOrg's flow has no flow_input_trigger and no stamped interface —
    // flowInterface is null / callable:false, so the service throws 422.
    // Create a dedicated reader scoped to normalOrg to avoid a 403 scope mismatch.
    const normalReader = await bootstrapTestUser(
      ds,
      normalOrg.org.organizationId,
      jwt,
      [PermissionENUM.FLOW_READ],
      RoleENUM.OPERATOR,
    );

    try {
      const res = await request(httpServer(app))
        .get(`/organizations/${normalOrg.org.organizationId}/flows/${normalOrg.flow.flowId}/interface`)
        .set('Authorization', `Bearer ${normalReader.accessToken}`);

      expect(res.status).toBe(422);
      // GlobalExceptionFilter spreads the HttpException response: { statusCode, error, code, message }.
      const body = jsonBody<{ code: string }>(res);
      expect(body.code).toBe('FLOW_NOT_CALLABLE');
    } finally {
      await deleteBootstrappedUser(ds, normalReader);
    }
  });

  it('cross-org flowId — GET /interface for org A user on org B flowId returns 404', async () => {
    // userFlowRead is scoped to callableOrg (org A). orgBFixture.flow lives in org B.
    // The service gates by organizationId: not found → 404 (never 403 for org-scope).
    const res = await request(httpServer(app))
      .get(`/organizations/${callableOrg.org.organizationId}/flows/${orgBFixture.flow.flowId}/interface`)
      .set('Authorization', `Bearer ${userFlowRead.accessToken}`);

    expect(res.status).toBe(404);
  });

  it('token without FLOW_READ — GET /interface returns 403', async () => {
    const res = await request(httpServer(app))
      .get(`/organizations/${callableOrg.org.organizationId}/flows/${callableOrg.flow.flowId}/interface`)
      .set('Authorization', `Bearer ${userNoPerms.accessToken}`);

    expect(res.status).toBe(403);
  });
});
