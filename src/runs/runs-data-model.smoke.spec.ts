import { config as loadEnv } from 'dotenv';
loadEnv();

import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule, getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  Flow,
  FlowRun,
  Organization,
  Permission,
  RefreshTokenSession,
  Role,
  RoleMembership,
  RolePermission,
  RunPriorityTierENUM,
  RunStatusENUM,
  RunTriggerENUM,
  User,
} from '@integrationbuilder/shared-dto';

const ENTITIES = [
  Flow,
  FlowRun,
  Organization,
  Permission,
  RefreshTokenSession,
  Role,
  RoleMembership,
  RolePermission,
  User,
];

describe('runs data model — smoke', () => {
  let moduleRef: TestingModule;
  let orgRepo: Repository<Organization>;
  let flowRepo: Repository<Flow>;
  let runRepo: Repository<FlowRun>;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'postgres',
          host: process.env.DB_HOST ?? 'localhost',
          port: Number(process.env.DB_PORT ?? 5432),
          username: process.env.DB_USER ?? 'postgres',
          password: process.env.DB_PASSWORD ?? 'postgres',
          database: process.env.DB_NAME ?? 'integrationbuilder',
          entities: ENTITIES,
          synchronize: false,
          logging: false,
        }),
        TypeOrmModule.forFeature([Organization, Flow, FlowRun]),
      ],
    }).compile();

    orgRepo = moduleRef.get(getRepositoryToken(Organization));
    flowRepo = moduleRef.get(getRepositoryToken(Flow));
    runRepo = moduleRef.get(getRepositoryToken(FlowRun));
  });

  afterAll(async () => {
    await moduleRef?.close();
  });

  it('Organization carries the new concurrency + tier defaults', async () => {
    const org = await orgRepo.save(
      orgRepo.create({ name: 'smoke-org', slug: `smoke-${Date.now()}` }),
    );
    expect(org.runsMaxConcurrent).toBe(5);
    expect(org.runsPriorityTier).toBe(RunPriorityTierENUM.DEFAULT);
    await orgRepo.delete(org.organizationId);
  });

  it('Flow + FlowRun round-trip with parent-rerun chain', async () => {
    const org = await orgRepo.save(
      orgRepo.create({ name: 'smoke-org-2', slug: `smoke2-${Date.now()}` }),
    );
    const flowData = {
      nodes: [],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const flow = await flowRepo.save(
      flowRepo.create({
        organizationId: org.organizationId,
        name: 'smoke-flow',
        data: flowData,
      }),
    );

    const original = await runRepo.save(
      runRepo.create({
        organizationId: org.organizationId,
        flowId: flow.flowId,
        status: RunStatusENUM.FAILED,
        triggeredBy: RunTriggerENUM.API,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        attempt: 3,
        maxRetries: 3,
        autoRetry: true,
        inputs: { hello: 'world' },
        flowSnapshot: flowData,
        error: { type: 'BoomError', message: 'kaboom' },
      }),
    );

    const rerun = await runRepo.save(
      runRepo.create({
        organizationId: org.organizationId,
        flowId: flow.flowId,
        parentFlowRunId: original.flowRunId,
        status: RunStatusENUM.QUEUED,
        triggeredBy: RunTriggerENUM.MANUAL_RERUN,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        attempt: 1,
        maxRetries: 3,
        autoRetry: true,
        inputs: { hello: 'world' },
        flowSnapshot: flowData,
      }),
    );

    const reread = await runRepo.findOneOrFail({
      where: { flowRunId: rerun.flowRunId },
    });
    expect(reread.parentFlowRunId).toBe(original.flowRunId);
    expect(reread.status).toBe(RunStatusENUM.QUEUED);
    expect(reread.triggeredBy).toBe(RunTriggerENUM.MANUAL_RERUN);
    expect(reread.attempt).toBe(1);
    expect(reread.inputs).toEqual({ hello: 'world' });
    expect(reread.enqueuedAt).toBeInstanceOf(Date);

    // Cleanup: rerun depends on original (self-FK), so delete it first.
    await runRepo.delete(rerun.flowRunId);
    await runRepo.delete(original.flowRunId);
    await flowRepo.delete(flow.flowId);
    await orgRepo.delete(org.organizationId);
  });
});
