import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * How long each attempt of a run has computed (svc-986-03, D44), in the order of the
 * attempts: `{attempt, start}` while one runs, `{attempt, ms}` once it has ended, and
 * `lost: true` with it when the platform lost it. `billableCompute` makes the amount of it.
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
 * LOST BY THE PLATFORM is what the runner's reaper ends because the worker gave no sign of
 * life (it crashed, was killed, or a deployment did not wait for it). The reaper fails the
 * run with `worker_lost`; the error of a step has always `details`, so no step can claim to
 * be one. Or it puts the run back, and only then `unwrittenNonce` goes from the nonce of
 * the attempt to null in the same write (`revalidateAndRetry` in the runner). Any other end
 * counts as an attempt.
 *
 * An agent runs on a computer of the customer. When that is gone, its attempt counts, up to
 * the last sign of life.
 */
export class AddFlowRunsComputeAttempts1781400000000 implements MigrationInterface {
  name = 'AddFlowRunsComputeAttempts1781400000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "flow_runs" ADD COLUMN "computeAttempts" jsonb`);
    // The sweep's other half: runs that ended while they waited for their next attempt.
    await queryRunner.query(`CREATE INDEX "idx_flow_runs_compute_uncharged_waiting" ON "flow_runs" ("finishedAt") WHERE "computeChargedAt" IS NULL AND "startedAt" IS NULL AND "computeAttempts" IS NOT NULL`);

    await queryRunner.query(`CREATE FUNCTION "flow_runs_compute_attempts"() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        now_ms bigint := floor(extract(epoch FROM clock_timestamp()) * 1000);
        attempts jsonb := COALESCE(OLD."computeAttempts", '[]');
        for_agent boolean := OLD."executionTargetAgentId" IS NOT NULL;
        measured bigint;
        shown bigint;
        lost boolean;
        ended jsonb;
      BEGIN
        IF NEW."status" = 'RUNNING' THEN
          NEW."computeAttempts" := attempts || jsonb_build_object('attempt', NEW."attempt", 'start', now_ms);
          RETURN NEW;
        END IF;

        -- Without an open entry the attempt began before this trigger was there.
        measured := GREATEST(0, now_ms - COALESCE((attempts -> -1 ->> 'start')::bigint, floor(extract(epoch FROM OLD."startedAt") * 1000)));
        shown := floor(extract(epoch FROM (CASE
          WHEN for_agent AND NEW."error" ->> 'type' = 'agent_stale_heartbeat' THEN COALESCE(OLD."heartbeatAt", OLD."startedAt")
          ELSE NEW."finishedAt" END) - OLD."startedAt") * 1000);
        lost := NOT for_agent AND CASE
          WHEN NEW."status" = 'QUEUED' THEN COALESCE(OLD."unwrittenNonce" = OLD."enqueueNonce" AND NEW."unwrittenNonce" IS NULL, false)
          ELSE COALESCE(NEW."error" ->> 'type' = 'worker_lost' AND NOT NEW."error" ? 'details', false) END;

        -- The worker reads its clock just before it claims the run, hence the five seconds.
        ended := jsonb_build_object('attempt', OLD."attempt", 'ms', CASE WHEN shown BETWEEN 0 AND measured + 5000 THEN shown ELSE COALESCE(measured, 0) END);
        IF lost THEN
          ended := ended || '{"lost": true}';
        END IF;
        IF attempts -> -1 ? 'start' THEN
          attempts := attempts - (-1);
        END IF;
        NEW."computeAttempts" := attempts || ended;
        RETURN NEW;
      END $$`);
    await queryRunner.query(`CREATE TRIGGER "TRG_flow_runs_compute_attempts" BEFORE UPDATE OF "status" ON "flow_runs" FOR EACH ROW
      WHEN (OLD."status" IS DISTINCT FROM NEW."status" AND (OLD."status" = 'RUNNING' OR NEW."status" = 'RUNNING')) EXECUTE FUNCTION "flow_runs_compute_attempts"()`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TRIGGER "TRG_flow_runs_compute_attempts" ON "flow_runs"`);
    await queryRunner.query(`DROP FUNCTION "flow_runs_compute_attempts"()`);
    await queryRunner.query(`DROP INDEX "idx_flow_runs_compute_uncharged_waiting"`);
    await queryRunner.query(`ALTER TABLE "flow_runs" DROP COLUMN "computeAttempts"`);
  }
}
