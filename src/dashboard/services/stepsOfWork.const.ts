/**
 * Leaves out of `flow_run_vertex_results v` the steps of template tests (svc-1024-03).
 * It asks for the run, not for a test: the steps outlive their run, and the run of a test
 * is deleted after a day. `$1` is the organization and `$2` the start of the time asked for.
 * No run goes on for a month; without a limit Postgres would read all runs there are.
 */
export const IS_STEP_OF_WORK = `v."flowRunId" IN (
           SELECT r."flowRunId" FROM "flow_runs" r
           WHERE r."organizationId" = $1 AND r."enqueuedAt" >= $2::timestamptz - interval '31 days' AND r."triggeredBy" <> 'TEMPLATE_TEST')`;
