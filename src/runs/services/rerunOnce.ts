import { FlowRunKindENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';

/** What `EntityManager`, `DataSource` and `Repository` have in common. */
interface Queryable {
  query<T>(sql: string, params: unknown[]): Promise<T>;
}

/** Where a run is in the order of the runs. */
export interface RunPosition {
  flowRunId: string;
  /** `enqueuedAt` with microseconds. */
  at: string;
}

/** What a bulk rerun takes. A single rerun also takes a run that succeeded. */
export const STATUSES_FOR_BULK_RERUN = [RunStatusENUM.FAILED, RunStatusENUM.TIMED_OUT, RunStatusENUM.CANCELLED];

/** Thrown for a rerun that is to happen once, when the run was rerun already. */
export class RunAlreadyRerunError extends Error {
  readonly code = 'ALREADY_RERUN';
  constructor(
    readonly flowRunId: string,
    /** The newest rerun of it. */
    readonly rerunFlowRunId: string,
  ) {
    super(`Run ${flowRunId} was rerun already`);
    this.name = 'RunAlreadyRerunError';
  }
}

/** The newest rerun of each of these runs that has one, whatever came of it: that is what is to be rerun next. A partial run also has a parent, but is no rerun. */
export async function newestRerunsOf(db: Queryable, organizationId: string, flowRunIds: string[]): Promise<Map<string, string>> {
  const rows = await db.query<Array<{ flowRunId: string; rerunFlowRunId: string }>>(
    `SELECT DISTINCT ON ("parentFlowRunId") "parentFlowRunId" AS "flowRunId", "flowRunId" AS "rerunFlowRunId"
     FROM "flow_runs" WHERE "organizationId" = $1 AND "parentFlowRunId" = ANY($2::uuid[]) AND "triggeredBy" = $3
     ORDER BY "parentFlowRunId", "enqueuedAt" DESC, "flowRunId"`,
    [organizationId, flowRunIds, RunTriggerENUM.MANUAL_RERUN],
  );
  return new Map(rows.map((r) => [r.flowRunId, r.rerunFlowRunId]));
}

/**
 * The failed runs of a flow that a bulk rerun can take, the oldest first. Those that were rerun are left out,
 * so that the next request goes on where this one stopped at its limit (svc-967-01). `after` also leaves out
 * those that were looked at and refused: with 500 of them the ones behind never had their turn (svc-971-01).
 * Nor is a run of a chain wanted in which a later one succeeded, also when that is a rerun of another of them.
 */
export async function failedRunsToRerun(db: Queryable, search: { organizationId: string; flowId: string; since: Date | string; until: Date | string; limit: number; after?: RunPosition }): Promise<RunPosition[]> {
  return db.query<RunPosition[]>(
    `SELECT r."flowRunId", to_char(r."enqueuedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "at" FROM "flow_runs" r
     WHERE r."organizationId" = $1 AND r."flowId" = $2 AND r."status" = ANY($3) AND r."kind" = $4 AND r."enqueuedAt" >= $5 AND r."enqueuedAt" <= $6
       AND NOT EXISTS (SELECT 1 FROM "flow_runs" c WHERE c."organizationId" = r."organizationId" AND c."parentFlowRunId" = r."flowRunId" AND c."triggeredBy" = $7)
       AND NOT EXISTS (SELECT 1 FROM "flow_runs" s WHERE s."organizationId" = r."organizationId" AND s."rootFlowRunId" = COALESCE(r."rootFlowRunId", r."flowRunId")
                         AND s."status" = $11 AND s."kind" = $4 AND s."enqueuedAt" > r."enqueuedAt")
       AND ($9::timestamptz IS NULL OR (r."enqueuedAt", r."flowRunId") > ($9::timestamptz, $10::uuid))
     ORDER BY r."enqueuedAt", r."flowRunId" LIMIT $8`,
    [search.organizationId, search.flowId, STATUSES_FOR_BULK_RERUN, FlowRunKindENUM.FULL, search.since, search.until, RunTriggerENUM.MANUAL_RERUN, search.limit, search.after?.at ?? null, search.after?.flowRunId ?? null, RunStatusENUM.SUCCEEDED],
  );
}

/**
 * For the transaction that creates any rerun, also one that may happen twice: a bulk rerun at the same moment
 * waits for it, and then sees it (svc-967-02). The first request may also still be at work when its answer is
 * lost (web-916-01, web-916-02).
 */
export async function lockForRerun(em: Queryable, flowRunId: string): Promise<void> {
  await em.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0::bigint))', [`rerun:${flowRunId}`]);
}

/** Under {@link lockForRerun}. */
export async function assertNotRerun(em: Queryable, organizationId: string, flowRunId: string): Promise<void> {
  const rerunFlowRunId = (await newestRerunsOf(em, organizationId, [flowRunId])).get(flowRunId);
  if (rerunFlowRunId !== undefined) throw new RunAlreadyRerunError(flowRunId, rerunFlowRunId);
}
