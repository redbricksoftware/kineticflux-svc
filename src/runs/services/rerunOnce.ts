import { RunTriggerENUM } from '@kineticflux/shared-dto';

/** What `EntityManager`, `DataSource` and `Repository` have in common. */
interface Queryable {
  query<T>(sql: string, params: unknown[]): Promise<T>;
}

/** Thrown for a rerun that is to happen once, when the run was rerun already. */
export class RunAlreadyRerunError extends Error {
  readonly code = 'ALREADY_RERUN';
  constructor(readonly flowRunId: string) {
    super(`Run ${flowRunId} was rerun already`);
    this.name = 'RunAlreadyRerunError';
  }
}

/** Which of these runs were rerun, whatever came of it: what is to be rerun next is the newer run. A partial run also has a parent, but is no rerun. */
export async function rerunIdsOf(db: Queryable, organizationId: string, flowRunIds: string[]): Promise<Set<string>> {
  const rows = await db.query<Array<{ flowRunId: string }>>(`SELECT DISTINCT "parentFlowRunId" AS "flowRunId" FROM "flow_runs" WHERE "organizationId" = $1 AND "parentFlowRunId" = ANY($2::uuid[]) AND "triggeredBy" = $3`, [
    organizationId,
    flowRunIds,
    RunTriggerENUM.MANUAL_RERUN,
  ]);
  return new Set(rows.map((r) => r.flowRunId));
}

/**
 * For the transaction that creates the rerun. The lock makes a second request wait for the first, which may
 * still be at work when its answer is lost (web-916-01, web-916-02).
 */
export async function assertNotRerun(em: Queryable, organizationId: string, flowRunId: string): Promise<void> {
  await em.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0::bigint))', [`rerun:${flowRunId}`]);
  if ((await rerunIdsOf(em, organizationId, [flowRunId])).size > 0) throw new RunAlreadyRerunError(flowRunId);
}
