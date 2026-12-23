/**
 * E2e test: StepTraceFlushService against real Postgres + real Redis.
 *
 * SVC-TEST-010: the S3 PutObject call is stubbed via an overridden
 * S3ArtifactStore provider rather than requiring a live S3/LocalStack target,
 * so the positive path (JSONL flush -> run_artifacts row -> Redis XDEL) runs
 * unconditionally in CI instead of being gated on KF_S3_BUCKET (which the CI
 * e2e job never sets, so the positive path was previously skipped in every
 * run). Everything except the literal S3 network call is real: Postgres,
 * Redis, the consumer, and RunArtifactService. S3ArtifactStore's own upload()
 * mechanics (PutObjectCommand construction, timeouts) are covered separately
 * by s3-artifact-store.service.spec.ts.
 *
 * Per memory feedback_jest-db-name-import-time: both NODE_ENV=test AND
 * DB_NAME=kineticflux_svc_test must be set in the env, not in beforeAll.
 *
 * Run: NODE_ENV=test DB_NAME=kineticflux_svc_test npx jest test/runEvents/step-trace-flush.e2e-spec --runInBand
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource, Repository } from 'typeorm';
import { FlowRun, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { RunArtifact } from '@kineticflux/shared-dto/run-artifact/run-artifact.entity';
import { Redis } from 'ioredis';
import { AppModule } from '../../src/app.module.js';
import { IB_REDIS_CLIENT } from '../../src/runEvents/services/runEvents.service.js';
import { RUN_EVENTS_CONSUMER_GROUP, RUN_EVENTS_STREAM_KEY } from '../../src/runEvents/runEvents.constants.js';
import { RunEventsConsumerService } from '../../src/runEvents/services/runEventsConsumer.service.js';
import { S3ArtifactStore, type S3UploadInput, type S3UploadResult } from '../../src/artifacts/services/s3-artifact-store.service.js';
import { seedOrgAndFlow, deleteSeededOrg } from '../helpers/seedFixtures.js';

const FAKE_S3_BUCKET = 'e2e-fake-step-trace-bucket';

describe('StepTraceFlushService e2e', () => {
  let app: INestApplication;
  let ds: DataSource;
  let redis: Redis;
  let consumer: RunEventsConsumerService;
  let artifactRepo: Repository<RunArtifact>;
  let s3UploadMock: jest.Mock<Promise<S3UploadResult>, [S3UploadInput]>;

  beforeAll(async () => {
    s3UploadMock = jest.fn((input: S3UploadInput) => Promise.resolve({ bucket: FAKE_S3_BUCKET, key: input.key, region: 'us-east-1' }));

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(S3ArtifactStore)
      .useValue({ upload: s3UploadMock, delete: () => Promise.resolve(), isConfigured: () => true, onModuleDestroy: () => undefined })
      .compile();

    app = moduleRef.createNestApplication();
    await app.init();

    ds = app.get(DataSource);
    redis = moduleRef.get<Redis>(IB_REDIS_CLIENT, { strict: false });
    consumer = moduleRef.get(RunEventsConsumerService);
    artifactRepo = ds.getRepository(RunArtifact);
  });

  afterAll(async () => {
    await app?.close();
  });

  // Helper to seed a FlowRun in RUNNING state
  async function seedFlowRun(orgId: string, flowId: string): Promise<FlowRun> {
    const repo = ds.getRepository(FlowRun);
    return repo.save(
      repo.create({
        organizationId: orgId,
        flowId,
        status: RunStatusENUM.RUNNING,
        triggeredBy: RunTriggerENUM.API,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        attempt: 1,
        maxRetries: 3,
        autoRetry: false,
        inputs: {},
        flowSnapshot: { nodes: [], edges: [] },
      }),
    );
  }

  it('flushes JSONL artifact when run-finished fires for a run with content events', async () => {
    const { org, flow } = await seedOrgAndFlow(ds);
    const run = await seedFlowRun(org.organizationId, flow.flowId);
    const runId = run.flowRunId;
    s3UploadMock.mockClear();

    try {
      // 1. Seed 3 content events into the shared Redis stream
      await redis.xadd(
        RUN_EVENTS_STREAM_KEY,
        '*',
        'event',
        JSON.stringify({
          type: 'vertex-content-block',
          category: 'content',
          runId,
          vertexId: 'agent-1',
          ts: '2026-05-23T21:14:32.001Z',
          block: { type: 'text-delta', text: 'step a' },
        }),
      );
      await redis.xadd(
        RUN_EVENTS_STREAM_KEY,
        '*',
        'event',
        JSON.stringify({
          type: 'vertex-content-block',
          category: 'content',
          runId,
          vertexId: 'agent-1',
          ts: '2026-05-23T21:14:32.050Z',
          block: { type: 'tool-use', toolCallId: 'c1', toolName: 'weather', toolInput: { city: 'Boston' } },
        }),
      );
      await redis.xadd(
        RUN_EVENTS_STREAM_KEY,
        '*',
        'event',
        JSON.stringify({
          type: 'vertex-content-block',
          category: 'content',
          runId,
          vertexId: 'agent-1',
          ts: '2026-05-23T21:14:32.100Z',
          block: { type: 'tool-result', toolCallId: 'c1', output: { tempF: 68 }, durationMs: 49 },
        }),
      );

      // The consumer handles the first two; another replica has the third and has not got to it.
      await redis.xgroup('CREATE', RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, '0').catch(() => undefined);
      const read = (await redis.xreadgroup('GROUP', RUN_EVENTS_CONSUMER_GROUP, 'replica', 'COUNT', 100, 'STREAMS', RUN_EVENTS_STREAM_KEY, '>')) as Array<[string, Array<[string, string[]]>]>;
      for (const [id, fields] of read[0][1].slice(0, 2)) await consumer.processEntry(id, fields);

      // 2. Process a run-finished event through the consumer (simulates
      //    what the XREADGROUP loop does when the runner emits run-finished)
      await consumer.processEntry('9999999999999-0', [
        'event',
        JSON.stringify({
          type: 'run-finished',
          category: 'terminal',
          runId,
          ts: '2026-05-23T21:14:32.200Z',
          status: 'SUCCEEDED',
        }),
      ]);

      // It is stored behind the consumer, and the index of its content goes last. (svc-1014-01)
      for (let i = 0; i < 100 && (await redis.exists(`${RUN_EVENTS_STREAM_KEY}:content:${runId}`)); i++) await new Promise((r) => setTimeout(r, 50));

      // 3. Assert one run_artifacts row exists with metadataJson.kind === 'step-trace'
      const row = await artifactRepo.findOne({
        where: { flowRunId: runId, organizationId: org.organizationId },
      });
      expect(row).toBeDefined();
      expect(row!.vertexId).toBe('run');
      expect((row!.metadataJson as { kind: string }).kind).toBe('step-trace');
      expect((row!.metadataJson as { schemaVersion: number }).schemaVersion).toBe(1);
      expect(row!.mimeType).toBe('application/x-ndjson');
      expect(row!.filename).toBe('steps.jsonl');

      // Verify JSONL body contains all 3 events (check sizeBytes > 0)
      expect(Number(row!.sizeBytes)).toBeGreaterThan(0);

      // Assert the S3 upload was invoked with the expected key + all 3 events
      // serialized into the JSONL body (the mocked boundary — see file header).
      expect(s3UploadMock).toHaveBeenCalledTimes(1);
      const uploadCall = s3UploadMock.mock.calls[0][0];
      expect(uploadCall.key).toBe(`step-traces/${org.organizationId}/${runId}/${row!.checksum}.jsonl`);
      expect(uploadCall.mimeType).toBe('application/x-ndjson');
      const jsonlLines = uploadCall.body.toString('utf8').split('\n');
      expect(jsonlLines).toHaveLength(3);

      // 4. Assert Redis stream's content events for this run were XDEL'd
      const remaining = await (redis.xrange(RUN_EVENTS_STREAM_KEY, '-', '+') as Promise<Array<[string, string[]]>>);
      const contentRemaining = remaining.filter(([, fs]) => {
        const eventIdx = fs.indexOf('event');
        if (eventIdx < 0) return false;
        try {
          const ev = JSON.parse(fs[eventIdx + 1]) as { category?: string; runId?: string };
          return ev.category === 'content' && ev.runId === runId;
        } catch {
          return false;
        }
      });
      expect(contentRemaining).toHaveLength(0);
      expect(await redis.exists(`${RUN_EVENTS_STREAM_KEY}:content:${runId}`)).toBe(0);
    } finally {
      // Cleanup: remove run_artifacts rows for this run, then the flow run and org
      await artifactRepo.delete({ flowRunId: runId });
      await ds.getRepository(FlowRun).delete({ flowRunId: runId });
      await deleteSeededOrg(ds, org.organizationId);
      // Clean up the Redis stream entries we added (best-effort)
      await redis.del(RUN_EVENTS_STREAM_KEY).catch(() => {});
    }
  });

  it('StepTraceFlushService no-ops cleanly on runs with zero content events', async () => {
    const { org, flow } = await seedOrgAndFlow(ds);
    const run = await seedFlowRun(org.organizationId, flow.flowId);

    try {
      await redis.xgroup('CREATE', RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, '0', 'MKSTREAM').catch(() => undefined);
      // No content events added — just fire run-finished
      await consumer.processEntry('8888888888888-0', [
        'event',
        JSON.stringify({
          type: 'run-finished',
          category: 'terminal',
          runId: run.flowRunId,
          ts: '2026-05-23T21:14:32.200Z',
          status: 'SUCCEEDED',
        }),
      ]);

      // No artifact row should exist
      const row = await artifactRepo.findOne({
        where: { flowRunId: run.flowRunId, organizationId: org.organizationId },
      });
      expect(row).toBeNull();
    } finally {
      await ds.getRepository(FlowRun).delete({ flowRunId: run.flowRunId });
      await deleteSeededOrg(ds, org.organizationId);
      // Symmetry with the S3-gated test: clear the shared stream key so
      // leftover entries do not bleed into subsequent suites.
      await redis.del(RUN_EVENTS_STREAM_KEY).catch(() => {});
    }
  });
});
