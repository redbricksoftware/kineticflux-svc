import { FlowRunKindENUM, RunStatusENUM } from '@kineticflux/shared-dto';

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
    /** The run that took its place. */
    readonly rerunFlowRunId: string,
  ) {
    super(`Run ${flowRunId} was rerun already`);
    this.name = 'RunAlreadyRerunError';
  }
}

/**
 * Whether `s` makes a rerun of the failed run `r` needless: it is another full run of the same chain, and is at
 * work, or succeeded, or is newer. Of several failed runs of a chain only the newest is to be rerun, or the same
 * event would be processed once for each of them (svc-094-05). A partial run is no rerun.
 */
const makesNeedless = (failed: string): string => `s."organizationId" = r."organizationId" AND s."flowRunId" <> r."flowRunId" AND s."kind" = '${FlowRunKindENUM.FULL}'
   AND (s."rootFlowRunId" = COALESCE(r."rootFlowRunId", r."flowRunId") OR s."flowRunId" = r."rootFlowRunId")
   AND (s."status" <> ALL(${failed}) OR (s."enqueuedAt", s."flowRunId") > (r."enqueuedAt", r."flowRunId"))`;

/** For each of these failed runs that is not to be rerun any more: the run that took its place, one that did not fail if there is one, or else the newest. */
export async function rerunsInPlaceOf(db: Queryable, organizationId: string, flowRunIds: string[]): Promise<Map<string, string>> {
  const rows = await db.query<Array<{ flowRunId: string; rerunFlowRunId: string }>>(
    `SELECT DISTINCT ON (r."flowRunId") r."flowRunId", s."flowRunId" AS "rerunFlowRunId"
     FROM "flow_runs" r JOIN "flow_runs" s ON ${makesNeedless('$3')}
     WHERE r."organizationId" = $1 AND r."flowRunId" = ANY($2::uuid[])
     ORDER BY r."flowRunId", s."status" = ANY($3), s."enqueuedAt" DESC, s."flowRunId"`,
    [organizationId, flowRunIds, STATUSES_FOR_BULK_RERUN],
  );
  return new Map(rows.map((r) => [r.flowRunId, r.rerunFlowRunId]));
}

/**
 * The failed runs of a flow that a bulk rerun can take, the oldest first. Those in whose place another run came are left out,
 * so that the next request goes on where this one stopped at its limit (svc-967-01). `after` also leaves out
 * those that were looked at and refused: with 500 of them the ones behind never had their turn (svc-971-01).
 */
export async function failedRunsToRerun(db: Queryable, search: { organizationId: string; flowId: string; since: Date | string; until: Date | string; limit: number; after?: RunPosition }): Promise<RunPosition[]> {
  return db.query<RunPosition[]>(
    `SELECT r."flowRunId", to_char(r."enqueuedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "at" FROM "flow_runs" r
     WHERE r."organizationId" = $1 AND r."flowId" = $2 AND r."status" = ANY($3) AND r."kind" = $4 AND r."enqueuedAt" >= $5 AND r."enqueuedAt" <= $6
       AND NOT EXISTS (SELECT 1 FROM "flow_runs" s WHERE ${makesNeedless('$3')})
       AND ($8::timestamptz IS NULL OR (r."enqueuedAt", r."flowRunId") > ($8::timestamptz, $9::uuid))
     ORDER BY r."enqueuedAt", r."flowRunId" LIMIT $7`,
    [search.organizationId, search.flowId, STATUSES_FOR_BULK_RERUN, FlowRunKindENUM.FULL, search.since, search.until, search.limit, search.after?.at ?? null, search.after?.flowRunId ?? null],
  );
}

/**
 * For the transaction that creates any rerun of the chain, also one that may happen twice: a bulk rerun at the same moment
 * waits for it, and then sees it (svc-967-02). The first request may also still be at work when its answer is
 * lost (web-916-01, web-916-02).
 */
export async function lockForRerun(em: Queryable, rootFlowRunId: string): Promise<void> {
  await em.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0::bigint))', [`rerun:${rootFlowRunId}`]);
}

/** Under {@link lockForRerun}. */
export async function assertNotRerun(em: Queryable, organizationId: string, flowRunId: string): Promise<void> {
  const rerunFlowRunId = (await rerunsInPlaceOf(em, organizationId, [flowRunId])).get(flowRunId);
  if (rerunFlowRunId !== undefined) throw new RunAlreadyRerunError(flowRunId, rerunFlowRunId);
}
