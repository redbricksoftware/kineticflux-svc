import type { MigrationInterface, QueryRunner } from 'typeorm';
import type { RepeatableMigration } from '../db/runMigrations.js';

const TABLE = 'flow_runs';

/** The runs of the queue: those that wait for a worker of the cloud. Runs of an on-prem agent are handed out by svc. */
const waiting = (run: string): string => `${run}"status" = 'QUEUED' AND ${run}"executionTargetAgentId" IS NULL AND ${run}"stepSetId" IS NOT NULL`;
/** From when on a run may start. Also its place in the queue. */
const due = (run: string): string => `COALESCE(${run}"retryAvailableAt", ${run}"enqueuedAt")`;

const INDEXES = [
  { parent: `"idx_flow_runs_queue"`, suffix: '_queue', definition: `("priorityTier", "organizationId", (${due('')})) WHERE ${waiting('')}` },
  // To step over many runs at once that this worker can't start: those of a flow with the same steps.
  { parent: `"idx_flow_runs_queue_flows"`, suffix: '_queuef', definition: `("priorityTier", "organizationId", ("attempt" > 1), "flowId", "stepSetId", (${due('')})) WHERE ${waiting('')}` },
  { parent: `"idx_flow_runs_org_running"`, suffix: '_orgrun', definition: `("organizationId") WHERE "status" = 'RUNNING' AND "executionTargetAgentId" IS NULL` },
];

/** What a worker may call, and what the reaper may. Everything else in the schema is for the owner, which is svc. */
const GRANTS = {
  kf_runner: [
    'register_worker',
    'beat_worker',
    'claim_next_run',
    'claimed_run',
    'get_run_for_execution',
    'get_secret_refs',
    'get_platform_setting',
    'times_lost',
    'record_first_write',
    'record_stop',
    'heartbeat',
    'persist_vertex_config_hashes',
    'finish_run',
    'reset_for_retry',
    'give_back_run',
  ],
  kf_reaper: ['find_stale_running', 'revalidate_and_fail', 'revalidate_and_retry', 'count_waiting_by_tier', 'find_unserviceable_runs'],
};

/**
 * The functions through which workers, in whatever language, use this database. A worker signs in
 * as a member of the role `kf_runner`, the reaper as one of `kf_reaper`; neither can read a table.
 *
 * THE NONCE. A claim gives the run a new `enqueueNonce`, and only who knows it can read the run or
 * write to it. Whoever puts the run back changes it, so a worker that comes back late finds that the
 * run is no longer its own. No function hands out the nonce of a run that the caller has not claimed.
 *
 * THE CLAIM (`claim_next_run`)
 *  - A run is taken only by a worker that knows all its steps (`stepSetId`, `register_worker`). A run
 *    without `stepSetId` is taken by nobody. Both show up in `find_unserviceable_runs`.
 *  - The limit of an organization is exact: runs are counted and claimed under a lock for this
 *    organization. The look before is without a lock, so a worker takes locks only where it probably
 *    finds something, and has one at most. If all it could take belongs to organizations whose
 *    lock others have, it waits for them.
 *  - Organizations take turns: each worker goes around them in the order of their ids, and goes on
 *    behind the one it served last. Within an organization the run goes first that is due the longest.
 *  - HIGH before DEFAULT before LOW, but one claim of ten begins with LOW and one with DEFAULT, so
 *    that these go on, too, while there is always something in HIGH.
 *  - A suspended organization starts no runs, but attempts after the first go on (D11). Runs of deleted
 *    flows are not started; svc cancels them (`cancelWaitingRunsOfDeletedFlows`).
 *
 * CHARGES. The triggers of AddFlowRunsComputeAttempts and AddComputeLossAllowance tell from the
 * writes here how an attempt ended. So: `give_back_run` and `revalidate_and_retry` set `unwrittenNonce`
 * to null in the statement that sets QUEUED, and `reset_for_retry` does not; `record_stop` comes before
 * `give_back_run`; the error `worker_lost` has no `details`.
 *
 * TIMES come from the clock of the database. Callers pass how long something is ago or shall take.
 *
 * `search_path`: pg_temp stands last and all tables are written with their schema, so that no table
 * or function of the caller can take the place of one of these. `public` is in it for the triggers.
 */
export class CreateRunnerV1Functions1781570000000 implements MigrationInterface, RepeatableMigration {
  name = 'CreateRunnerV1Functions1781570000000';
  transaction = false;
  repeatable = { rebuilds: new RegExp(`^${TABLE}_.+(${INDEXES.map((i) => i.suffix).join('|')})$`) };

  public async up(queryRunner: QueryRunner): Promise<void> {
    // Roles belong to the whole server: another database may have made them already, or be about to.
    await queryRunner.query(`
      DO $$
      DECLARE wanted text;
      BEGIN
        FOREACH wanted IN ARRAY ARRAY['kf_runner', 'kf_reaper'] LOOP
          CONTINUE WHEN EXISTS (SELECT FROM pg_roles WHERE rolname = wanted);
          BEGIN
            EXECUTE format('CREATE ROLE %I NOLOGIN', wanted);
          EXCEPTION
            WHEN duplicate_object OR unique_violation THEN NULL;
            WHEN insufficient_privilege THEN
              RAISE EXCEPTION 'The database user % may not create the role %.', current_user, wanted
                USING ERRCODE = 'insufficient_privilege', HINT = 'Let an administrator run: CREATE ROLE kf_runner NOLOGIN; CREATE ROLE kf_reaper NOLOGIN; and then migrate again.';
          END;
        END LOOP;
      END $$`);

    await queryRunner.query(`
      ALTER TABLE "flow_runs" ADD COLUMN IF NOT EXISTS "stepSetId" uuid;
      CREATE SCHEMA IF NOT EXISTS "runner_v1";
      REVOKE ALL ON SCHEMA "runner_v1" FROM PUBLIC;

      -- Which steps runs need, as 'componentId@version'. Many runs share a set.
      CREATE TABLE IF NOT EXISTS "runner_v1"."step_sets" (
        "stepSetId" uuid PRIMARY KEY,
        "steps" text[] NOT NULL
      );
      CREATE TABLE IF NOT EXISTS "runner_v1"."workers" (
        "workerId" text PRIMARY KEY,
        "tiers" public.run_priority_tier_enum[] NOT NULL,
        -- An object with the steps as keys: a key is found at once, an element of an array is not.
        "steps" jsonb NOT NULL,
        "heartbeatAt" timestamptz NOT NULL DEFAULT now(),
        "claims" bigint NOT NULL DEFAULT 0,
        -- The organization served last, of each tier.
        "lastHigh" uuid NOT NULL DEFAULT gen_random_uuid(),
        "lastDefault" uuid NOT NULL DEFAULT gen_random_uuid(),
        "lastLow" uuid NOT NULL DEFAULT gen_random_uuid()
      )`);

    for (const { parent, suffix, definition } of INDEXES) {
      await queryRunner.query(`CREATE INDEX IF NOT EXISTS ${parent} ON ONLY "${TABLE}" ${definition}`);
      // For each partition CONCURRENTLY, as in AddFlowRunsComputeAttempts: runs go on meanwhile.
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

    // One call, so Postgres makes all functions with their rights, or none.
    await queryRunner.query(`${QUEUE}\n${RUN}\n${REAPER}
      DO $$
      DECLARE f regprocedure;
      BEGIN
        FOR f IN SELECT p.oid FROM pg_proc p WHERE p.pronamespace = 'runner_v1'::regnamespace LOOP
          EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, "kf_runner", "kf_reaper"', f);
        END LOOP;
      END $$;
      -- As in every new database since Postgres 15; one that was upgraded may still allow it.
      REVOKE CREATE ON SCHEMA "public" FROM PUBLIC;
      REVOKE ALL ON ALL TABLES IN SCHEMA "public", "runner_v1" FROM "kf_runner", "kf_reaper";
      ${Object.entries(GRANTS)
        .map(([role, functions]) => `GRANT USAGE ON SCHEMA "runner_v1" TO "${role}"; GRANT EXECUTE ON FUNCTION ${functions.map((f) => `"runner_v1"."${f}"`).join(', ')} TO "${role}";`)
        .join('\n')}`);
  }

  /** The roles stay: another database of this server may use them. */
  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP SCHEMA IF EXISTS "runner_v1" CASCADE;
      DROP INDEX IF EXISTS ${INDEXES.map((i) => i.parent).join(', ')};
      ALTER TABLE "flow_runs" DROP COLUMN IF EXISTS "stepSetId"`);
  }
}

const WRITES = `LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp`;
const READS = `LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp`;

/** When a RUNNING run was last known to live. The claim writes a heartbeat, but a row written by hand may lack one. */
const SILENT = `(r."heartbeatAt" < now() - make_interval(secs => p_stale_after_s) OR (r."heartbeatAt" IS NULL AND COALESCE(r."startedAt", r."enqueuedAt") < now() - make_interval(secs => p_stale_after_s)))`;

const QUEUE = `
  -- For svc: the id of a set of steps, which it writes to the run.
  CREATE OR REPLACE FUNCTION "runner_v1"."step_set"(p_steps text[]) RETURNS uuid ${WRITES} AS $$
  DECLARE
    v_steps text[] := ARRAY(SELECT DISTINCT s COLLATE "C" FROM unnest(p_steps) s WHERE s IS NOT NULL ORDER BY 1);
    v_id uuid := md5(to_jsonb(v_steps)::text)::uuid;
  BEGIN
    INSERT INTO "runner_v1"."step_sets" VALUES (v_id, v_steps) ON CONFLICT DO NOTHING;
    RETURN v_id;
  END $$;

  CREATE OR REPLACE FUNCTION "runner_v1"."register_worker"(p_worker_id text, p_tiers text[], p_steps text[]) RETURNS void ${WRITES} AS $$
  BEGIN
    IF COALESCE(p_worker_id, '') = '' OR COALESCE(cardinality(p_tiers), 0) = 0 OR COALESCE(cardinality(p_steps), 0) = 0 THEN
      RAISE EXCEPTION 'A worker needs an id, a tier and a step.' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    DELETE FROM "runner_v1"."workers" WHERE "heartbeatAt" < now() - interval '1 day' AND "workerId" <> p_worker_id;
    INSERT INTO "runner_v1"."workers" ("workerId", "tiers", "steps")
    VALUES (p_worker_id, p_tiers::public.run_priority_tier_enum[], (SELECT jsonb_object_agg(s, true) FROM unnest(p_steps) s WHERE s IS NOT NULL))
    ON CONFLICT ("workerId") DO UPDATE SET "tiers" = EXCLUDED."tiers", "steps" = EXCLUDED."steps", "heartbeatAt" = now();
  END $$;

  -- False: this worker is not known (any more), and has to register again.
  CREATE OR REPLACE FUNCTION "runner_v1"."beat_worker"(p_worker_id text) RETURNS boolean ${WRITES} AS $$
  BEGIN
    UPDATE "runner_v1"."workers" SET "heartbeatAt" = now() WHERE "workerId" = p_worker_id;
    RETURN FOUND;
  END $$;

  -- The run of this organization and tier that is due the longest and that a worker with these steps can start.
  CREATE OR REPLACE FUNCTION "runner_v1"."startable_run"(p_organization_id uuid, p_tier public.run_priority_tier_enum, p_active boolean, p_steps jsonb)
  RETURNS TABLE("flowRunId" uuid, "enqueuedAt" timestamptz) LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  DECLARE
    v_seen int := 0;
    r record;
  BEGIN
    -- Nearly always it is the first one.
    IF p_active THEN
      FOR r IN
        SELECT q."flowRunId", q."enqueuedAt", q."flowId", q."stepSetId"
          FROM "public"."flow_runs" q
         WHERE ${waiting('q.')} AND q."priorityTier" = p_tier AND q."organizationId" = p_organization_id AND ${due('q.')} <= now()
         ORDER BY ${due('q.')} LIMIT 10
      LOOP
        v_seen := v_seen + 1;
        IF EXISTS (SELECT FROM "runner_v1"."step_sets" s WHERE s."stepSetId" = r."stepSetId" AND p_steps ?& s."steps")
           AND NOT EXISTS (SELECT FROM "public"."flows" f WHERE f."flowId" = r."flowId" AND f."deletedDate" IS NOT NULL) THEN
          RETURN QUERY SELECT r."flowRunId", r."enqueuedAt";
          RETURN;
        END IF;
      END LOOP;
      IF v_seen < 10 THEN
        RETURN;
      END IF;
    END IF;
    -- Then not run by run: there may be 100,000 of a flow that this worker can't start.
    RETURN QUERY
      WITH RECURSIVE "groups" AS (
        SELECT b."begun", '00000000-0000-0000-0000-000000000000'::uuid AS "flowId", '00000000-0000-0000-0000-000000000000'::uuid AS "stepSetId"
          FROM (SELECT true AS "begun" UNION ALL SELECT false WHERE p_active) b
        UNION ALL
        SELECT p."begun", n."flowId", n."stepSetId"
          FROM "groups" p
         CROSS JOIN LATERAL (
           -- All columns in the comparison and in the order: so no other index will do (see claim_next_run).
           SELECT q."priorityTier", q."organizationId", q."attempt" > 1 AS "begun", q."flowId", q."stepSetId" FROM "public"."flow_runs" q
            WHERE ${waiting('q.')} AND (q."priorityTier", q."organizationId", q."attempt" > 1, q."flowId", q."stepSetId") > (p_tier, p_organization_id, p."begun", p."flowId", p."stepSetId")
            ORDER BY 1, 2, 3, 4, 5 LIMIT 1) n
         WHERE n."priorityTier" = p_tier AND n."organizationId" = p_organization_id AND n."begun" = p."begun"
      )
      SELECT o."flowRunId", o."enqueuedAt"
        FROM "groups" g
        JOIN "runner_v1"."step_sets" s ON s."stepSetId" = g."stepSetId" AND p_steps ?& s."steps"
       CROSS JOIN LATERAL (
         SELECT q."flowRunId", q."enqueuedAt", ${due('q.')} AS "due" FROM "public"."flow_runs" q
          WHERE ${waiting('q.')} AND q."priorityTier" = p_tier AND q."organizationId" = p_organization_id AND (q."attempt" > 1) = g."begun"
            AND q."flowId" = g."flowId" AND q."stepSetId" = g."stepSetId" AND ${due('q.')} <= now()
          ORDER BY ${due('q.')} LIMIT 1) o
       WHERE NOT EXISTS (SELECT FROM "public"."flows" f WHERE f."flowId" = g."flowId" AND f."deletedDate" IS NOT NULL)
       ORDER BY o."due" LIMIT 1;
  END $$;

  CREATE OR REPLACE FUNCTION "runner_v1"."has_room"(p_organization_id uuid, p_limit int) RETURNS boolean
  LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
    SELECT count(*) < p_limit FROM (
      SELECT FROM "public"."flow_runs" r WHERE r."organizationId" = p_organization_id AND r."status" = 'RUNNING' AND r."executionTargetAgentId" IS NULL LIMIT greatest(p_limit, 0)) x
  $$;

  -- Claims a run of this organization, or returns null and holds no lock of it.
  CREATE OR REPLACE FUNCTION "runner_v1"."claim_of"(p_organization_id uuid, p_tier public.run_priority_tier_enum, p_steps jsonb, p_wait boolean, p_worker_id text, p_runner_version text, p_runner_instance_id text, p_nonce text)
  RETURNS jsonb LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public, pg_temp AS $$
  DECLARE
    v_key bigint := hashtextextended('claim_run:' || p_organization_id, 0);
    v_org record;
    v_run record;
    v_claimed jsonb;
  BEGIN
    IF p_wait THEN
      PERFORM pg_advisory_xact_lock(v_key);
    ELSIF NOT pg_try_advisory_xact_lock(v_key) THEN
      RETURN '"busy"';
    END IF;
    -- Under the lock everything is looked at again: each statement sees what others have committed by now.
    SELECT o."isActive", o."runsMaxConcurrent" INTO v_org FROM "public"."organizations" o WHERE o."organizationId" = p_organization_id;
    IF "runner_v1"."has_room"(p_organization_id, v_org."runsMaxConcurrent") THEN
      SELECT * INTO v_run FROM "runner_v1"."startable_run"(p_organization_id, p_tier, v_org."isActive", p_steps);
      -- svc may cancel the run or its organization may be suspended at this moment, so the conditions stand here, too.
      UPDATE "public"."flow_runs" r
         SET "status" = 'RUNNING', "workerId" = p_worker_id, "runnerVersion" = p_runner_version, "runnerInstanceId" = p_runner_instance_id,
             "startedAt" = clock_timestamp(), "heartbeatAt" = clock_timestamp(), "enqueueNonce" = p_nonce, "unwrittenNonce" = p_nonce, "updatedDate" = now()
       WHERE r."flowRunId" = v_run."flowRunId" AND r."enqueuedAt" = v_run."enqueuedAt" AND r."status" = 'QUEUED' AND r."executionTargetAgentId" IS NULL
         AND (r."attempt" > 1 OR EXISTS (SELECT FROM "public"."organizations" o WHERE o."organizationId" = r."organizationId" AND o."isActive"))
         AND NOT EXISTS (SELECT FROM "public"."flows" f WHERE f."flowId" = r."flowId" AND f."deletedDate" IS NOT NULL)
      RETURNING jsonb_build_object('flowRunId', r."flowRunId", 'organizationId', r."organizationId", 'flowId', r."flowId", 'priorityTier', r."priorityTier",
                                   'attempt', r."attempt", 'enqueueNonce', r."enqueueNonce", 'startedAt', r."startedAt") INTO v_claimed;
    END IF;
    IF v_claimed IS NULL THEN
      -- Only going back to before the block gives the lock free before the end of the transaction.
      RAISE EXCEPTION USING ERRCODE = 'KF001';
    END IF;
    RETURN v_claimed;
  EXCEPTION
    WHEN SQLSTATE 'KF001' THEN RETURN NULL;
    WHEN lock_not_available THEN RETURN '"busy"';
  END $$;

  -- Null: there is nothing for this worker at the moment. The nonce is one that the caller has just made.
  CREATE OR REPLACE FUNCTION "runner_v1"."claim_next_run"(p_worker_id text, p_runner_version text, p_runner_instance_id text, p_nonce uuid)
  RETURNS jsonb ${WRITES} SET lock_timeout = '2s' AS $$
  DECLARE
    v_worker record;
    v_steps jsonb;
    v_tier public.run_priority_tier_enum;
    v_found public.run_priority_tier_enum;
    v_last uuid;
    v_org uuid;
    v_from uuid;
    v_wrapped boolean;
    v_claimed jsonb;
    v_busy jsonb := '[]';
    v_item jsonb;
  BEGIN
    IF p_nonce IS NULL THEN
      RAISE EXCEPTION 'A claim needs a nonce.' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    -- With one snapshot for the whole transaction the count under the lock would be an old one.
    IF current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'Runs are claimed in READ COMMITTED only.' USING ERRCODE = 'invalid_transaction_state';
    END IF;
    SELECT w."tiers", w."claims", w."lastHigh", w."lastDefault", w."lastLow", w."steps" INTO v_worker FROM "runner_v1"."workers" w WHERE w."workerId" = p_worker_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'The worker % is not registered.', p_worker_id USING ERRCODE = 'KF002';
    END IF;
    v_steps := v_worker."steps" || '{}'; -- unpacked once, not at each use

    <<tiers>>
    FOREACH v_tier IN ARRAY (CASE v_worker."claims" % 10 WHEN 4 THEN '{DEFAULT,HIGH,LOW}' WHEN 9 THEN '{LOW,HIGH,DEFAULT}' ELSE '{HIGH,DEFAULT,LOW}' END)::public.run_priority_tier_enum[] LOOP
      CONTINUE WHEN NOT v_tier = ANY(v_worker."tiers");
      v_last := CASE v_tier WHEN 'HIGH' THEN v_worker."lastHigh" WHEN 'DEFAULT' THEN v_worker."lastDefault" ELSE v_worker."lastLow" END;
      v_from := v_last;
      v_wrapped := false;
      LOOP
        -- Not \`"priorityTier" = v_tier\`: any index by organization would do for that, and Postgres might read all runs of
        -- the table along it to find that none waits in this tier. Only the index of the queue has this order.
        SELECT q."organizationId", q."priorityTier" INTO v_org, v_found FROM "public"."flow_runs" q
         WHERE ${waiting('q.')} AND (q."priorityTier", q."organizationId") > (v_tier, v_from) ORDER BY q."priorityTier", q."organizationId" LIMIT 1;
        IF v_found IS DISTINCT FROM v_tier OR (v_wrapped AND v_org > v_last) THEN
          EXIT WHEN v_wrapped;
          v_wrapped := true;
          -- No organization has this id.
          v_from := '00000000-0000-0000-0000-000000000000';
          CONTINUE;
        END IF;
        v_from := v_org;
        CONTINUE WHEN NOT EXISTS (
          SELECT FROM "public"."organizations" o
           WHERE o."organizationId" = v_org AND "runner_v1"."has_room"(v_org, o."runsMaxConcurrent")
             AND EXISTS (SELECT FROM "runner_v1"."startable_run"(v_org, v_tier, o."isActive", v_steps)));
        v_claimed := "runner_v1"."claim_of"(v_org, v_tier, v_steps, false, p_worker_id, p_runner_version, p_runner_instance_id, p_nonce::text);
        IF v_claimed = '"busy"' THEN
          v_busy := v_busy || jsonb_build_object('org', v_org, 'tier', v_tier);
          v_claimed := NULL;
        END IF;
        EXIT tiers WHEN v_claimed IS NOT NULL;
      END LOOP;
    END LOOP;

    -- Others claim at this moment in every organization that has something. Without this, only one
    -- worker at a time would find work in an installation with one organization.
    IF v_claimed IS NULL THEN
      FOR v_item IN SELECT b FROM jsonb_array_elements(v_busy) WITH ORDINALITY x(b, n) ORDER BY n LIMIT 5 LOOP
        v_org := v_item ->> 'org';
        v_tier := v_item ->> 'tier';
        v_claimed := "runner_v1"."claim_of"(v_org, v_tier, v_steps, true, p_worker_id, p_runner_version, p_runner_instance_id, p_nonce::text);
        v_claimed := NULLIF(v_claimed, '"busy"');
        EXIT WHEN v_claimed IS NOT NULL;
      END LOOP;
    END IF;

    IF v_claimed IS NOT NULL THEN
      UPDATE "runner_v1"."workers" w
         SET "claims" = w."claims" + 1, "heartbeatAt" = now(),
             "lastHigh" = CASE WHEN v_tier = 'HIGH' THEN v_org ELSE w."lastHigh" END,
             "lastDefault" = CASE WHEN v_tier = 'DEFAULT' THEN v_org ELSE w."lastDefault" END,
             "lastLow" = CASE WHEN v_tier = 'LOW' THEN v_org ELSE w."lastLow" END
       WHERE w."workerId" = p_worker_id;
    END IF;
    RETURN v_claimed;
  END $$;

  -- When the answer to a claim was lost: did it arrive all the same? The answer again, or null.
  CREATE OR REPLACE FUNCTION "runner_v1"."claimed_run"(p_worker_id text, p_nonce uuid) RETURNS jsonb ${READS} AS $$
    SELECT jsonb_build_object('flowRunId', r."flowRunId", 'organizationId', r."organizationId", 'flowId', r."flowId", 'priorityTier', r."priorityTier",
                              'attempt', r."attempt", 'enqueueNonce', r."enqueueNonce", 'startedAt', r."startedAt")
      FROM "public"."flow_runs" r
     WHERE r."status" = 'RUNNING' AND r."executionTargetAgentId" IS NULL AND r."workerId" = p_worker_id AND r."enqueueNonce" = p_nonce::text
  $$;`;

/** The run that the caller has claimed. `=` is never true for a nonce that is null. */
const MINE = `r."flowRunId" = p_flow_run_id AND r."status" = 'RUNNING' AND r."executionTargetAgentId" IS NULL AND r."enqueueNonce" = p_nonce::text`;

const RUN = `
  CREATE OR REPLACE FUNCTION "runner_v1"."get_run_for_execution"(p_flow_run_id uuid, p_nonce uuid) RETURNS jsonb ${READS} AS $$
    SELECT to_jsonb(r) - '{result,error,computeAttempts,computeChargedAt,keptComputeMs,stoppedNonce,wroteNonce,unwrittenNonce,totalCostMicros,unpricedCallCount}'::text[]
           || jsonb_build_object('organizationIsActive', o."isActive")
      FROM "public"."flow_runs" r JOIN "public"."organizations" o ON o."organizationId" = r."organizationId"
     WHERE ${MINE}
  $$;

  CREATE OR REPLACE FUNCTION "runner_v1"."get_secret_refs"(p_flow_run_id uuid, p_nonce uuid, p_secret_ref_ids uuid[])
  RETURNS TABLE("secretRefId" uuid, "organizationId" uuid, "isActive" boolean, "vaultPath" text) ${READS} AS $$
    SELECT s."secretRefId", s."organizationId", s."isActive", s."vaultPath"
      FROM "public"."flow_runs" r JOIN "public"."secret_refs" s ON s."organizationId" = r."organizationId"
     WHERE ${MINE} AND s."secretRefId" = ANY(p_secret_ref_ids)
  $$;

  CREATE OR REPLACE FUNCTION "runner_v1"."get_platform_setting"(p_key text) RETURNS text ${READS} AS $$
    SELECT s."value" FROM "public"."platform_settings" s WHERE s."key" = p_key AND p_key IN ('schema_validate_timeout_ms')
  $$;

  -- How many attempts of the run have ended with their worker, stopped or lost.
  CREATE OR REPLACE FUNCTION "runner_v1"."times_lost"(p_flow_run_id uuid, p_nonce uuid) RETURNS int ${READS} AS $$
    SELECT COALESCE(jsonb_array_length(jsonb_path_query_array(r."computeAttempts", '$[*] ? (@.lost == true)')), 0) FROM "public"."flow_runs" r WHERE ${MINE}
  $$;

  -- Before the first write to the outside. False: the attempt no longer owns the run, and must not write.
  CREATE OR REPLACE FUNCTION "runner_v1"."record_first_write"(p_flow_run_id uuid, p_nonce uuid, p_harmless boolean) RETURNS boolean ${WRITES} AS $$
  BEGIN
    UPDATE "public"."flow_runs" r SET "wroteNonce" = r."enqueueNonce", "unwrittenNonce" = CASE WHEN p_harmless THEN r."unwrittenNonce" END WHERE ${MINE};
    RETURN FOUND;
  END $$;

  -- The worker is told to stop, and these attempts run on it.
  CREATE OR REPLACE FUNCTION "runner_v1"."record_stop"(p_flow_run_ids uuid[], p_nonces uuid[]) RETURNS int ${WRITES} AS $$
  DECLARE v_count int;
  BEGIN
    UPDATE "public"."flow_runs" r SET "stoppedNonce" = r."enqueueNonce" FROM unnest(p_flow_run_ids, p_nonces) a(p_flow_run_id, p_nonce) WHERE ${MINE.replace(/p_flow_run_id|p_nonce/g, 'a.$&')};
    GET DIAGNOSTICS v_count = ROW_COUNT;
    RETURN v_count;
  END $$;

  CREATE OR REPLACE FUNCTION "runner_v1"."heartbeat"(p_flow_run_id uuid, p_nonce uuid) RETURNS boolean ${WRITES} AS $$
  BEGIN
    UPDATE "public"."flow_runs" r SET "heartbeatAt" = now() WHERE ${MINE};
    RETURN FOUND;
  END $$;

  CREATE OR REPLACE FUNCTION "runner_v1"."persist_vertex_config_hashes"(p_flow_run_id uuid, p_nonce uuid, p_hashes jsonb) RETURNS boolean ${WRITES} AS $$
  BEGIN
    UPDATE "public"."flow_runs" r SET "vertexConfigHashes" = p_hashes, "updatedDate" = now() WHERE ${MINE};
    RETURN FOUND;
  END $$;

  -- Null: the run is over already, or not this attempt's any more. p_ended_ms_ago: the write may have had to wait for the database.
  CREATE OR REPLACE FUNCTION "runner_v1"."finish_run"(p_flow_run_id uuid, p_nonce uuid, p_status text, p_result jsonb, p_error jsonb, p_ended_ms_ago bigint DEFAULT 0) RETURNS jsonb ${WRITES} AS $$
  DECLARE v_ended jsonb;
  BEGIN
    IF p_status IS NULL OR p_status NOT IN ('SUCCEEDED', 'FAILED', 'TIMED_OUT', 'CANCELLED') THEN
      RAISE EXCEPTION 'A run can''t end as %.', p_status USING ERRCODE = 'invalid_parameter_value';
    END IF;
    UPDATE "public"."flow_runs" r
       SET "status" = p_status::public.run_status_enum, "result" = p_result, "error" = p_error, "updatedDate" = now(),
           "finishedAt" = greatest(r."startedAt", clock_timestamp() - greatest(p_ended_ms_ago, 0) * interval '1 millisecond')
     WHERE ${MINE}
    RETURNING jsonb_build_object('organizationId', r."organizationId", 'flowId', r."flowId", 'finishedAt', r."finishedAt") INTO v_ended;
    RETURN v_ended;
  END $$;

  -- The next attempt, after p_retry_after_ms. Without p_seed_outputs the run keeps those it has. Null: as in finish_run.
  CREATE OR REPLACE FUNCTION "runner_v1"."reset_for_retry"(p_flow_run_id uuid, p_nonce uuid, p_seed_outputs jsonb, p_retry_after_ms bigint, p_kept_compute_ms bigint) RETURNS int ${WRITES} AS $$
  DECLARE v_attempt int;
  BEGIN
    UPDATE "public"."flow_runs" r
       SET "status" = 'QUEUED', "attempt" = r."attempt" + 1, "rescueAttempt" = 0, "startedAt" = NULL, "finishedAt" = NULL, "error" = NULL,
           "enqueueNonce" = gen_random_uuid(), "keptComputeMs" = NULLIF(greatest(p_kept_compute_ms, 0), 0), "seedOutputs" = COALESCE(p_seed_outputs, r."seedOutputs"), "updatedDate" = now(),
           "retryAvailableAt" = CASE WHEN p_retry_after_ms > 0 THEN clock_timestamp() + p_retry_after_ms * interval '1 millisecond' END
     WHERE ${MINE}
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
     WHERE ${MINE} AND r."unwrittenNonce" = r."enqueueNonce";
    RETURN FOUND;
  END $$;`;

const REAPER = `
  CREATE OR REPLACE FUNCTION "runner_v1"."find_stale_running"(p_stale_after_s int)
  RETURNS TABLE("flowRunId" uuid, "organizationId" uuid, "flowId" uuid, "priorityTier" text, "attempt" int, "maxRetries" int, "autoRetry" boolean) ${READS} AS $$
    SELECT r."flowRunId", r."organizationId", r."flowId", r."priorityTier"::text, r."attempt", r."maxRetries", r."autoRetry"
      FROM "public"."flow_runs" r WHERE r."status" = 'RUNNING' AND r."executionTargetAgentId" IS NULL AND ${SILENT} LIMIT 500
  $$;

  -- Null: the run is not lost (any more).
  CREATE OR REPLACE FUNCTION "runner_v1"."revalidate_and_fail"(p_flow_run_id uuid, p_stale_after_s int) RETURNS jsonb ${WRITES} AS $$
  DECLARE v_ended jsonb;
  BEGIN
    UPDATE "public"."flow_runs" r
       SET "status" = 'FAILED', "finishedAt" = clock_timestamp(), "updatedDate" = now(),
           "error" = jsonb_build_object('type', 'worker_lost', 'message', format('The worker that ran this run ended before the run was finished (no sign of life for %s seconds). A common cause is a run that needs more memory than its worker has.', p_stale_after_s))
     WHERE r."flowRunId" = p_flow_run_id AND r."status" = 'RUNNING' AND r."executionTargetAgentId" IS NULL AND ${SILENT}
    RETURNING jsonb_build_object('organizationId', r."organizationId", 'flowId', r."flowId", 'finishedAt', r."finishedAt", 'error', r."error",
                                 'flowName', (SELECT f."name" FROM "public"."flows" f WHERE f."flowId" = r."flowId")) INTO v_ended;
    RETURN v_ended;
  END $$;

  -- 'retried', 'may-have-written' (lost, but must not be repeated) or 'not-lost'.
  CREATE OR REPLACE FUNCTION "runner_v1"."revalidate_and_retry"(p_flow_run_id uuid, p_stale_after_s int) RETURNS text ${WRITES} AS $$
  BEGIN
    UPDATE "public"."flow_runs" r
       SET "status" = 'QUEUED', "attempt" = r."attempt" + 1, "rescueAttempt" = 0, "startedAt" = NULL, "finishedAt" = NULL, "error" = NULL,
           "enqueueNonce" = gen_random_uuid(), "retryAvailableAt" = NULL, "unwrittenNonce" = NULL, "updatedDate" = now()
     WHERE r."flowRunId" = p_flow_run_id AND r."status" = 'RUNNING' AND r."executionTargetAgentId" IS NULL AND ${SILENT} AND r."unwrittenNonce" = r."enqueueNonce";
    IF FOUND THEN
      RETURN 'retried';
    END IF;
    PERFORM FROM "public"."flow_runs" r WHERE r."flowRunId" = p_flow_run_id AND r."status" = 'RUNNING' AND r."executionTargetAgentId" IS NULL AND ${SILENT};
    RETURN CASE WHEN FOUND THEN 'may-have-written' ELSE 'not-lost' END;
  END $$;

  -- How many runs of each tier would start now if a worker had a free place, for whoever starts and stops workers. Not those that wait for
  -- something else: for their next attempt, for their organization to be active again, or for one of its own runs to end because it is at
  -- its limit. The limit is for all tiers together, and is given to the higher ones first. Runs of a deleted flow count until svc has cancelled them.
  CREATE OR REPLACE FUNCTION "runner_v1"."count_waiting_by_tier"() RETURNS TABLE("tier" text, "waiting" int) ${READS} AS $$
    WITH queued AS (
      SELECT r."organizationId", r."priorityTier"::text AS tier, count(*) AS runs, count(*) FILTER (WHERE r."attempt" > 1) AS begun
        FROM "public"."flow_runs" r WHERE ${waiting('r.')} AND ${due('r.')} <= now() GROUP BY 1, 2
    ), running AS (
      SELECT r."organizationId", count(*) AS runs FROM "public"."flow_runs" r WHERE r."status" = 'RUNNING' AND r."executionTargetAgentId" IS NULL GROUP BY 1
    ), may AS (
      SELECT q.tier, CASE WHEN o."isActive" THEN q.runs ELSE q.begun END AS runs,
             o."runsMaxConcurrent" - COALESCE(r.runs, 0)
               - COALESCE(sum(CASE WHEN o."isActive" THEN q.runs ELSE q.begun END) OVER (
                   PARTITION BY q."organizationId" ORDER BY array_position(ARRAY['HIGH', 'DEFAULT', 'LOW'], q.tier) ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS free
        FROM queued q JOIN "public"."organizations" o USING ("organizationId") LEFT JOIN running r USING ("organizationId")
    )
    SELECT t, COALESCE((SELECT sum(greatest(0, least(m.runs, m.free)))::int FROM may m WHERE m.tier = t), 0) FROM unnest(ARRAY['HIGH', 'DEFAULT', 'LOW']) t
  $$;

  -- Runs that no living worker can start, with the steps that none of their tier knows (null: svc wrote no steps to the run).
  CREATE OR REPLACE FUNCTION "runner_v1"."find_unserviceable_runs"(p_worker_stale_after_s int, p_waiting_for_s int)
  RETURNS TABLE("flowRunId" uuid, "organizationId" uuid, "flowId" uuid, "priorityTier" text, "missingSteps" text[]) ${READS} AS $$
    WITH alive AS MATERIALIZED (
      SELECT w."tiers", w."steps" FROM "runner_v1"."workers" w WHERE w."heartbeatAt" > now() - make_interval(secs => p_worker_stale_after_s)
    ), kinds AS MATERIALIZED (
      SELECT DISTINCT q."priorityTier", q."stepSetId" FROM "public"."flow_runs" q WHERE ${waiting('q.')}
    ), nobodys AS MATERIALIZED (
      SELECT k."priorityTier", k."stepSetId",
             ARRAY(SELECT s FROM unnest(x."steps") s WHERE NOT EXISTS (SELECT FROM alive a WHERE k."priorityTier" = ANY(a."tiers") AND a."steps" ? s)) AS missing
        FROM kinds k LEFT JOIN "runner_v1"."step_sets" x USING ("stepSetId")
       WHERE NOT EXISTS (SELECT FROM alive a WHERE k."priorityTier" = ANY(a."tiers") AND a."steps" ?& x."steps")
    )
    (SELECT r."flowRunId", r."organizationId", r."flowId", r."priorityTier"::text, n.missing
       FROM nobodys n JOIN "public"."flow_runs" r ON r."priorityTier" = n."priorityTier" AND r."stepSetId" = n."stepSetId"
      WHERE r."status" = 'QUEUED' AND r."executionTargetAgentId" IS NULL AND ${due('r.')} < now() - make_interval(secs => p_waiting_for_s)
      LIMIT 500)
    UNION ALL
    (SELECT r."flowRunId", r."organizationId", r."flowId", r."priorityTier"::text, NULL::text[]
       FROM "public"."flow_runs" r
      WHERE r."status" = 'QUEUED' AND r."executionTargetAgentId" IS NULL AND r."stepSetId" IS NULL AND ${due('r.')} < now() - make_interval(secs => p_waiting_for_s)
      LIMIT 500)
  $$;`;
