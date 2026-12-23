import type { MigrationInterface, QueryRunner } from 'typeorm';
import type { RepeatableMigration } from '../db/runMigrations.js';

const TABLE = 'flow_run_vertex_results';
const PARENTS = {
  calls: `"IDX_${TABLE}_vendor_calls"`,
  failures: `"IDX_${TABLE}_vendor_failures"`,
};
const DEFINITIONS = {
  calls: `("createdAt") WHERE "vendor" NOT IN ('core', 'kineticflux')`,
  failures: `("createdAt") WHERE "vendor" NOT IN ('core', 'kineticflux') AND "status" IN ('FAILED', 'FAILED_HANDLED', 'TIMED_OUT')`,
};
/** After the name of the partition, which leaves room for it: names end at 63 characters. */
const SUFFIXES = { calls: '_vcalls', failures: '_vfailures' };

/**
 * For the two queries of the vendor health page, which staff leave open and which asks
 * every 30 seconds: no index began with "createdAt", so each read the whole month
 * (svc-080-04). Partial, because most steps are our own and hardly any call fails.
 *
 * The predicates must stay as wide as the queries: BUILT_IN_NAMESPACES may grow, but if
 * a name goes from it, these indexes are of no use until they are made again.
 *
 * Runs keep writing their steps meanwhile (svc-969-03). CONCURRENTLY is not possible for a
 * partitioned table, so the index of the table is made empty, that of each partition
 * CONCURRENTLY, and then attached; with the last one the index of the table is valid. A
 * partition that is made in between gets its own from the start.
 *
 * Without a transaction, so it can stop half-way. Run again, it goes on from there, and
 * replaces an index whose build was cut short.
 */
export class AddVendorHealthIndexes1781350000000 implements MigrationInterface, RepeatableMigration {
  name = 'AddVendorHealthIndexes1781350000000';
  transaction = false;
  repeatable = { rebuilds: new RegExp(`^${TABLE}_.+(${SUFFIXES.calls}|${SUFFIXES.failures})$`) };

  public async up(queryRunner: QueryRunner): Promise<void> {
    for (const which of ['calls', 'failures'] as const) {
      await queryRunner.query(`CREATE INDEX IF NOT EXISTS ${PARENTS[which]} ON ONLY "${TABLE}" ${DEFINITIONS[which]}`);
      const without = (await queryRunner.query(
        `SELECT p.relname AS partition, i.indisvalid AS valid
           FROM pg_inherits h
           JOIN pg_class p ON p.oid = h.inhrelid
           LEFT JOIN pg_index i ON i.indrelid = p.oid AND i.indexrelid = to_regclass(quote_ident(p.relname || $2))
          WHERE h.inhparent = to_regclass($1)
            AND NOT EXISTS (SELECT 1 FROM pg_index x JOIN pg_inherits a ON a.inhrelid = x.indexrelid WHERE x.indrelid = p.oid AND a.inhparent = to_regclass($3))
          ORDER BY 1`,
        [TABLE, SUFFIXES[which], PARENTS[which]],
      )) as Array<{ partition: string; valid: boolean | null }>;
      for (const { partition, valid } of without) {
        const index = `"${partition}${SUFFIXES[which]}"`;
        if (valid === false) await queryRunner.query(`DROP INDEX CONCURRENTLY ${index}`);
        await queryRunner.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${index} ON "${partition}" ${DEFINITIONS[which]}`);
        await queryRunner.query(`ALTER INDEX ${PARENTS[which]} ATTACH PARTITION ${index}`);
      }
    }
  }

  /** With the index of the table go those of its partitions. */
  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS ${PARENTS.failures}`);
    await queryRunner.query(`DROP INDEX IF EXISTS ${PARENTS.calls}`);
  }
}
