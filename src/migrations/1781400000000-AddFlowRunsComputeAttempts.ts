import type { MigrationInterface, QueryRunner } from 'typeorm';
import type { RepeatableMigration } from '../db/runMigrations.js';

const TABLE = 'flow_runs';
const INDEXES = [
  // The sweep's other half: runs that ended while they waited for their next attempt.
  { parent: `"idx_flow_runs_compute_uncharged_waiting"`, suffix: '_cwaiting', definition: `("finishedAt") WHERE "computeChargedAt" IS NULL AND "startedAt" IS NULL AND "computeAttempts" IS NOT NULL` },
  { parent: `"idx_flow_runs_lost"`, suffix: '_lost', definition: `("flowId", "enqueuedAt") WHERE "computeAttempts" @> '[{"lost": true}]'` },
];

/**
 * How long each attempt of a run has computed (svc-986-03, D44, D96, D98), in the order of
 * the attempts: `{attempt, start}` while one runs, and once it has ended `{attempt, ms}` with
 *   `kept`   how much of `ms` went into steps whose output the next attempt goes on with,
 *   `wrote`  it had begun to write to the outside, in whatever way,
 *   `lost`   the platform lost it; `ms` ends at `seen`, its last sign of life (epoch ms),
 *   `free`   and it is not charged for that.
 * `billableCompute` makes the amount of it.
 *
 * WHY A TRIGGER. An attempt ends in one of seven places, three of them in the runner, and
 * an attempt that is repeated clears `startedAt`. Here its duration is part of the same
 * write, whoever does it: no event has to arrive for it, and nobody can forget it.
 *
 * CLOCKS. `startedAt` and `finishedAt` come from the same worker, so their difference is
 * what the run shows, and it is taken when it is possible. A repeated attempt has no
 * `finishedAt`, and the clock of a worker may jump: then the time that has passed here
 * counts.
 *
 * KEPT is what the worker says in `keptComputeMs` when it hands over to the next attempt, in
 * the same transaction. It is taken into the entry and cleared here. A runner that does not
 * say it yet has kept nothing: then of attempts 1 to 3 only the longest is charged.
 *
 * LOST is what the runner's reaper ends because the worker gave no sign of life (it crashed,
 * was killed, or a deployment did not wait for it). The reaper fails the run with
 * `worker_lost`; the error of a step has always `details`, so no step can claim to be one.
 * Or it puts the run back, and only then `unwrittenNonce` goes from the nonce of the attempt
 * to null in the same write (`revalidateAndRetry` in the runner). Any other end counts as an
 * attempt.
 *
 * FREE. A flow that uses up the memory of its worker looks the same as a fault of ours. So a
 * lost attempt is free only if the run had not begun to write, and if no attempt of the flow
 * was lost before. Losses within 10 minutes belong to one event, such as a deployment that
 * ends five runs at once (D113). Earlier attempts of this run are found the same way. The look
 * back is limited to 90 days; it reads "idx_flow_runs_lost", which holds only runs with a lost
 * attempt, and only when one is lost. One that ended because we stopped its worker says nothing
 * of the flow and does not count as an earlier loss: AddComputeLossAllowance marks it `stopped`.
 *
 * WROTE. The runner sets `wroteNonce` to the nonce of the attempt before its first step that
 * changes anything. `unwrittenNonce` alone does not say it: that stays while all writes are
 * harmless to repeat (a PUT, an upload), so that the reaper goes on repeating such runs. It
 * counts as well, for a runner that does not know the new column.
 *
 * An agent runs on a computer of the customer. When that is gone, its attempt counts, up to
 * the last sign of life.
 *
 * Runs go on meanwhile. The columns and the trigger are there at once. The indexes are built
 * CONCURRENTLY for each partition, as in AddVendorHealthIndexes. Without a transaction, so it
 * can stop half-way; run again, it goes on from there.
 */
export class AddFlowRunsComputeAttempts1781400000000 implements MigrationInterface, RepeatableMigration {
  name = 'AddFlowRunsComputeAttempts1781400000000';
  transaction = false;
  repeatable = { rebuilds: new RegExp(`^${TABLE}_.+(${INDEXES.map((i) => i.suffix).join('|')})$`) };

  public async up(queryRunner: QueryRunner): Promise<void> {
    // One call, so Postgres does all of it or nothing.
    await queryRunner.query(`
      ALTER TABLE "flow_runs" ADD COLUMN IF NOT EXISTS "computeAttempts" jsonb, ADD COLUMN IF NOT EXISTS "keptComputeMs" bigint, ADD COLUMN IF NOT EXISTS "wroteNonce" text;
      CREATE OR REPLACE FUNCTION "flow_runs_compute_attempts"() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        now_ms bigint := floor(extract(epoch FROM clock_timestamp()) * 1000);
        attempts jsonb := COALESCE(OLD."computeAttempts", '[]');
        for_agent boolean := OLD."executionTargetAgentId" IS NOT NULL;
        measured bigint;
        shown bigint;
        lost boolean;
        wrote boolean := NOT COALESCE(OLD."unwrittenNonce" = OLD."enqueueNonce", false) OR COALESCE(OLD."wroteNonce" = OLD."enqueueNonce", false);
        seen timestamptz := COALESCE(OLD."heartbeatAt", OLD."startedAt");
        seen_ms bigint := floor(extract(epoch FROM seen) * 1000);
        ms bigint;
        ended jsonb;
        one_event constant bigint := 600000;
      BEGIN
        IF NEW."status" = 'RUNNING' THEN
          NEW."computeAttempts" := attempts || jsonb_build_object('attempt', NEW."attempt", 'start', now_ms);
          RETURN NEW;
        END IF;

        -- Without an open entry the attempt began before this trigger was there.
        measured := GREATEST(0, now_ms - COALESCE((attempts -> -1 ->> 'start')::bigint, floor(extract(epoch FROM OLD."startedAt") * 1000)));
        lost := NOT for_agent AND CASE
          WHEN NEW."status" = 'QUEUED' THEN COALESCE(OLD."unwrittenNonce" = OLD."enqueueNonce" AND NEW."unwrittenNonce" IS NULL, false)
          ELSE COALESCE(NEW."error" ->> 'type' = 'worker_lost' AND NOT NEW."error" ? 'details', false) END;
        shown := floor(extract(epoch FROM (CASE
          WHEN lost OR (for_agent AND NEW."error" ->> 'type' = 'agent_stale_heartbeat') THEN seen
          ELSE NEW."finishedAt" END) - OLD."startedAt") * 1000);

        -- The worker reads its clock just before it claims the run, hence the five seconds.
        ms := CASE WHEN shown BETWEEN 0 AND measured + 5000 THEN shown ELSE COALESCE(measured, 0) END;
        ended := jsonb_build_object('attempt', OLD."attempt", 'ms', ms);
        IF wrote THEN
          ended := ended || '{"wrote": true}';
        END IF;
        IF lost THEN
          ended := ended || jsonb_build_object('lost', true, 'seen', seen_ms);
          IF NOT wrote AND NOT attempts @> '[{"wrote": true}]' AND NOT EXISTS (
            SELECT FROM "flow_runs" r, jsonb_array_elements(r."computeAttempts") a
             WHERE r."flowId" = OLD."flowId" AND r."computeAttempts" @> '[{"lost": true}]' AND r."enqueuedAt" > now() - interval '90 days'
               AND (a ->> 'seen')::bigint < seen_ms - one_event AND NOT a ? 'stopped'
          ) THEN
            ended := ended || '{"free": true}';
          END IF;
        ELSIF NEW."status" = 'QUEUED' AND NEW."keptComputeMs" > 0 THEN
          ended := ended || jsonb_build_object('kept', LEAST(NEW."keptComputeMs", ms));
        END IF;
        NEW."keptComputeMs" := NULL;
        IF attempts -> -1 ? 'start' THEN
          attempts := attempts - (-1);
        END IF;
        NEW."computeAttempts" := attempts || ended;
        RETURN NEW;
      END $$;
      DROP TRIGGER IF EXISTS "TRG_flow_runs_compute_attempts" ON "flow_runs";
      CREATE TRIGGER "TRG_flow_runs_compute_attempts" BEFORE UPDATE OF "status" ON "flow_runs" FOR EACH ROW
        WHEN (OLD."status" IS DISTINCT FROM NEW."status" AND (OLD."status" = 'RUNNING' OR NEW."status" = 'RUNNING')) EXECUTE FUNCTION "flow_runs_compute_attempts"()`);

    for (const { parent, suffix, definition } of INDEXES) {
      await queryRunner.query(`CREATE INDEX IF NOT EXISTS ${parent} ON ONLY "${TABLE}" ${definition}`);
      const without = (await queryRunner.query(
        `SELECT p.relname AS partition, i.indisvalid AS valid
           FROM pg_inherits h
           JOIN pg_class p ON p.oid = h.inhrelid
           LEFT JOIN pg_index i ON i.indrelid = p.oid AND i.indexrelid = to_regclass(quote_ident(p.relname || $2))
          WHERE h.inhparent = to_regclass($1)
            AND NOT EXISTS (SELECT 1 FROM pg_index x JOIN pg_inherits a ON a.inhrelid = x.indexrelid WHERE x.indrelid = p.oid AND a.inhparent = to_regclass($3))
          ORDER BY 1`,
        [TABLE, suffix, parent],
      )) as Array<{ partition: string; valid: boolean | null }>;
      for (const { partition, valid } of without) {
        const index = `"${partition}${suffix}"`;
        if (valid === false) await queryRunner.query(`DROP INDEX CONCURRENTLY ${index}`);
        await queryRunner.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${index} ON "${partition}" ${definition}`);
        await queryRunner.query(`ALTER INDEX ${parent} ATTACH PARTITION ${index}`);
      }
    }
  }

  /** With the index of the table go those of its partitions. */
  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP TRIGGER IF EXISTS "TRG_flow_runs_compute_attempts" ON "flow_runs";
      DROP FUNCTION IF EXISTS "flow_runs_compute_attempts"();
      DROP INDEX IF EXISTS ${INDEXES.map((i) => i.parent).join(', ')};
      ALTER TABLE "flow_runs" DROP COLUMN IF EXISTS "computeAttempts", DROP COLUMN IF EXISTS "keptComputeMs", DROP COLUMN IF EXISTS "wroteNonce"`);
  }
}
