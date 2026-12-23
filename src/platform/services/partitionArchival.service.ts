import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import type { Redis } from 'ioredis';
import { DataSource, QueryRunner } from 'typeorm';
import { PLATFORM_S3_SENTINEL } from '../../artifacts/artifact.constants.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SHARED_REDIS_CLIENT } from '../../shared/shared.constants.js';
import { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';

const PARENT_TABLES = ['flow_runs', 'flow_run_vertex_results', 'run_artifacts'] as const;

// Lock held for the duration of a full archival run.
// svc-27-F3: DETACH PARTITION takes an ACCESS EXCLUSIVE lock and can block
// behind long-running readers for tens of seconds per partition.  With up to
// 3 parent tables × retentionMonths partitions each, a heavily-loaded cluster
// could exceed the old 10-minute TTL.  60 minutes gives a safe single-run
// budget; the lock is explicitly released (never double-run under normal
// operation) and even a 60-minute budget is hit only
// by an extreme backlog.  This does NOT replace a proper per-partition lock
// heartbeat — that is a future improvement if the retention window grows.
const LOCK_NAME = 'partition:archival-leader';
const LOCK_TTL_MS = 60 * 60_000; // 60 minutes

// SVC-PERF-055: DETACH PARTITION takes an ACCESS EXCLUSIVE lock. With no
// lock_timeout it queues behind (and then blocks) all live run-table traffic
// for however long the conflicting readers/writers run. Bound it: if the DETACH
// cannot get its lock within this window it fails fast, the per-partition catch
// rolls back and continues, and the partition is retried on the next daily
// run — far better than stalling production run traffic. Kept conservative.
// Exported so PartitionMaintenanceService's self-heal DETACH reuses the exact
// same bound (single source of truth) rather than inventing a second value.
//
// WS-A follow-up: was a hardcoded '5s' string. `requirePosIntEnv` throws
// FAIL-CLOSED at construction on a malformed operator-set value (never on
// runtime data state — see its own doc comment), consistent with every other
// destructive-DDL-guarding knob in this file (retentionMonths above). Unit is
// whole seconds — Postgres's `SET LOCAL lock_timeout` GUC accepts a bare
// integer as milliseconds, so the exported string is built as `${n}s` to keep
// operator input in the more intuitive unit.
const DETACH_LOCK_TIMEOUT_SECONDS = requirePosIntEnv('PARTITION_DETACH_LOCK_TIMEOUT_SECONDS', process.env.PARTITION_DETACH_LOCK_TIMEOUT_SECONDS, 5);
export const DETACH_LOCK_TIMEOUT = `${DETACH_LOCK_TIMEOUT_SECONDS}s`;

/** What the last run left behind; PartitionArchivalProbe and PartitionsOverdueProbe turn it into alerts. */
export const ARCHIVAL_RESULT_KEY = 'kf:partition-archival:result';
export interface ArchivalResult {
  at: string;
  /** Partitions that should have been gone OVERDUE_AFTER_DAYS ago. */
  overdue: string[];
}

/** Null before the first run, and while Redis does not answer: the Redis probes report that. */
export async function readArchivalResult(redis: Redis): Promise<ArchivalResult | null> {
  const stored = await redis.get(ARCHIVAL_RESULT_KEY).catch(() => null);
  return stored ? (JSON.parse(stored) as ArchivalResult) : null;
}

/** The daily sweep has had this many tries at a file that expired, and the archiving at a partition. */
const OVERDUE_AFTER_DAYS = 7;

/** The files of one S3 destination of an organization that a partition has the record of. */
interface StoredFiles {
  organizationId: string;
  connectorInstanceId: string | null;
  bucket: string | null;
  endpoint: string | null;
  /** The connection was deleted, or the row does not say where the file is: svc can never delete it. */
  unreachable: boolean;
  files: number;
  /** Those that expired OVERDUE_AFTER_DAYS ago or never do. */
  stuck: number;
  bucketKeys: string[];
}

@Injectable()
export class PartitionArchivalService {
  private readonly logger = new Logger(PartitionArchivalService.name);
  // SVC-BUG-208: fail CLOSED on a malformed value. The old `Number(env ?? 6)` fails
  // OPEN — `"6 months"` → NaN, `""` → 0 — and a NaN cutoff made `partDate >= cutoff`
  // false for EVERY partition, DETACH+DROPping all three tables including the live
  // month. Refuse to construct (and therefore to boot) on a bad operator-set value
  // rather than silently run destructive DDL with a wrong retention.
  private readonly retentionMonths = requirePosIntEnv('PARTITION_RETENTION_MONTHS', process.env.PARTITION_RETENTION_MONTHS, 6);

  constructor(
    private readonly dataSource: DataSource,
    private readonly leaderLock: RedisLeaderLockService,
    @Inject(SHARED_REDIS_CLIENT) private readonly redis: Redis,
    private readonly events: KFEventEmitterV2,
  ) {}

  // Partitions fall due on the 1st of a month. Every day, because one that had to be kept or
  // could not get its lock should not wait for the next month. (svc-945-01)
  @Cron('0 2 * * *')
  async archiveOldPartitions(): Promise<void> {
    // Multi-pod safety: only one svc replica performs partition archival per run.
    // Treat a Redis error as "skip this tick" so a transient Redis outage does
    // not allow multiple pods to run destructive DDL concurrently.
    const won = await this.leaderLock.acquire(LOCK_NAME, LOCK_TTL_MS).catch(() => false);
    if (!won) return;

    // SVC-BUG-207: normalize the cutoff to the FIRST-OF-MONTH at local midnight so
    // it compares apples-to-apples with `partDate` (also first-of-month midnight).
    // The old `new Date(); setMonth(m - retention)` kept the 02:00 cron wall-clock,
    // making the cutoff 2h *younger* than the boundary-month partition — which then
    // failed `partDate >= cutoff` and was DETACH+DROPped a full month early on every
    // run (effective retention floor = retentionMonths − 1, irreversible data loss).
    // Constructing from (year, monthIndex - retention, 1) also handles month
    // underflow correctly (e.g. monthIndex -2 → November of the prior year).
    const now = new Date();
    const cutoff = new Date(now.getFullYear(), now.getMonth() - this.retentionMonths, 1);

    const overdue: string[] = [];
    const qr = this.dataSource.createQueryRunner();
    await qr.connect();
    try {
      for (const table of PARENT_TABLES) {
        const partitions = (await qr.query(
          `
          SELECT inhrelid::regclass::text AS partition_name
          FROM pg_inherits
          WHERE inhparent = $1::regclass
        `,
          [`"${table}"`],
        )) as Array<{ partition_name: string }>;

        for (const row of partitions) {
          const name: string = row.partition_name;
          // Skip default partition
          if (name.endsWith('_default')) continue;
          // Extract YYYY and MM from partition name pattern: {table}_y{YYYY}m{MM}
          const match = name.match(/_y(\d{4})m(\d{2})$/);
          if (!match) continue;
          const partDate = new Date(Number(match[1]), Number(match[2]) - 1, 1);
          if (partDate >= cutoff) continue;

          // Quote the identifier from pg_inherits before interpolating it into
          // DDL. `name` comes from regclass::text and is matched against a strict
          // pattern above, but DETACH/DROP take a raw identifier (not a bind
          // param), so quote defensively (escape embedded double-quotes) to keep
          // this injection-safe even if the source ever widens.
          const safeName = `"${name.replace(/"/g, '""')}"`;
          this.logger.log(`Archiving partition ${name} (older than ${this.retentionMonths} months)`);

          // Wrap DETACH + DROP in an explicit transaction per-partition so a
          // partial failure leaves the table in a consistent state. DETACH is
          // transactional in Postgres; if the DROP fails the DETACH is rolled back.
          try {
            await qr.startTransaction();
            // SVC-PERF-055: bound the ACCESS EXCLUSIVE lock wait to this txn so a
            // DETACH that can't acquire it fails fast instead of blocking live
            // run-table traffic. SET LOCAL scopes it to the current transaction.
            await qr.query(`SET LOCAL lock_timeout = '${DETACH_LOCK_TIMEOUT}'`);
            const stored = table === 'run_artifacts' ? await this.storedFiles(qr, safeName) : [];
            const reachable = stored.filter((s) => !s.unreachable);
            if (reachable.length > 0) {
              await qr.rollbackTransaction();
              const stuck = reachable.filter((s) => s.stuck > 0);
              if (stuck.length > 0) {
                overdue.push(name);
                this.logger.error(
                  `Partition ${name} is overdue: the retention sweep cannot delete ${stuck.map((s) => `${s.stuck} file(s) of organization ${s.organizationId} in bucket ${s.bucket} (connector instance ${s.connectorInstanceId})`).join(', ')}`,
                );
              } else {
                this.logger.log(`Keeping partition ${name}: it has the only record of files that are still in S3. It goes once the retention sweep has deleted them.`);
              }
              continue;
            }
            await qr.query(`ALTER TABLE "${table}" DETACH PARTITION ${safeName}`);
            await qr.query(`DROP TABLE ${safeName}`);
            await qr.commitTransaction();
            this.logger.log(`Dropped partition ${name}`);
            for (const { organizationId, connectorInstanceId, bucket, endpoint, files, bucketKeys } of stored) {
              this.events.emit('artifact.files_left', { organizationId, connectorInstanceId, bucket, endpoint, files, bucketKeys, partition: name });
            }
          } catch (partErr) {
            await qr.rollbackTransaction();
            this.logger.error(`Failed to archive partition ${name}`, partErr instanceof Error ? partErr.stack : String(partErr));
            const dueSince = new Date(partDate.getFullYear(), partDate.getMonth() + this.retentionMonths + 1, 1);
            if (now.getTime() - dueSince.getTime() > OVERDUE_AFTER_DAYS * 24 * 60 * 60_000) overdue.push(name);
            // Continue to next partition — a single failure must not abort the rest.
          }
        }
      }
    } finally {
      await qr.release();
    }
    const result: ArchivalResult = { at: now.toISOString(), overdue };
    await this.redis.set(ARCHIVAL_RESULT_KEY, JSON.stringify(result));
  }

  /**
   * The row of an S3 artifact is all that says where the file is. The sweep deletes it
   * with the file, so one that is still there means that the file is too. (svc-936-02)
   */
  private async storedFiles(qr: QueryRunner, safeName: string): Promise<StoredFiles[]> {
    return (await qr.query(
      `/* @cross-org: partition archival */
       SELECT f."organizationId", f."connectorInstanceId", f."bucket", f."endpoint", f."unreachable",
              count(*)::int AS "files",
              (count(*) FILTER (WHERE f."expiresAt" IS NULL OR f."expiresAt" < now() - $2 * interval '1 day'))::int AS "stuck",
              (array_agg(f."bucketKey"))[1:100] AS "bucketKeys"
       FROM (
         SELECT a."organizationId", a."expiresAt", r.*,
                r."bucket" IS NULL OR r."bucketKey" IS NULL OR r."region" IS NULL OR (r."connectorInstanceId" IS DISTINCT FROM $1 AND c."connectorInstanceId" IS NULL) AS "unreachable"
         FROM ${safeName} a
         CROSS JOIN LATERAL (
           SELECT a."destinationRef"->>'connectorInstanceId' AS "connectorInstanceId", a."destinationRef"->>'bucket' AS "bucket",
                  a."destinationRef"->>'bucketKey' AS "bucketKey", a."destinationRef"->>'region' AS "region", a."destinationRef"->>'endpoint' AS "endpoint"
         ) r
         LEFT JOIN "connector_instances" c ON c."connectorInstanceId"::text = r."connectorInstanceId" AND c."organizationId" = a."organizationId"
         WHERE a."destinationKind" = 'S3'
       ) f
       GROUP BY 1, 2, 3, 4, 5`,
      [PLATFORM_S3_SENTINEL, OVERDUE_AFTER_DAYS],
    )) as StoredFiles[];
  }
}
