import { config as loadEnv } from 'dotenv';
loadEnv();

import { randomUUID } from 'node:crypto';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule, getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import type { Redis } from 'ioredis';
import { Flow, FlowRun, Organization, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { ENTITIES } from '../../app.module.js';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { installMissingOrgFilterGuard, MissingOrgFilterError } from '../../assist/guards/missing-org-filter.guard.js';
import { InternalRunTerminalController } from './internalRunTerminal.controller.js';

/**
 * Real-Postgres proof for the dev-environment 500 fix: the runner's terminal
 * POST resolves its FlowRun row by flowRunId ALONE (cross-org by design, see
 * the security comment in internalRunTerminal.controller.ts), which the
 * dev/CI `installMissingOrgFilterGuard` used to reject outright because the
 * emitted SQL touched tenant-scoped `flow_runs`/`flows` with no
 * organizationId predicate. Fixed by converting the lookup to a QueryBuilder
 * carrying a `@cross-org:` comment marker (the guard's documented opt-out).
 *
 * Run via `npm run test:int`.
 */
describe('InternalRunTerminalController — @cross-org fix (real DB, dev org-filter guard installed)', () => {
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

    // Install the dev-only org-filter guard on the (single) DataSource — exactly
    // what app boot does in dev/CI/staging (src/main.ts). This is the
    // regression guard for the @cross-org fix below.
    installMissingOrgFilterGuard(moduleRef.get<DataSource>(getDataSourceToken()));
  });

  afterAll(async () => {
    await moduleRef?.close();
  });

  async function seedOrgFlowRun(status: RunStatusENUM = RunStatusENUM.FAILED): Promise<{ orgId: string; flowId: string; flowRunId: string }> {
    const org = await orgRepo.save(orgRepo.create({ name: 'terminal-org', slug: `terminal-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` }));
    const flow = await flowRepo.save(flowRepo.create({ organizationId: org.organizationId, name: 'terminal-flow', isActive: true }));
    const run = await flowRunRepo.save(
      flowRunRepo.create({
        organizationId: org.organizationId,
        flowId: flow.flowId,
        status,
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

  it('RED (pre-fix query shape): findOne({where:{flowRunId}, relations:{flow:true}}) throws MissingOrgFilterError under the dev guard', async () => {
    // This reproduces the EXACT query the controller issued before the fix
    // (see git history of internalRunTerminal.controller.ts). It has no
    // organizationId predicate on the tenant-scoped flow_runs/flows tables and
    // no @cross-org marker, so the guard rejects it — this is the dev-environment
    // 500 the runner saw on every terminal POST.
    const seed = await seedOrgFlowRun();
    try {
      await expect(flowRunRepo.findOne({ where: { flowRunId: seed.flowRunId }, relations: { flow: true } })).rejects.toThrow(MissingOrgFilterError);
    } finally {
      await teardown(seed);
    }
  });

  describe('GREEN: fixed controller (QueryBuilder + @cross-org marker)', () => {
    let controller: InternalRunTerminalController;
    let events: { sendMessage: jest.Mock };
    let redis: Redis;

    beforeEach(() => {
      events = { sendMessage: jest.fn().mockResolvedValue(undefined) };
      redis = { set: jest.fn().mockResolvedValue('OK') } as unknown as Redis;
      controller = new InternalRunTerminalController(flowRunRepo, events as unknown as KFEventEmitterV2, redis);
    });

    it('postTerminal resolves without MissingOrgFilterError and emits the terminal event with the joined flow name', async () => {
      const seed = await seedOrgFlowRun(RunStatusENUM.FAILED);
      try {
        await expect(
          controller.postTerminal(seed.flowRunId, {
            organizationId: seed.orgId,
            flowId: seed.flowId,
            status: 'FAILED',
            errorType: 'COMPONENT_ERROR',
            errorMessage: 'boom',
            finishedAt: new Date().toISOString(),
          }),
        ).resolves.toBeUndefined();
        expect(events.sendMessage).toHaveBeenCalledWith(
          'run.failed',
          expect.objectContaining({
            organizationId: seed.orgId,
            flowId: seed.flowId,
            flowRunId: seed.flowRunId,
            flowName: 'terminal-flow',
          }),
        );
      } finally {
        await teardown(seed);
      }
    });

    it('404s (not a MissingOrgFilterError 500) when the run does not exist', async () => {
      const missingFlowRunId = randomUUID();
      await expect(
        controller.postTerminal(missingFlowRunId, {
          organizationId: randomUUID(),
          flowId: randomUUID(),
          status: 'FAILED',
          finishedAt: new Date().toISOString(),
        }),
      ).rejects.toMatchObject({ status: 404 });
      expect(events.sendMessage).not.toHaveBeenCalled();
    });

    it('cross-org mismatch (XC-org-scoping-F2): the row still resolves under the guard, then 404s on the post-fetch org check', async () => {
      const seed = await seedOrgFlowRun(RunStatusENUM.FAILED);
      try {
        await expect(
          controller.postTerminal(seed.flowRunId, {
            organizationId: randomUUID(), // wrong org in the body
            flowId: seed.flowId,
            status: 'FAILED',
            finishedAt: new Date().toISOString(),
          }),
        ).rejects.toMatchObject({ status: 404 });
        expect(events.sendMessage).not.toHaveBeenCalled();
      } finally {
        await teardown(seed);
      }
    });
  });
});
