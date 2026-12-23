import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { DataSource, QueryRunner } from 'typeorm';
import { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';
import { DETACH_LOCK_TIMEOUT } from './partitionArchival.service.js';

const PARTITIONED_TABLES = [
  { table: 'flow_runs', partitionKey: 'enqueuedAt' },
  { table: 'flow_run_vertex_results', partitionKey: 'createdAt' },
  { table: 'run_artifacts', partitionKey: 'createdAt' },
] as const;

const LOCK_NAME = 'partition:maintenance-leader';
const LOCK_TTL_MS = 5 * 60_000;

/** Resolved month window with the exact strings that land (validated) in DDL. */
interface MonthWindow {
  yyyy: string;
  mm: string;
  rangeStart: string;
  rangeEnd: string;
}

@Injectable()
export class PartitionMaintenanceService implements OnApplicationBootstrap {
  private readonly logger = new Logger(PartitionMaintenanceService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly leaderLock: RedisLeaderLockService,
  ) {}

  // SVC-BUG-209: on a fresh deploy nothing had ever created the CURRENT month's
  // partition — only the cron below, which created NEXT month alone.
  // So current-month rows landed in the permanent `<table>_default` partition,
  // where they are invisible to archival forever AND block Postgres from ever
  // creating a dedicated partition for that range (CREATE … PARTITION OF fails
  // once overlapping rows exist in DEFAULT). Provision the months to have at
  // boot, idempotently, reusing the same leader-locked provisioning path.
  // A transient failure (DB/Redis not ready at boot) must NEVER crash startup —
  // the daily cron and the permanent DEFAULT partition are the safety nets.
  async onApplicationBootstrap(): Promise<void> {
    try {
      await this.provisionPartitions(this.monthsToHave(), { checkDefaults: true });
    } catch (err) {
      this.logger.error('Boot-time partition provisioning failed (continuing startup)', err instanceof Error ? err.stack : String(err));
    }
  }

  /** Daily, and it costs a lookup for each partition: a run that fails has weeks of others behind it. (svc-086-05) */
  @Cron('0 0 * * *')
  async createUpcomingPartitions(): Promise<void> {
    await this.provisionPartitions(this.monthsToHave());
  }

  /** This month and the next two. */
  private monthsToHave(): Date[] {
    const now = new Date();
    return [0, 1, 2].map((ahead) => new Date(now.getFullYear(), now.getMonth() + ahead, 1));
  }

  /**
   * Idempotently ensure the monthly partition for each requested month across all
   * partitioned tables exists, under the shared leader lock (multi-pod safety:
   * only one replica does the DDL; peers skip). A Redis error is treated as
   * "skip this run".
   *
   * SVC-BUG-209 self-heal + failure isolation: each table × month is an
   * INDEPENDENT unit. A unit that fails (e.g. the CREATE races another pod, or a
   * heal step errors) is logged and isolated — the remaining tables, the
   * remaining months, and the default-rows WARN still run. If ANY unit failed we
   * rethrow a single aggregate error at the end (boot swallows it; the cron
   * surfaces it) so the failure is observable without aborting recovery of the
   * healthy units.
   */
  private async provisionPartitions(months: Date[], opts: { checkDefaults?: boolean } = {}): Promise<void> {
    // Multi-pod safety: only one replica creates the partitions per run. Treat a
    // Redis error as "skip" (mirror the destructive-cron pattern) — the
    // existence-probe / IF NOT EXISTS path means a missed run is recovered by the
    // next boot/cron.
    const won = await this.leaderLock.acquire(LOCK_NAME, LOCK_TTL_MS).catch((err: Error) => {
      this.logger.error(`Partition maintenance skipped, its lock did not answer: ${err.message}`);
      return false;
    });
    if (!won) return;

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();

    const failedUnits: string[] = [];
    try {
      for (const month of months) {
        let window: MonthWindow;
        try {
          window = this.computeMonthWindow(month);
        } catch (err) {
          // A malformed window blocks every table for this month; record one
          // failure and move on to the next month rather than aborting the run.
          this.logger.error('Partition window computation failed', err instanceof Error ? err.stack : String(err));
          failedUnits.push(`month=${month.toISOString()}`);
          continue;
        }

        for (const { table, partitionKey } of PARTITIONED_TABLES) {
          try {
            await this.provisionTablePartition(queryRunner, table, partitionKey, window);
          } catch (err) {
            this.logger.error(`Partition maintenance failed for ${table} ${window.yyyy}-${window.mm}`, err instanceof Error ? err.stack : String(err));
            failedUnits.push(`${table} ${window.yyyy}-${window.mm}`);
          }
        }
      }

      // Always surface misrouted DEFAULT rows when asked — even after unit
      // failures above (the WARN is a diagnostic, never gated on provisioning).
      if (opts.checkDefaults) {
        await this.warnOnDefaultPartitionRows(queryRunner);
      }
    } finally {
      await queryRunner.release();
    }

    if (failedUnits.length > 0) {
      throw new Error(`Partition maintenance failed for ${failedUnits.length} unit(s): ${failedUnits.join(', ')}`);
    }
  }

  /** Resolve + validate the DDL-safe month window covering the month of `month`. */
  private computeMonthWindow(month: Date): MonthWindow {
    const rangeStartDate = new Date(month.getFullYear(), month.getMonth(), 1);
    const rangeEndDate = new Date(month.getFullYear(), month.getMonth() + 1, 1);

    const yyyy = String(rangeStartDate.getFullYear());
    const mm = String(rangeStartDate.getMonth() + 1).padStart(2, '0');
    const rangeStart = `${rangeStartDate.getFullYear()}-${mm}-01`;
    const endMm = String(rangeEndDate.getMonth() + 1).padStart(2, '0');
    const rangeEnd = `${rangeEndDate.getFullYear()}-${endMm}-01`;

    // Defensive: all date values derive from Date so are always well-formed today,
    // but they land unparameterized in DDL. Reject anything that does not match the
    // exact expected format so a future refactor that widens the input surface can
    // never open a DDL-injection path (svc-28-F7). Table/partition names derive
    // only from the const PARTITIONED_TABLES list, never from user input.
    const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
    if (!/^\d{4}$/.test(yyyy) || !/^\d{2}$/.test(mm)) {
      throw new Error(`invalid partition window: yyyy=${yyyy} mm=${mm}`);
    }
    if (!DATE_RE.test(rangeStart) || !DATE_RE.test(rangeEnd)) {
      throw new Error(`invalid partition date range: rangeStart=${rangeStart} rangeEnd=${rangeEnd}`);
    }

    return { yyyy, mm, rangeStart, rangeEnd };
  }

  /**
   * Ensure the monthly partition exists for one table × month, healing an
   * already-trapped DEFAULT partition if needed (SVC-BUG-209).
   *
   *  - If the partition already exists → nothing to do.
   *  - Else if `<table>_default` holds ZERO in-range rows → plain
   *    CREATE … IF NOT EXISTS (the fresh-DB fast path).
   *  - Else (in-range rows are trapped in DEFAULT, so a plain CREATE would be
   *    rejected by Postgres) → heal: detach DEFAULT, create the partition, move
   *    the trapped rows through the parent into it, re-attach DEFAULT — all in a
   *    SINGLE transaction so DETACH's ACCESS EXCLUSIVE lock is held to commit and
   *    concurrent inserts BLOCK (rather than fail) during the no-default window.
   */
  private async provisionTablePartition(queryRunner: QueryRunner, table: string, partitionKey: string, w: MonthWindow): Promise<void> {
    const partitionName = `${table}_y${w.yyyy}m${w.mm}`;

    // (a) Already provisioned? to_regclass returns NULL when the relation does
    // not exist — cheapest possible idempotency short-circuit.
    const probe = (await queryRunner.query(`SELECT to_regclass('public."${partitionName}"') AS reg`)) as Array<{ reg: string | null }>;
    if (probe?.[0]?.reg != null) {
      this.logger.log(`Partition ${partitionName} already exists — skipping`);
      return;
    }

    // (b) How many rows are already trapped in DEFAULT within this month's range?
    // The camelCase partition key must be double-quoted.
    const inRange = (await queryRunner.query(`SELECT count(*)::int AS count FROM "${table}_default" WHERE "${partitionKey}" >= '${w.rangeStart}' AND "${partitionKey}" < '${w.rangeEnd}'`)) as Array<{ count: number }>;
    const trapped = Number(inRange?.[0]?.count ?? 0);

    if (trapped === 0) {
      // Fresh-DB fast path: no overlap in DEFAULT, so Postgres accepts a plain
      // CREATE. IF NOT EXISTS keeps it idempotent against a racing pod.
      const sql = `CREATE TABLE IF NOT EXISTS "${partitionName}" PARTITION OF "${table}" FOR VALUES FROM ('${w.rangeStart}') TO ('${w.rangeEnd}')`;
      this.logger.log(`Creating partition: ${partitionName} [${w.rangeStart}, ${w.rangeEnd})`);
      // It locks the parent too, and all runs wait behind a lock that is waited for. (svc-086-04)
      await this.inTransactionWithShortLockWait(queryRunner, () => queryRunner.query(sql));
      return;
    }

    // (c) Heal an already-trapped DEFAULT.
    const moved = await this.healDefaultPartition(queryRunner, table, partitionKey, w, partitionName);
    this.logger.log(`Healed partition ${partitionName}: moved ${moved} trapped row(s) out of "${table}_default" [${w.rangeStart}, ${w.rangeEnd})`);
  }

  /**
   * Detach → create → move → re-attach, atomically. See provisionTablePartition
   * for why the single transaction is load-bearing. Returns the rows-moved count.
   */
  private async healDefaultPartition(queryRunner: QueryRunner, table: string, partitionKey: string, w: MonthWindow, partitionName: string): Promise<number> {
    // Explicit, non-generated column list for the move. `INSERT … SELECT *` fails
    // on GENERATED columns (e.g. flow_run_vertex_results.durationMs) — Postgres
    // rejects inserting a non-DEFAULT value into them even with their current
    // value. Resolve the movable columns dynamically from the catalog so a future
    // generated column can never silently re-break the heal. Identifiers come
    // only from pg_attribute + quote_ident (attgenerated = '' excludes generated
    // columns), so the svc-28-F7 DDL-injection posture is preserved — nothing
    // here derives from user input. Computed BEFORE the transaction to keep the
    // ACCESS EXCLUSIVE lock window as small as possible.
    const colRows = (await queryRunner.query(`SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum) AS cols FROM pg_attribute WHERE attrelid = '"${table}"'::regclass AND attnum > 0 AND NOT attisdropped AND attgenerated = ''`)) as Array<{
      cols: string | null;
    }>;
    const cols = colRows?.[0]?.cols;
    if (!cols) {
      throw new Error(`could not resolve movable column list for "${table}"`);
    }

    this.logger.warn(`Healing trapped DEFAULT partition for ${table} ${w.yyyy}-${w.mm} — "${table}_default" holds in-range rows; detaching to create ${partitionName}`);
    return this.inTransactionWithShortLockWait(queryRunner, async () => {
      // DETACH (non-concurrent) takes ACCESS EXCLUSIVE on the parent, held to
      // commit — concurrent inserts block instead of failing during the window.
      await queryRunner.query(`ALTER TABLE "${table}" DETACH PARTITION "${table}_default"`);
      // With DEFAULT detached there is no overlap, so a bare CREATE is accepted.
      await queryRunner.query(`CREATE TABLE "${partitionName}" PARTITION OF "${table}" FOR VALUES FROM ('${w.rangeStart}') TO ('${w.rangeEnd}')`);
      // Move the trapped rows out of the (now standalone) default and back
      // through the PARENT, which routes them into the new monthly partition.
      // The explicit column list omits generated columns (Postgres recomputes
      // them in the destination partition).
      const movedRows = (await queryRunner.query(
        `WITH moved AS (` +
          `DELETE FROM "${table}_default" WHERE "${partitionKey}" >= '${w.rangeStart}' AND "${partitionKey}" < '${w.rangeEnd}' RETURNING *` +
          `), reinserted AS (` +
          `INSERT INTO "${table}" (${cols}) SELECT ${cols} FROM moved RETURNING 1` +
          `) SELECT count(*)::int AS moved FROM reinserted`,
      )) as Array<{ moved: number }>;
      await queryRunner.query(`ALTER TABLE "${table}" ATTACH PARTITION "${table}_default" DEFAULT`);
      return Number(movedRows?.[0]?.moved ?? 0);
    });
  }

  /**
   * SVC-PERF-055: bound the wait for an ACCESS EXCLUSIVE lock to this txn so a
   * unit that cannot acquire the lock fails fast (surfaced as this unit's error
   * via failure isolation; retried next boot/cron) instead of wedging boot and
   * the live run-table traffic. Reuses the archival job's constant.
   */
  private async inTransactionWithShortLockWait<T>(queryRunner: QueryRunner, work: () => Promise<T>): Promise<T> {
    await queryRunner.startTransaction();
    try {
      await queryRunner.query(`SET LOCAL lock_timeout = '${DETACH_LOCK_TIMEOUT}'`);
      const result = await work();
      await queryRunner.commitTransaction();
      return result;
    } catch (err) {
      await queryRunner.rollbackTransaction();
      throw err;
    }
  }

  /**
   * SVC-BUG-209: surface silent misrouting. Any rows sitting in a `<table>_default`
   * partition fall outside every dedicated monthly partition and are invisible to
   * the archival job — WARN so the condition is observable (a full metric/alert is
   * ops follow-up). A failed diagnostic count must never fail provisioning.
   */
  private async warnOnDefaultPartitionRows(queryRunner: QueryRunner): Promise<void> {
    for (const { table } of PARTITIONED_TABLES) {
      try {
        const rows = (await queryRunner.query(`SELECT count(*)::int AS count FROM "${table}_default"`)) as Array<{ count: number }>;
        const count = Number(rows?.[0]?.count ?? 0);
        if (count > 0) {
          this.logger.warn(`Partition misrouting: "${table}_default" holds ${count} row(s) that fall outside every dedicated monthly partition and are invisible to archival — check partition provisioning coverage.`);
        }
      } catch (err) {
        this.logger.error(`Failed to check _default row count for ${table}`, err instanceof Error ? err.stack : String(err));
      }
    }
  }
}
