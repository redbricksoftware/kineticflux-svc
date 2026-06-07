import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { FlowIoTypeENUM, FlowRun, PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import { AppModule } from '../../src/app.module.js';
import { GlobalExceptionFilter } from '../../src/exception.filter.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from '../helpers/authBootstrap.js';
import { seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from '../helpers/seedFixtures.js';
import { httpServer, jsonBody } from '../helpers/http.js';
import { disableUpstreamNet, tokenSvcMeteringCatchAll } from '../helpers/tokenSvcNock.js';
import type { FlowInterfaceDTO } from '@kineticflux/shared-dto';

/**
 * Callable flow interface: one required NUMBER input (`count`).
 * The Zod schema produced by flowInterfaceInputsToZod uses z.coerce.number(),
 * so the string "5" coerces to 5 and "abc" fails validation.
 */
const CALLABLE_IFACE: FlowInterfaceDTO = {
  callable: true,
  inputs: [{ name: 'count', type: FlowIoTypeENUM.NUMBER, required: true }],
  outputs: [{ name: 'result', type: FlowIoTypeENUM.STRING, required: true }],
  hash: 'e2e-test-hash-enqueue',
};

/**
 * Stamp a callable flowInterface onto the published version of a flow.
 *
 * seedOrgAndFlow() saves FlowVersion rows via the TypeORM repository directly,
 * bypassing FlowVersionService.createNewVersion() and therefore computeFlowInterface().
 * As a result the `interface` column is NULL on every raw seed row.
 *
 * Per the project's direct-INSERT e2e convention, we UPDATE the column in-place
 * so runsEnqueue.service reads a real `callable: true` interface at enqueue time.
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

/** POST /runs created-run response. */
interface RunCreated {
  flowRunId: string;
}

describe('POST /organizations/:orgId/flows/:flowId/runs — coercive interface validation (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let fixture: SeededFixture;
  let owner: BootstrappedUser; // FLOW_EXECUTE + FLOW_READ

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

    fixture = await seedOrgAndFlow(ds);

    // Stamp the callable interface onto the published version (direct UPDATE per
    // the project's direct-INSERT e2e convention). The RunsEnqueueService reads
    // version.flowInterface at enqueue time; this makes it see callable:true and
    // run the coercive Zod validation.
    await stampCallableInterface(ds, fixture.flow.publishedVersionId!, CALLABLE_IFACE);

    // Owner: FLOW_EXECUTE + FLOW_READ (matches the enqueue.e2e-spec.ts default perms).
    owner = await bootstrapTestUser(
      ds,
      fixture.org.organizationId,
      jwt,
      [PermissionENUM.FLOW_EXECUTE, PermissionENUM.FLOW_READ],
      RoleENUM.ADMIN,
    );
  });

  afterAll(async () => {
    await deleteSeededOrg(ds, fixture.org.organizationId);
    await deleteBootstrappedUser(ds, owner);
    await app.close();
  });

  it('enqueue with count:"5" (string) succeeds and persists count as 5 (number, coerced)', async () => {
    const res = await request(httpServer(app))
      .post(`/organizations/${fixture.org.organizationId}/flows/${fixture.flow.flowId}/runs`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({ inputs: { count: '5' } });

    // Enqueue returns 201 with { flowRunId } (mirroring flowExecution.controller.ts @ApiCreatedResponse).
    expect(res.status).toBe(201);
    const { flowRunId } = jsonBody<RunCreated>(res);
    expect(flowRunId).toMatch(/^[0-9a-f-]{36}$/);

    // Read back the persisted FlowRun row. Payload offload is disabled in the
    // test env (PAYLOAD_OFFLOAD_BUCKET unset) so inputs are stored inline in jsonb.
    const repo = ds.getRepository(FlowRun);
    const run = await repo.findOneOrFail({ where: { flowRunId } });

    // Coercion: "5" (string input) → 5 (number). flowInterfaceInputsToZod uses z.coerce.number().
    const storedInputs = run.inputs as Record<string, unknown>;
    expect(storedInputs['count']).toBe(5);
    expect(typeof storedInputs['count']).toBe('number');
  });

  it('enqueue with count:"abc" returns 422 FLOW_INPUT_VALIDATION_FAILED and creates no run', async () => {
    const repo = ds.getRepository(FlowRun);

    // Capture the run count before the failing attempt so we can assert no row was added.
    const countBefore = await repo.count({
      where: { flowId: fixture.flow.flowId, organizationId: fixture.org.organizationId },
    });

    const res = await request(httpServer(app))
      .post(`/organizations/${fixture.org.organizationId}/flows/${fixture.flow.flowId}/runs`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({ inputs: { count: 'abc' } });

    expect(res.status).toBe(422);
    // GlobalExceptionFilter spreads the HttpException response: { statusCode, error, code, ... }.
    const body = jsonBody<{ code: string }>(res);
    expect(body.code).toBe('FLOW_INPUT_VALIDATION_FAILED');

    // Coercive validation fires before the transaction, so a mismatch must leave
    // flow_runs unchanged — no run created.
    const countAfter = await repo.count({
      where: { flowId: fixture.flow.flowId, organizationId: fixture.org.organizationId },
    });
    expect(countAfter).toBe(countBefore);
  });
});
