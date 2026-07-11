import { config as loadEnv } from 'dotenv';
loadEnv();

import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule, getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { Flow, FlowRun, Organization, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { ENTITIES } from '../../app.module.js';
import { installMissingOrgFilterGuard, MissingOrgFilterError } from '../../assist/guards/missing-org-filter.guard.js';

/**
 * Real-Postgres proof for a defect-class sweep finding discovered alongside the
 * internalRunTerminal/internalRunOwner dev-500 fix: `AdpProxyService.executeForRun`'s
 * bootstrap lookup ("derive org from the run — G2 IDOR pattern") resolved its
 * FlowRun row by flowRunId ALONE with no organizationId predicate and no
 * `@cross-org` marker — the exact same shape that made the runner's terminal
 * POST 500 in dev. Fixed by adding the `comment: '@cross-org: ...'`
 * FindOneOptions field (see adpProxy.service.ts `executeForRun` step 3).
 *
 * This exercises the query shape directly against the real, guard-installed
 * repository rather than standing up the full AdpProxyService (which needs
 * Vault, SecretRefService, and ConnectorRegistryService — already covered by
 * adpProxy.service.spec.ts's mocked-repo unit suite for the business logic).
 * The bug and the fix live entirely in this one query's shape.
 *
 * Run via `npm run test:int`.
 */
describe('AdpProxyService.executeForRun bootstrap query — @cross-org sweep fix (real DB, dev org-filter guard installed)', () => {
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

    flowRunRepo = moduleRef.get(getRepositoryToken(FlowRun));
    orgRepo = moduleRef.get(getRepositoryToken(Organization));
    flowRepo = moduleRef.get(getRepositoryToken(Flow));

    installMissingOrgFilterGuard(moduleRef.get<DataSource>(getDataSourceToken()));
  });

  afterAll(async () => {
    await moduleRef?.close();
  });

  async function seedOrgFlowRun(): Promise<{ orgId: string; flowId: string; flowRunId: string }> {
    const org = await orgRepo.save(orgRepo.create({ name: 'adp-org', slug: `adp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` }));
    const flow = await flowRepo.save(flowRepo.create({ organizationId: org.organizationId, name: 'adp-flow', isActive: true }));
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
    await flowRunRepo.delete({ flowRunId: ids.flowRunId, organizationId: ids.orgId });
    await flowRepo.delete({ flowId: ids.flowId, organizationId: ids.orgId });
    await orgRepo.delete({ organizationId: ids.orgId });
  }

  it('RED (pre-fix query shape): findOne({where:{flowRunId}, select:{...}}) throws MissingOrgFilterError under the dev guard', async () => {
    const seed = await seedOrgFlowRun();
    try {
      await expect(flowRunRepo.findOne({ where: { flowRunId: seed.flowRunId }, select: { flowRunId: true, organizationId: true } })).rejects.toThrow(MissingOrgFilterError);
    } finally {
      await teardown(seed);
    }
  });

  it('GREEN (post-fix query shape): findOne({..., comment: "@cross-org: ..."}) resolves without MissingOrgFilterError', async () => {
    const seed = await seedOrgFlowRun();
    try {
      // Exact shape now in adpProxy.service.ts executeForRun step 3.
      const run = await flowRunRepo.findOne({
        where: { flowRunId: seed.flowRunId },
        select: { flowRunId: true, organizationId: true },
        comment: '@cross-org: bootstrap lookup of org from runId (adp-request)',
      });
      expect(run).not.toBeNull();
      expect(run?.organizationId).toBe(seed.orgId);
    } finally {
      await teardown(seed);
    }
  });
});
