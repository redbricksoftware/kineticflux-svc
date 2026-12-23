import type { MigrationInterface, QueryRunner } from 'typeorm';
import type { RepeatableMigration } from '../db/runMigrations.js';

const TABLE = 'flow_runs';
const PARENT = `"idx_flow_runs_org_lost"`;
const SUFFIX = '_orglost';
const DEFINITION = `("organizationId", "enqueuedAt") WHERE "computeAttempts" @> '[{"lost": true}]'`;

/**
 * An allowance for the compute that is free because the platform lost it (D117).
 *
 * AddFlowRunsComputeAttempts makes a loss free by what the flow did before. A copy of a flow
 * starts fresh, and all runs of one flow that are lost at one moment are free, so somebody can
 * lose runs on purpose. Hence an organization has 600 minutes of free losses in 30 days, or as many
 * as the platform setting `compute_loss_allowance_minutes` says. What goes beyond is charged.
 * The entry of the attempt says so, and goes into the usage record with the charge:
 *   `overAllowance`  in place of `free`: so many ms of `ms` are charged,
 *   `stopped`        our worker was told to stop, and could not finish the attempt in time.
 * An attempt that was `stopped` uses up nothing of the allowance and is not measured by it. If it had
 * written nothing it is always free, also when its flow was lost before. If it had, it is charged as
 * any other: a flow that blocks its worker might bring about the stop once it has delivered. The worker says
 * it when the signal comes, by setting `stoppedNonce` to the nonce of the attempt. A worker that is
 * stopped by an error does not say it.
 *
 * WHY A TRIGGER OF ITS OWN. It only corrects what the other one says of a loss, and it can go away
 * alone. Postgres fires them in the order of their names, and the condition of this one sees the
 * row as the other one left it.
 *
 * AT ONE MOMENT. Two losses of an organization must not both use the last minutes. So the second
 * waits for the first. Each is a transaction of its own for one run, so none waits for the other.
 */
export class AddComputeLossAllowance1781480000000 implements MigrationInterface, RepeatableMigration {
  name = 'AddComputeLossAllowance1781480000000';
  transaction = false;
  repeatable = { rebuilds: new RegExp(`^${TABLE}_.+${SUFFIX}$`) };

  public async up(queryRunner: QueryRunner): Promise<void> {
    // One call, so Postgres does all of it or nothing.
    await queryRunner.query(`
      ALTER TABLE "flow_runs" ADD COLUMN IF NOT EXISTS "stoppedNonce" text;
      CREATE OR REPLACE FUNCTION "flow_runs_compute_loss_allowance"() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        entry jsonb := NEW."computeAttempts" -> -1;
        ms bigint := (entry ->> 'ms')::bigint;
        setting text;
        allowance bigint := 600;
        used bigint;
        over bigint;
      BEGIN
        IF OLD."stoppedNonce" = OLD."enqueueNonce" THEN
          entry := entry || CASE WHEN entry @> '{"wrote": true}' THEN '{"stopped": true}'::jsonb ELSE '{"stopped": true, "free": true}' END;
        ELSIF entry @> '{"free": true}' THEN
          PERFORM pg_advisory_xact_lock(hashtextextended('compute_loss_allowance:' || OLD."organizationId", 0));
          SELECT "value" INTO setting FROM "platform_settings" WHERE "key" = 'compute_loss_allowance_minutes';
          IF setting ~ '^\\s*\\d{1,9}\\s*$' THEN
            allowance := setting::bigint;
          END IF;
          SELECT COALESCE(sum((a ->> 'ms')::bigint - COALESCE((a ->> 'overAllowance')::bigint, 0)), 0) INTO used
            FROM "flow_runs" r, jsonb_array_elements(r."computeAttempts") a
           WHERE r."organizationId" = OLD."organizationId" AND r."computeAttempts" @> '[{"lost": true}]' AND r."enqueuedAt" > now() - interval '90 days'
             AND (a ? 'overAllowance' OR a @> '{"free": true}') AND NOT a ? 'stopped'
             AND (a ->> 'seen')::bigint > extract(epoch FROM now() - interval '30 days') * 1000;
          over := LEAST(ms, used + ms - allowance * 60000);
          IF over > 0 THEN
            entry := (entry - 'free') || jsonb_build_object('overAllowance', over);
          END IF;
        END IF;
        NEW."computeAttempts" := jsonb_set(NEW."computeAttempts", '{-1}', entry);
        RETURN NEW;
      END $$;
      DROP TRIGGER IF EXISTS "TRG_flow_runs_compute_loss_allowance" ON "flow_runs";
      CREATE TRIGGER "TRG_flow_runs_compute_loss_allowance" BEFORE UPDATE OF "status" ON "flow_runs" FOR EACH ROW
        WHEN (OLD."status" = 'RUNNING' AND NEW."status" <> 'RUNNING' AND NEW."computeAttempts" -> -1 @> '{"lost": true}') EXECUTE FUNCTION "flow_runs_compute_loss_allowance"();
      CREATE INDEX IF NOT EXISTS ${PARENT} ON ONLY "${TABLE}" ${DEFINITION}`);

    // For each partition CONCURRENTLY, as in AddFlowRunsComputeAttempts: runs go on meanwhile.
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
    await queryRunner.query(`
      DROP TRIGGER IF EXISTS "TRG_flow_runs_compute_loss_allowance" ON "flow_runs";
      DROP FUNCTION IF EXISTS "flow_runs_compute_loss_allowance"();
      DROP INDEX IF EXISTS ${PARENT};
      ALTER TABLE "flow_runs" DROP COLUMN IF EXISTS "stoppedNonce"`);
  }
}
