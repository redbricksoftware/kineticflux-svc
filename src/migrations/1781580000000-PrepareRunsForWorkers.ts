import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * What the worker needs since no run is in a queue of Redis any more: the graph that svc prepared for it, and a request to
 * end a run that holds although the run is between two attempts at that moment.
 *
 * THE REQUEST TO END A RUN. svc notes it in the same statement that would cancel the run if it were waiting. A worker that puts
 * its run back (`reset_for_retry`, `give_back_run`) changes the nonce, so it could not end the run afterwards. So both refuse
 * once there is a request, and the worker, whose run it still is, ends it. Either svc finds the run waiting, or the worker
 * finds the request.
 *
 * WORKERS also say which build they are and since when they run, for the health page.
 */
export class PrepareRunsForWorkers1781580000000 implements MigrationInterface {
  name = 'PrepareRunsForWorkers1781580000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "flow_runs" ADD COLUMN "preparedGraph" jsonb, ADD COLUMN "cancelRequestedAt" timestamptz;
      COMMENT ON COLUMN "flow_runs"."preparedGraph" IS '{graph, steps}: the graph that a worker of the cloud executes, and what the upgrade says about its steps. Null = no step to report; the run executes flowSnapshot. It does not mean that nothing had to be moved: a step that could not be moved is reported, too.';
      COMMENT ON COLUMN "flow_runs"."cancelRequestedAt" IS 'Somebody has asked for the end of this run while it was running. It gets no further attempt.';
      ALTER TABLE "runner_v1"."workers" ADD COLUMN "runnerVersion" text, ADD COLUMN "runnerInstanceId" text, ADD COLUMN "startedAt" timestamptz NOT NULL DEFAULT now();
      DROP FUNCTION "runner_v1"."register_worker"(text, text[], text[]);
      ${registerWorker(true)}
      ${putBack(true)}
      ${REGISTER_RIGHTS(true)}`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP FUNCTION "runner_v1"."register_worker"(text, text[], text[], text, text);
      ${registerWorker(false)}
      ${putBack(false)}
      ${REGISTER_RIGHTS(false)}
      ALTER TABLE "runner_v1"."workers" DROP COLUMN "runnerVersion", DROP COLUMN "runnerInstanceId", DROP COLUMN "startedAt";
      ALTER TABLE "flow_runs" DROP COLUMN "preparedGraph", DROP COLUMN "cancelRequestedAt"`);
  }
}

const WRITES = `LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp`;
/** The run that the caller has claimed, see CreateRunnerV1Functions. */
const MINE = `r."flowRunId" = p_flow_run_id AND r."status" = 'RUNNING' AND r."executionTargetAgentId" IS NULL AND r."enqueueNonce" = p_nonce::text`;

const REGISTER_RIGHTS = (now: boolean): string => {
  const f = `FUNCTION "runner_v1"."register_worker"(text, text[], text[]${now ? ', text, text' : ''})`;
  return `REVOKE ALL ON ${f} FROM PUBLIC; GRANT EXECUTE ON ${f} TO "kf_runner";`;
};

/** With three arguments it can still be called as before. */
const registerWorker = (now: boolean): string => `
  CREATE FUNCTION "runner_v1"."register_worker"(p_worker_id text, p_tiers text[], p_steps text[]${now ? ', p_runner_version text DEFAULT NULL, p_runner_instance_id text DEFAULT NULL' : ''}) RETURNS void ${WRITES} AS $$
  BEGIN
    IF COALESCE(p_worker_id, '') = '' OR COALESCE(cardinality(p_tiers), 0) = 0 OR COALESCE(cardinality(p_steps), 0) = 0 THEN
      RAISE EXCEPTION 'A worker needs an id, a tier and a step.' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    DELETE FROM "runner_v1"."workers" WHERE "heartbeatAt" < now() - interval '1 day' AND "workerId" <> p_worker_id;
    INSERT INTO "runner_v1"."workers" ("workerId", "tiers", "steps"${now ? ', "runnerVersion", "runnerInstanceId"' : ''})
    VALUES (p_worker_id, p_tiers::public.run_priority_tier_enum[], (SELECT jsonb_object_agg(s, true) FROM unnest(p_steps) s WHERE s IS NOT NULL)${now ? ', p_runner_version, p_runner_instance_id' : ''})
    ON CONFLICT ("workerId") DO UPDATE SET "tiers" = EXCLUDED."tiers", "steps" = EXCLUDED."steps", "heartbeatAt" = now()${now ? ', "runnerVersion" = EXCLUDED."runnerVersion", "runnerInstanceId" = EXCLUDED."runnerInstanceId"' : ''};
  END $$;`;

const putBack = (now: boolean): string => `
  -- The next attempt, after p_retry_after_ms. Without p_seed_outputs the run keeps those it has. Null: the run is over already, or not this
  -- attempt's any more${now ? ', or somebody has asked for its end: then it is still this attempt that has to end it, with finish_run' : ''}.
  CREATE OR REPLACE FUNCTION "runner_v1"."reset_for_retry"(p_flow_run_id uuid, p_nonce uuid, p_seed_outputs jsonb, p_retry_after_ms bigint, p_kept_compute_ms bigint) RETURNS int ${WRITES} AS $$
  DECLARE v_attempt int;
  BEGIN
    UPDATE "public"."flow_runs" r
       SET "status" = 'QUEUED', "attempt" = r."attempt" + 1, "rescueAttempt" = 0, "startedAt" = NULL, "finishedAt" = NULL, "error" = NULL,
           "enqueueNonce" = gen_random_uuid(), "keptComputeMs" = NULLIF(greatest(p_kept_compute_ms, 0), 0), "seedOutputs" = COALESCE(p_seed_outputs, r."seedOutputs"), "updatedDate" = now(),
           "retryAvailableAt" = CASE WHEN p_retry_after_ms > 0 THEN clock_timestamp() + p_retry_after_ms * interval '1 millisecond' END
     WHERE ${MINE}${now ? ' AND r."cancelRequestedAt" IS NULL' : ''}
    RETURNING r."attempt" INTO v_attempt;
    RETURN v_attempt;
  END $$;

  -- The worker has to stop, and gives back an attempt that has written nothing, or nothing that a repeat does harm to.
  -- One statement: a write that is about to begin (record_first_write) comes either before it, and nothing is given back, or after it, and is refused.
  CREATE OR REPLACE FUNCTION "runner_v1"."give_back_run"(p_flow_run_id uuid, p_nonce uuid, p_as_new_attempt boolean) RETURNS boolean ${WRITES} AS $$
  BEGIN
    UPDATE "public"."flow_runs" r
       SET "status" = 'QUEUED', "attempt" = r."attempt" + CASE WHEN p_as_new_attempt THEN 1 ELSE 0 END, "rescueAttempt" = 0, "startedAt" = NULL, "finishedAt" = NULL, "error" = NULL,
           "enqueueNonce" = gen_random_uuid(), "retryAvailableAt" = NULL, "unwrittenNonce" = NULL, "updatedDate" = now()
     WHERE ${MINE} AND r."unwrittenNonce" = r."enqueueNonce"${now ? ' AND r."cancelRequestedAt" IS NULL' : ''};
    RETURN FOUND;
  END $$;`;
