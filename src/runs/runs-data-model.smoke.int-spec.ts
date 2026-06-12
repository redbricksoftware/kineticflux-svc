import { config as loadEnv } from 'dotenv';
loadEnv();

import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule, getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Flow, FlowRun, Organization, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { ENTITIES } from '../app.module.js';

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
          // svc-31-F5: default to the test DB name rather than the live dev DB so
          // a hand-run `jest <file>` without the npm test:int script does not
          // accidentally round-trip rows through the developer's `kineticflux` DB.
          // The assertTestDb backstop (setup-env-vars.ts) is still the primary guard,
          // but belt-and-braces default eliminates the silent footgun.
          database: process.env.DB_NAME ?? 'kineticflux_svc_test',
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
    const org = await orgRepo.save(orgRepo.create({ name: 'smoke-org', slug: `smoke-${Date.now()}` }));
    expect(org.runsMaxConcurrent).toBe(5);
    expect(org.runsPriorityTier).toBe(RunPriorityTierENUM.DEFAULT);
    await orgRepo.delete(org.organizationId);
  });

  it('Flow + FlowRun round-trip with parent-rerun chain', async () => {
    const org = await orgRepo.save(orgRepo.create({ name: 'smoke-org-2', slug: `smoke2-${Date.now()}` }));
    const flow = await flowRepo.save(
      flowRepo.create({
        organizationId: org.organizationId,
        name: 'smoke-flow',
      }),
    );
    // Flow.data was retired in the FlowVersion split; the smoke test now uses
    // an empty FlowGraph directly on FlowRun.flowSnapshot.
    const flowSnapshot = {
      nodes: [],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };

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
        flowSnapshot,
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
        flowSnapshot,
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

  it('H5: heavy jsonb columns are select:false — omitted by default, loaded via addSelect', async () => {
    const org = await orgRepo.save(orgRepo.create({ name: 'smoke-org-3', slug: `smoke3-${Date.now()}` }));
    const flow = await flowRepo.save(flowRepo.create({ organizationId: org.organizationId, name: 'smoke-flow-h5' }));
    const flowSnapshot = { nodes: [{ id: 'n1' }], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };

    const saved = await runRepo.save(
      runRepo.create({
        organizationId: org.organizationId,
        flowId: flow.flowId,
        status: RunStatusENUM.SUCCEEDED,
        triggeredBy: RunTriggerENUM.API,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        attempt: 1,
        maxRetries: 3,
        autoRetry: true,
        inputs: { hello: 'world' },
        flowSnapshot,
        result: { outputs: { n1: { ok: true } } },
        vertexConfigHashes: { n1: 'hash-1' },
        seedOutputs: { n1: { seeded: 1 } },
        error: { type: 'BoomError', message: 'kaboom' },
      }),
    );

    // A default findOne() must NOT drag the four heavy jsonb columns off TOAST…
    const lean = await runRepo.findOneOrFail({ where: { flowRunId: saved.flowRunId } });
    expect(lean.flowSnapshot).toBeUndefined();
    expect(lean.result).toBeUndefined();
    expect(lean.vertexConfigHashes).toBeUndefined();
    expect(lean.seedOutputs).toBeUndefined();
    // …but the small, list-visible columns stay selected.
    expect(lean.inputs).toEqual({ hello: 'world' });
    expect(lean.error).toEqual({ type: 'BoomError', message: 'kaboom' });

    // An explicit addSelect re-includes them (the run-detail / executor pattern).
    const full = await runRepo.createQueryBuilder('run').where('run.flowRunId = :id', { id: saved.flowRunId }).addSelect(['run.flowSnapshot', 'run.result', 'run.seedOutputs', 'run.vertexConfigHashes']).getOneOrFail();
    expect(full.flowSnapshot).toEqual(flowSnapshot);
    expect(full.result).toEqual({ outputs: { n1: { ok: true } } });
    expect(full.vertexConfigHashes).toEqual({ n1: 'hash-1' });
    expect(full.seedOutputs).toEqual({ n1: { seeded: 1 } });

    await runRepo.delete(saved.flowRunId);
    await flowRepo.delete(flow.flowId);
    await orgRepo.delete(org.organizationId);
  });
});
