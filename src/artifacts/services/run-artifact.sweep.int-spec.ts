import { config as loadEnv } from 'dotenv';
loadEnv();

/**
 * End-to-end proof that the retention sweep actually RUNS with the
 * MissingOrgFilter guard armed (F1), against the real migrated test DB.
 *
 * This is the test the unit specs structurally cannot be: they mock the repos,
 * so no SQL is ever produced and the guard — which inspects emitted SQL — has
 * nothing to inspect. That blind spot is precisely how the sweep shipped DEAD.
 * `run_artifacts` is in TENANT_SCOPED_TABLES and the sweep queries carry no
 * organizationId predicate, so without the `@cross-org:` marker the first
 * SELECT throws MissingOrgFilterError, ArtifactRetentionScheduler catches and
 * logs it, and the sweep silently no-ops in every environment where
 * NODE_ENV !== 'production' — dev, test, CI and staging.
 *
 * The guard is installed here exactly as `main.ts` installs it in the app.
 */
import { randomUUID } from 'node:crypto';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule, getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { Connector, ConnectorAuthTypeENUM, ConnectorCategoryENUM, Flow, FlowRun, Organization, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { RunArtifact } from '@kineticflux/shared-dto/run-artifact/run-artifact.entity';
import { DestinationKindENUM } from '@kineticflux/shared-dto/enums/index';
import { ENTITIES } from '../../app.module.js';
import { installMissingOrgFilterGuard, MissingOrgFilterError } from '../../assist/guards/missing-org-filter.guard.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { Redis } from 'ioredis';
import { PLATFORM_S3_SENTINEL } from '../artifact.constants.js';
import type { PlatformSettingsService } from '../../platform-settings/services/platform-settings.service.js';
import { PartitionsOverdueProbe } from '../../platform/health/probes/partitionArchival.probe.js';
import { PartitionArchivalService } from '../../platform/services/partitionArchival.service.js';
import type { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';
import { S3DeleteTimeoutError, SignedUrlService } from './signed-url.service.js';
import { RunArtifactService } from './run-artifact.service.js';

describe('RunArtifactService.sweepExpired — with the org-filter guard armed (F1)', () => {
  let moduleRef: TestingModule;
  let ds: DataSource;
  let orgRepo: Repository<Organization>;
  let flowRepo: Repository<Flow>;
  let runRepo: Repository<FlowRun>;
  let artifactRepo: Repository<RunArtifact>;
  let service: RunArtifactService;
  let emitted: Array<{ name: string; payload: Record<string, unknown> }>;
  let deleteObject: jest.Mock;

  const createdOrgIds: string[] = [];

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'postgres',
          host: process.env.DB_HOST ?? 'localhost',
          port: Number(process.env.DB_PORT ?? 5432),
          username: process.env.DB_USER ?? 'postgres',
          password: process.env.DB_PASSWORD ?? 'postgres',
          // svc-31-F5: default to the test DB, never the developer's dev DB.
          database: process.env.DB_NAME ?? 'kineticflux_svc_test',
          entities: ENTITIES,
          synchronize: false,
          logging: false,
        }),
        TypeOrmModule.forFeature([Organization, Flow, FlowRun, RunArtifact]),
      ],
    }).compile();

    ds = moduleRef.get(DataSource);
    // Exactly what main.ts does outside production.
    installMissingOrgFilterGuard(ds);

    orgRepo = moduleRef.get(getRepositoryToken(Organization));
    flowRepo = moduleRef.get(getRepositoryToken(Flow));
    runRepo = moduleRef.get(getRepositoryToken(FlowRun));
    artifactRepo = moduleRef.get(getRepositoryToken(RunArtifact));

    emitted = [];
    deleteObject = jest.fn().mockResolvedValue('deleted');
    // Same repository instance for the read and write slots: this suite has no
    // replica, and the point under test is the SQL, not the routing.
    service = new RunArtifactService(
      artifactRepo,
      artifactRepo,
      runRepo,
      { emit: (name: string, payload: Record<string, unknown>) => emitted.push({ name, payload }) } as unknown as KFEventEmitterV2,
      { deleteObject } as unknown as SignedUrlService,
      { getInt: (_key: string, fallback: number) => Promise.resolve(fallback) } as unknown as PlatformSettingsService,
    );
  });

  afterAll(async () => {
    for (const organizationId of createdOrgIds) {
      await ds.query(`DELETE FROM "run_artifacts" WHERE "organizationId" = $1`, [organizationId]);
      await ds.query(`DELETE FROM "flow_runs" WHERE "organizationId" = $1`, [organizationId]);
      await ds.query(`DELETE FROM "flows" WHERE "organizationId" = $1`, [organizationId]);
      await ds.query(`DELETE FROM "organizations" WHERE "organizationId" = $1`, [organizationId]);
    }
    await moduleRef?.close();
  });

  /** Seed one org + flow + run and return the run to hang artifacts off. */
  async function seedRun(tag: string): Promise<{ organizationId: string; flowRunId: string }> {
    const org = await orgRepo.save(orgRepo.create({ name: `sweep-${tag}`, slug: `sweep-${tag}-${Date.now()}` }));
    createdOrgIds.push(org.organizationId);
    const flow = await flowRepo.save(flowRepo.create({ organizationId: org.organizationId, name: `sweep-flow-${tag}` }));
    const run = await runRepo.save(
      runRepo.create({
        organizationId: org.organizationId,
        flowId: flow.flowId,
        status: RunStatusENUM.SUCCEEDED,
        triggeredBy: RunTriggerENUM.API,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        attempt: 1,
        maxRetries: 0,
        autoRetry: false,
        inputs: {},
        flowSnapshot: { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
      }),
    );
    return { organizationId: org.organizationId, flowRunId: run.flowRunId };
  }

  async function seedArtifact(where: { organizationId: string; flowRunId: string }, overrides: Partial<RunArtifact>): Promise<RunArtifact> {
    return await artifactRepo.save(
      artifactRepo.create({
        organizationId: where.organizationId,
        flowRunId: where.flowRunId,
        vertexId: 'v1',
        destinationKind: DestinationKindENUM.S3,
        destinationRef: { bucket: 'b', bucketKey: 'k', region: 'us-east-1', connectorInstanceId: 'ci-1' },
        filename: 'out.csv',
        mimeType: 'text/csv',
        sizeBytes: '10',
        checksum: 'abc',
        expiresAt: null,
        metadataJson: null,
        ...overrides,
      }),
    );
  }

  it('the guard IS armed in this suite — an unmarked cross-org read of run_artifacts throws', async () => {
    // Negative control. Without this, a sweep that quietly stopped emitting SQL
    // would still pass every assertion below.
    await expect(ds.query(`SELECT "runArtifactId" FROM "run_artifacts" LIMIT 1`)).rejects.toBeInstanceOf(MissingOrgFilterError);
  });

  it('sweeps expired S3 rows across MULTIPLE orgs without tripping the guard', async () => {
    const a = await seedRun('orga');
    const b = await seedRun('orgb');
    const past = new Date(Date.now() - 60_000);

    const expiredA = await seedArtifact(a, { expiresAt: past, filename: 'a.csv' });
    const expiredB = await seedArtifact(b, { expiresAt: past, filename: 'b.csv' });
    // Not yet expired — must survive.
    const liveA = await seedArtifact(a, { expiresAt: new Date(Date.now() + 3_600_000), filename: 'live.csv' });

    emitted.length = 0;
    const result = await service.sweepExpired();

    expect(result.s3SweepAborted).toBe(false);
    expect(result.deletedCount).toBeGreaterThanOrEqual(2);

    // Both orgs' expired rows are gone; the unexpired one is untouched.
    const remaining = await ds.query<Array<{ runArtifactId: string }>>(`/* @cross-org: test assertion */ SELECT "runArtifactId" FROM "run_artifacts" WHERE "runArtifactId" = ANY($1::uuid[])`, [
      [expiredA.runArtifactId, expiredB.runArtifactId, liveA.runArtifactId],
    ]);
    expect(remaining.map((r) => r.runArtifactId)).toEqual([liveA.runArtifactId]);

    const expiredIds = emitted.filter((e) => e.name === 'artifact.expired').map((e) => e.payload.runArtifactId);
    expect(expiredIds).toEqual(expect.arrayContaining([expiredA.runArtifactId, expiredB.runArtifactId]));
    // The S3 object removal really did precede each row delete.
    expect(deleteObject).toHaveBeenCalled();
  });

  it('sweeps aged SFTP/LOCAL_FS metadata rows without tripping the guard, and never calls the destination', async () => {
    const a = await seedRun('passive');
    // Older than the 365-day default passive retention window.
    const ancient = new Date(Date.now() - 400 * 24 * 60 * 60 * 1000);

    const sftp = await seedArtifact(a, { destinationKind: DestinationKindENUM.SFTP, filename: 'old.txt', expiresAt: null });
    const local = await seedArtifact(a, { destinationKind: DestinationKindENUM.LOCAL_FS, filename: 'old.log', expiresAt: null });
    // createdAt is a @CreateDateColumn, so backdate it in SQL.
    await ds.query(`/* @cross-org: test fixture backdating */ UPDATE "run_artifacts" SET "createdAt" = $1 WHERE "runArtifactId" = ANY($2::uuid[])`, [ancient, [sftp.runArtifactId, local.runArtifactId]]);

    deleteObject.mockClear();
    const result = await service.sweepExpired();

    expect(result.deletedCount).toBeGreaterThanOrEqual(2);
    const remaining = await ds.query<Array<{ runArtifactId: string }>>(`/* @cross-org: test assertion */ SELECT "runArtifactId" FROM "run_artifacts" WHERE "runArtifactId" = ANY($1::uuid[])`, [[sftp.runArtifactId, local.runArtifactId]]);
    expect(remaining).toEqual([]);
    // Passive rows are metadata-only — the destination is customer-owned.
    expect(deleteObject).not.toHaveBeenCalled();
  });

  it('the keyset cursor tie-break really fires for rows sharing a createdAt millisecond (F6)', async () => {
    const a = await seedRun('tiebreak');
    const past = new Date(Date.now() - 60_000);
    const rows = [await seedArtifact(a, { expiresAt: past, filename: 'tb-1.csv' }), await seedArtifact(a, { expiresAt: past, filename: 'tb-2.csv' }), await seedArtifact(a, { expiresAt: past, filename: 'tb-3.csv' })];
    const ids = rows.map((r) => r.runArtifactId);
    // Force all three onto the SAME microsecond — the worst case for the
    // cursor. With the old ms-truncating comparison the page could never
    // advance past this group.
    await ds.query(`/* @cross-org: test fixture */ UPDATE "run_artifacts" SET "createdAt" = '2026-01-01 00:00:00.123456+00' WHERE "runArtifactId" = ANY($1::uuid[])`, [ids]);

    const result = await service.sweepExpired();

    expect(result.s3SweepAborted).toBe(false);
    const remaining = await ds.query<Array<{ runArtifactId: string }>>(`/* @cross-org: test assertion */ SELECT "runArtifactId" FROM "run_artifacts" WHERE "runArtifactId" = ANY($1::uuid[])`, [ids]);
    expect(remaining).toEqual([]);
  });

  describe('rows that cannot be deleted (svc-902-01)', () => {
    const past = new Date(Date.now() - 60_000);
    const ref = (n: string) => ({ bucket: 'b', bucketKey: 'k', region: 'us-east-1', connectorInstanceId: `ci-${n}`, endpoint: `https://${n}.example.com` });
    const left = async (organizationId: string): Promise<string[]> => {
      const rows: Array<{ filename: string }> = await ds.query(`SELECT "filename" FROM "run_artifacts" WHERE "organizationId" = $1 ORDER BY "filename"`, [organizationId]);
      return rows.map((r) => r.filename);
    };
    /** The one key that the archiving writes and the probe reads. */
    const fakeRedis = (): Redis => {
      let stored: string | null = null;
      return { set: (_key: string, value: string) => Promise.resolve(void (stored = value)), get: () => Promise.resolve(stored) } as unknown as Redis;
    };
    const archiving = (redis: Redis) => {
      const events: unknown[][] = [];
      const lock = { acquire: () => Promise.resolve(true), release: () => Promise.resolve() } as unknown as RedisLeaderLockService;
      return { events, archival: new PartitionArchivalService(ds, lock, redis, { emit: (...event: unknown[]) => events.push(event) } as unknown as KFEventEmitterV2) };
    };
    /** The next sweep, `days` later: the waiting times shrink instead of the clock moving. */
    const letDaysPass = (days: number, organizationId: string) => ds.query(`UPDATE "run_artifacts" SET "sweepRetryAt" = "sweepRetryAt" - $1 * interval '1 day' WHERE "organizationId" = $2`, [days, organizationId]);

    let connectorId: string;
    beforeAll(async () => {
      // Of our own: a database that no svc has started on yet has none.
      const vendor = `sweep-${randomUUID()}`;
      ({ connectorId } = await ds.getRepository(Connector).save({ vendor, displayName: vendor, category: Object.values(ConnectorCategoryENUM)[0], authType: ConnectorAuthTypeENUM.API_KEY, allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY] }));
    });
    afterAll(() => ds.getRepository(Connector).delete({ connectorId }));

    afterEach(async () => {
      deleteObject.mockReset().mockResolvedValue('deleted');
      // Also when a test fails, or every later run on this database fails at CREATE TABLE.
      for (const i of [1, 2, 3]) await ds.query(`DROP TABLE IF EXISTS "run_artifacts_y1901m0${i}"`);
      await ds.query(`DELETE FROM "connector_instances" WHERE "connectorId" = $1`, [connectorId]);
    });

    it('reaches the rows of another organization behind 1,600 that fail', async () => {
      const broken = await seedRun('broken');
      const healthy = await seedRun('healthy');
      await ds.query(
        `INSERT INTO "run_artifacts" ("organizationId", "flowRunId", "vertexId", "destinationKind", "destinationRef", "filename", "mimeType", "sizeBytes", "checksum", "createdAt", "expiresAt")
         SELECT $1, $2, 'v1', 'S3', $3::jsonb, 'f' || g, 'text/csv', 1, 'abc', now() - interval '2 days', $4 FROM generate_series(1, 1600) g`,
        [broken.organizationId, broken.flowRunId, JSON.stringify(ref('gone')), past],
      );
      await seedArtifact(healthy, { expiresAt: past, filename: 'mine.csv' });
      deleteObject.mockImplementation((org: string) => Promise.resolve(org === broken.organizationId ? 'connector_gone' : 'deleted'));

      const result = await service.sweepExpired();

      expect(await left(healthy.organizationId)).toEqual([]);
      expect(result.s3SweepAborted).toBe(false);
      expect(await left(broken.organizationId)).toHaveLength(1600);
      // One is enough to know; the others wait with it.
      expect(deleteObject.mock.calls.filter(([org]) => org === broken.organizationId)).toHaveLength(1);
      await letDaysPass(1, broken.organizationId);
      deleteObject.mockClear();
      await service.sweepExpired();
      expect(deleteObject).not.toHaveBeenCalled();
    });

    it('reaches a working endpoint behind eight of the same organization that do not answer', async () => {
      const org = await seedRun('dead');
      const dead = Array.from({ length: 8 }, (_, i) => `dead${i}`);
      for (const n of [...dead, 'works']) {
        for (const file of ['a', 'b']) await seedArtifact(org, { expiresAt: past, filename: `${n}-${file}`, destinationRef: ref(n) });
        // Falls due while the endpoint waits; must not be asked for.
        await seedArtifact(org, { expiresAt: new Date(Date.now() + 3_600_000), filename: `${n}-later`, destinationRef: ref(n) });
      }
      deleteObject.mockImplementation((_org: string, a: RunArtifact) => (a.filename.startsWith('dead') ? Promise.reject(new S3DeleteTimeoutError(20_000)) : Promise.resolve('deleted')));

      await service.sweepExpired();
      expect((await left(org.organizationId)).filter((f) => f.startsWith('works'))).toEqual(['works-later']);

      await letDaysPass(1, org.organizationId);
      await ds.query(`UPDATE "run_artifacts" SET "expiresAt" = $1 WHERE "organizationId" = $2`, [past, org.organizationId]);
      deleteObject.mockClear();
      await service.sweepExpired();
      expect(deleteObject.mock.calls.map(([, a]) => (a as RunArtifact).filename)).toEqual(['works-later']);
      expect(await left(org.organizationId)).toHaveLength(24);
    });

    it.each([60, 200])('deletes the files of a bucket on the same day although %i in front of them are locked (svc-936-02)', async (count) => {
      const org = await seedRun(`locked${count}`);
      await ds.query(
        `INSERT INTO "run_artifacts" ("organizationId", "flowRunId", "vertexId", "destinationKind", "destinationRef", "filename", "mimeType", "sizeBytes", "checksum", "createdAt", "expiresAt")
         SELECT $1, $2, 'v1', 'S3', $3::jsonb, 'locked' || g, 'text/csv', 1, 'abc', now() - interval '2 days', $4 FROM generate_series(1, $5::int) g`,
        [org.organizationId, org.flowRunId, JSON.stringify(ref('one')), past, count],
      );
      for (const n of [1, 2, 3]) await seedArtifact(org, { expiresAt: past, filename: `open${n}`, destinationRef: ref('one') });
      const denied = Object.assign(new Error('AccessDenied'), { $metadata: { httpStatusCode: 403 } });
      deleteObject.mockImplementation((_org: string, a: RunArtifact) => (a.filename.startsWith('locked') ? Promise.reject(denied) : Promise.resolve('deleted')));

      await service.sweepExpired();
      const files = await left(org.organizationId);
      expect(files).toHaveLength(count);
      expect(files.every((f) => f.startsWith('locked'))).toBe(true);

      // They wait, twice as long each time.
      const waits = () => ds.query<Array<{ hours: number; n: number }>>(`SELECT round(extract(epoch FROM "sweepRetryAt" - now()) / 3600)::int AS hours, count(*)::int AS n FROM "run_artifacts" WHERE "organizationId" = $1 GROUP BY 1`, [org.organizationId]);
      expect(await waits()).toEqual([{ hours: 47, n: count }]);
      await letDaysPass(2, org.organizationId);
      await service.sweepExpired();
      expect(await waits()).toEqual([{ hours: 94, n: count }]);
    });

    // svc-945-01: a step trace of an older svc, a file of a deleted connection, a locked one.
    it('archives a partition although svc can never delete some of its files, says which it left, and raises an alert for those that S3 keeps', async () => {
      const org = await seedRun('stuck');
      const months = [
        ['1901-01-01', '1901-02-01'],
        ['1901-02-01', '1901-03-01'],
        ['1901-03-01', '1901-04-01'],
      ];
      for (const [i, [from, to]] of months.entries()) await ds.query(`CREATE TABLE "run_artifacts_y1901m0${i + 1}" PARTITION OF "run_artifacts" FOR VALUES FROM ('${from}') TO ('${to}')`);
      const partitions = async () => (await ds.query<Array<{ relname: string }>>(`SELECT relname FROM pg_class WHERE relkind = 'r' AND relname LIKE 'run_artifacts_y1901m%' ORDER BY 1`)).map((r) => r.relname);
      const [{ connectorInstanceId }]: Array<{ connectorInstanceId: string }> = await ds.query(`INSERT INTO "connector_instances" ("organizationId", "connectorId", "name") VALUES ($1, $2, 'bucket') RETURNING "connectorInstanceId"`, [
        org.organizationId,
        connectorId,
      ]);
      const at = (month: number) => new Date(Date.UTC(1901, month - 1, 15));
      const ref = (id: string, bucketKey: string) => ({ bucket: 'b', bucketKey, region: 'us-east-1', connectorInstanceId: id });
      await seedArtifact(org, { createdAt: at(1), vertexId: 'run', filename: 'trace', expiresAt: null, destinationRef: ref(PLATFORM_S3_SENTINEL, 'steps.jsonl'), metadataJson: { kind: 'step-trace' } });
      await seedArtifact(org, { createdAt: at(2), filename: 'gone', expiresAt: past, destinationRef: ref('99999999-9999-4999-8999-999999999999', 'gone.csv') });
      await seedArtifact(org, { createdAt: at(3), filename: 'locked', expiresAt: at(4), destinationRef: ref(connectorInstanceId, 'locked.csv') });
      const denied = Object.assign(new Error('AccessDenied'), { $metadata: { httpStatusCode: 403 } });
      deleteObject.mockImplementation((_org: string, a: RunArtifact) => (a.filename === 'trace' ? Promise.resolve('deleted') : a.filename === 'gone' ? Promise.resolve('connector_gone') : Promise.reject(denied)));

      const before = process.env.PARTITION_RETENTION_MONTHS;
      process.env.PARTITION_RETENTION_MONTHS = '1200';
      try {
        const redis = fakeRedis();
        const { archival, events } = archiving(redis);
        for (let round = 0; round < 3; round++) {
          for (let sweep = 0; sweep < 7; sweep++) {
            await service.sweepExpired();
            await letDaysPass(1, org.organizationId);
          }
          await archival.archiveOldPartitions();
        }
        expect(await partitions()).toEqual(['run_artifacts_y1901m03']);
        expect(events).toEqual([
          ['artifact.files_left', { organizationId: org.organizationId, connectorInstanceId: '99999999-9999-4999-8999-999999999999', bucket: 'b', endpoint: null, files: 1, bucketKeys: ['gone.csv'], partition: 'run_artifacts_y1901m02' }],
        ]);
        await expect(new PartitionsOverdueProbe(redis).probe()).resolves.toMatchObject({ status: 'down', errorSummary: '1 overdue: run_artifacts_y1901m03' });

        // Without the lock the next sweep deletes it, and the alert ends.
        deleteObject.mockResolvedValue('deleted');
        await letDaysPass(100, org.organizationId);
        await service.sweepExpired();
        await archival.archiveOldPartitions();
        expect(await partitions()).toEqual([]);
        await expect(new PartitionsOverdueProbe(redis).probe()).resolves.toEqual({ status: 'up' });
      } finally {
        if (before === undefined) delete process.env.PARTITION_RETENTION_MONTHS;
        else process.env.PARTITION_RETENTION_MONTHS = before;
      }
    });

    it('keeps the record of a file through the archiving of old partitions until the file is deleted (svc-936-02)', async () => {
      const org = await seedRun('archive');
      const createdAt = new Date(Date.UTC(1901, 0, 15));
      await ds.query(`CREATE TABLE "run_artifacts_y1901m01" PARTITION OF "run_artifacts" FOR VALUES FROM ('1901-01-01') TO ('1901-02-01')`);
      const partitions = () => ds.query<unknown[]>(`SELECT 1 FROM pg_class WHERE relname = 'run_artifacts_y1901m01'`);
      // So old that only this partition is archived, whatever else is in the database.
      const before = process.env.PARTITION_RETENTION_MONTHS;
      process.env.PARTITION_RETENTION_MONTHS = '1200';
      try {
        const redis = fakeRedis();
        const { archival } = archiving(redis);
        await seedArtifact(org, { expiresAt: past, filename: 'locked', createdAt, destinationRef: { bucket: 'b', bucketKey: 'k', region: 'us-east-1', connectorInstanceId: PLATFORM_S3_SENTINEL } });
        await archival.archiveOldPartitions();
        expect(await left(org.organizationId)).toEqual(['locked']);
        // It has only just expired: nothing to worry about yet.
        await expect(new PartitionsOverdueProbe(redis).probe()).resolves.toEqual({ status: 'up' });

        await service.sweepExpired();
        await archival.archiveOldPartitions();
        expect(await partitions()).toEqual([]);
      } finally {
        if (before === undefined) delete process.env.PARTITION_RETENTION_MONTHS;
        else process.env.PARTITION_RETENTION_MONTHS = before;
      }
    });
  });
});
