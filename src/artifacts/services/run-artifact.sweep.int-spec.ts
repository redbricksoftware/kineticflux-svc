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
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule, getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { Flow, FlowRun, Organization, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { RunArtifact } from '@kineticflux/shared-dto/run-artifact/run-artifact.entity';
import { DestinationKindENUM } from '@kineticflux/shared-dto/enums/index';
import { ENTITIES } from '../../app.module.js';
import { installMissingOrgFilterGuard, MissingOrgFilterError } from '../../assist/guards/missing-org-filter.guard.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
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
    service = new RunArtifactService(artifactRepo, artifactRepo, runRepo, { emit: (name: string, payload: Record<string, unknown>) => emitted.push({ name, payload }) } as unknown as KFEventEmitterV2, { deleteObject } as unknown as SignedUrlService);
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
    /** The next sweep, `days` later: the waiting times shrink instead of the clock moving. */
    const letDaysPass = (days: number, organizationId: string) => ds.query(`UPDATE "run_artifacts" SET "sweepRetryAt" = "sweepRetryAt" - $1 * interval '1 day' WHERE "organizationId" = $2`, [days, organizationId]);

    afterEach(() => {
      deleteObject.mockReset().mockResolvedValue('deleted');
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
      // A few are enough to know; the others wait with them.
      expect(deleteObject.mock.calls.filter(([org]) => org === broken.organizationId)).toHaveLength(5);
      await letDaysPass(1, broken.organizationId);
      deleteObject.mockClear();
      await service.sweepExpired();
      expect(deleteObject).not.toHaveBeenCalled();
    });

    it('reaches a working endpoint behind three of the same organization that do not answer', async () => {
      const org = await seedRun('dead');
      for (const n of ['dead1', 'dead2', 'dead3', 'works']) {
        await seedArtifact(org, { expiresAt: past, filename: n, destinationRef: ref(n) });
        // Falls due while the endpoint waits; must not use up the limit again.
        await seedArtifact(org, { expiresAt: new Date(Date.now() + 3_600_000), filename: `${n}-later`, destinationRef: ref(n) });
      }
      deleteObject.mockImplementation((_org: string, a: RunArtifact) => (a.filename.startsWith('dead') ? Promise.reject(new S3DeleteTimeoutError(20_000)) : Promise.resolve('deleted')));

      await service.sweepExpired();
      expect(await left(org.organizationId)).toContain('works');

      await letDaysPass(1, org.organizationId);
      await ds.query(`UPDATE "run_artifacts" SET "expiresAt" = $1 WHERE "organizationId" = $2`, [past, org.organizationId]);
      await service.sweepExpired();
      expect(await left(org.organizationId)).toEqual(['dead1', 'dead1-later', 'dead2', 'dead2-later', 'dead3', 'dead3-later']);
    });

    it('gets past objects that stay locked to the later ones of the same bucket, and waits longer each time', async () => {
      const org = await seedRun('locked');
      for (let i = 0; i < 6; i++) await seedArtifact(org, { expiresAt: past, filename: `locked${i}`, destinationRef: ref('one') });
      await seedArtifact(org, { expiresAt: past, filename: 'open', destinationRef: ref('one') });
      deleteObject.mockImplementation((_org: string, a: RunArtifact) => (a.filename.startsWith('locked') ? Promise.reject(new Error('AccessDenied')) : Promise.resolve('deleted')));

      for (let sweep = 0; sweep < 3; sweep++) {
        await service.sweepExpired();
        await letDaysPass(2, org.organizationId);
      }

      expect(await left(org.organizationId)).toEqual(['locked0', 'locked1', 'locked2', 'locked3', 'locked4', 'locked5']);
      const attempts: Array<{ sweepAttempts: number }> = await ds.query(`SELECT "sweepAttempts" FROM "run_artifacts" WHERE "organizationId" = $1 AND "filename" = 'locked0'`, [org.organizationId]);
      expect(attempts[0].sweepAttempts).toBe(2);
    });
  });
});
