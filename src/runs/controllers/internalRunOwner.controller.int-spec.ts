import { config as loadEnv } from 'dotenv';
loadEnv();

import { randomUUID } from 'node:crypto';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule, getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { Flow, FlowRun, Organization, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { ENTITIES } from '../../app.module.js';
import { installMissingOrgFilterGuard, MissingOrgFilterError } from '../../assist/guards/missing-org-filter.guard.js';
import { InternalRunOwnerController } from './internalRunOwner.controller.js';

/**
 * Real-Postgres proof for the dev-environment 500 fix: the sse-gateway's
 * run-ownership lookup resolves its FlowRun row by flowRunId ALONE (it has no
 * org context of its own — see the class doc in internalRunOwner.controller.ts),
 * which the dev/CI `installMissingOrgFilterGuard` used to reject outright
 * because the emitted SQL touched the tenant-scoped `flow_runs` table with no
 * organizationId predicate. Fixed by converting the lookup to a QueryBuilder
 * carrying a `@cross-org:` comment marker (the guard's documented opt-out).
 *
 * Run via `npm run test:int`.
 */
describe('InternalRunOwnerController — @cross-org fix (real DB, dev org-filter guard installed)', () => {
  let moduleRef: TestingModule;
  let flowRunRepo: Repository<FlowRun>;
  let orgRepo: Repository<Organization>;
  let flowRepo: Repository<Flow>;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'postgres',
          host: process.env.DB_HOST ?? 'localhost',
          port: Number(process.env.DB_PORT ?? 5432),
          username: process.env.DB_USER ?? 'postgres',
          password: process.env.DB_PASSWORD ?? 'postgres',
          database: process.env.DB_NAME ?? 'kineticflux_svc_test',
          entities: ENTITIES,
          synchronize: false,
          logging: false,
        }),
        TypeOrmModule.forFeature([FlowRun, Organization, Flow]),
      ],
    }).compile();

    // Single test DB, no separate read replica here — the same repo instance
    // stands in for both the write and 'read' injection points (matches
    // droppedLlmUsage.service.int-spec.ts's identical convention). The real
    // InternalRunOwnerController is bound to the 'read' token in production;
    // that's a DI-wiring detail unrelated to the query-shape bug under test.
    flowRunRepo = moduleRef.get(getRepositoryToken(FlowRun));
    orgRepo = moduleRef.get(getRepositoryToken(Organization));
    flowRepo = moduleRef.get(getRepositoryToken(Flow));

    // Install the dev-only org-filter guard on the (single) DataSource — exactly
    // what app boot does in dev/CI/staging (src/main.ts). This is the
    // regression guard for the @cross-org fix below.
    installMissingOrgFilterGuard(moduleRef.get<DataSource>(getDataSourceToken()));
  });

  afterAll(async () => {
    await moduleRef?.close();
  });

  async function seedOrgFlowRun(): Promise<{ orgId: string; flowId: string; flowRunId: string }> {
    const org = await orgRepo.save(orgRepo.create({ name: 'owner-org', slug: `owner-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` }));
    const flow = await flowRepo.save(flowRepo.create({ organizationId: org.organizationId, name: 'owner-flow', isActive: true }));
    const run = await flowRunRepo.save(
      flowRunRepo.create({
        organizationId: org.organizationId,
        flowId: flow.flowId,
        status: RunStatusENUM.RUNNING,
        triggeredBy: RunTriggerENUM.API,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        attempt: 1,
        maxRetries: 3,
        autoRetry: true,
        inputs: {},
        flowSnapshot: { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
      }),
    );
    return { orgId: org.organizationId, flowId: flow.flowId, flowRunId: run.flowRunId };
  }

  async function teardown(ids: { orgId: string; flowId: string; flowRunId: string }): Promise<void> {
    // organizationId included in every tenant-scoped delete below so these
    // cleanup queries themselves satisfy the dev-guard's org-predicate check
    // (matches droppedLlmUsage.service.int-spec.ts's teardownOrgFlowRun).
    await flowRunRepo.delete({ flowRunId: ids.flowRunId, organizationId: ids.orgId });
    await flowRepo.delete({ flowId: ids.flowId, organizationId: ids.orgId });
    await orgRepo.delete({ organizationId: ids.orgId });
  }

  it('RED (pre-fix query shape): findOne({where:{flowRunId}, select:{organizationId:true}}) throws MissingOrgFilterError under the dev guard', async () => {
    // Reproduces the EXACT query the controller issued before the fix (see git
    // history of internalRunOwner.controller.ts) — no organizationId predicate
    // on the tenant-scoped flow_runs table and no @cross-org marker, so the
    // guard rejects it. This is the dev-environment 500 the sse-gateway's
    // ownership gate saw on every call.
    const seed = await seedOrgFlowRun();
    try {
      await expect(flowRunRepo.findOne({ where: { flowRunId: seed.flowRunId }, select: { organizationId: true } })).rejects.toThrow(MissingOrgFilterError);
    } finally {
      await teardown(seed);
    }
  });

  describe('GREEN: fixed controller (QueryBuilder + @cross-org marker)', () => {
    let controller: InternalRunOwnerController;

    beforeEach(() => {
      // RES-SVC-12r: same repo for both roles — this spec runs against a live DB
      // with no replica, and findWithReplicaFallback skips the fallback query
      // when the two share a connection.
      controller = new InternalRunOwnerController(flowRunRepo, flowRunRepo);
    });

    it('getOwner resolves the organizationId without a MissingOrgFilterError', async () => {
      const seed = await seedOrgFlowRun();
      try {
        await expect(controller.getOwner(seed.flowRunId)).resolves.toEqual({ organizationId: seed.orgId });
      } finally {
        await teardown(seed);
      }
    });

    it('404s (not a MissingOrgFilterError 500) when the run does not exist', async () => {
      await expect(controller.getOwner(randomUUID())).rejects.toMatchObject({ status: 404 });
    });
  });
});
