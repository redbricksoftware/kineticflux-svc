import type { MigrationInterface, QueryRunner } from 'typeorm';
import type { RepeatableMigration } from '../db/runMigrations.js';

const TABLE = 'flow_run_vertex_results';
const PARENT = '"idx_frvr_usage_event_id_null"';
const DEFINITION = `("createdAt", "flowRunVertexResultId") WHERE "usageEventId" IS NULL AND ("inputTokens" + "outputTokens") > 0`;
/** After the name of the partition, which leaves room for it: names end at 63 characters. */
const SUFFIX = '_usage_retry';

/**
 * For the two queries of `usage-event-retry`, which run every five minutes and read the whole table
 * without it (svc-055-04). Partial: most steps use no model, and what is billed goes out of it.
 *
 * The index of the table is made empty, that of each partition CONCURRENTLY, and then attached, as in
 * 1781350000000, which says why. It can stop half-way, and goes on from there when it is run again.
 */
export class AddUsageRetryIndex1781470000000 implements MigrationInterface, RepeatableMigration {
  name = 'AddUsageRetryIndex1781470000000';
  transaction = false;
  repeatable = { rebuilds: new RegExp(`^${TABLE}_.+${SUFFIX}$`) };

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS ${PARENT} ON ONLY "${TABLE}" ${DEFINITION}`);
    const without = (await queryRunner.query(
      `SELECT p.relname AS partition, i.indisvalid AS valid
         FROM pg_inherits h
         JOIN pg_class p ON p.oid = h.inhrelid
         LEFT JOIN pg_index i ON i.indrelid = p.oid AND i.indexrelid = to_regclass(quote_ident(p.relname || $2))
        WHERE h.inhparent = to_regclass($1)
          AND NOT EXISTS (SELECT 1 FROM pg_index x JOIN pg_inherits a ON a.inhrelid = x.indexrelid WHERE x.indrelid = p.oid AND a.inhparent = to_regclass($3))
        ORDER BY 1`,
      [TABLE, SUFFIX, PARENT],
    )) as Array<{ partition: string; valid: boolean | null }>;
    for (const { partition, valid } of without) {
      const index = `"${partition}${SUFFIX}"`;
      if (valid === false) await queryRunner.query(`DROP INDEX CONCURRENTLY ${index}`);
      await queryRunner.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${index} ON "${partition}" ${DEFINITION}`);
      await queryRunner.query(`ALTER INDEX ${PARENT} ATTACH PARTITION ${index}`);
    }
  }

  /** With the index of the table go those of its partitions. */
  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS ${PARENT}`);
  }
}
