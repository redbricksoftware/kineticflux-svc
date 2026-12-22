import { type EntityManager } from 'typeorm';

export interface CancelledRun {
  flowRunId: string;
  organizationId: string;
  flowId: string;
  flowName: string | null;
}

/** Part of the UPDATE with which an executor claims a run. */
export const FLOW_NOT_DELETED = `NOT EXISTS (SELECT 1 FROM "flows" f WHERE f."flowId" = "flow_runs"."flowId" AND f."deletedDate" IS NOT NULL)`;

/**
 * Cancels the runs of deleted flows that wait to be started, those of one flow or
 * of all, in one statement: the deletion calls it in its own transaction, so that
 * a server which stops leaves none behind (svc-114-01, svc-924-01).
 *
 * A run can still become QUEUED after that: one that was being created meanwhile,
 * or one that had begun and is to be repeated. No executor may claim it
 * (`FLOW_NOT_DELETED`; the runner has the same condition in markRunning), and the
 * QUEUED sweep of RunsReconcilerService comes back here for it.
 *
 * The caller hands the result to RunsCancelService.announceCancelled after its commit.
 * If it stops before that, the QUEUED sweep does so (`runsToAnnounce`).
 */
export function cancelWaitingRunsOfDeletedFlows(em: EntityManager, only?: { organizationId: string; flowId: string }): Promise<CancelledRun[]> {
  // The outer SELECT makes TypeORM return plain rows, which it does not for an UPDATE.
  return em.query<CancelledRun[]>(
    `/* @cross-org: the sweep covers the deleted flows of every organization */
     WITH cancelled AS (
       UPDATE "flow_runs" r
          SET "status" = 'CANCELLED', "finishedAt" = now(), "updatedDate" = now()
         FROM "flows" f
        WHERE f."flowId" = r."flowId" AND f."deletedDate" IS NOT NULL AND r."status" = 'QUEUED'
          ${only ? 'AND r."flowId" = $1 AND r."organizationId" = $2' : ''}
       RETURNING r."flowRunId", r."organizationId", r."flowId", f."name" AS "flowName"
     ), pending AS (
       INSERT INTO "pending_run_cancel_events" ("flowRunId", "organizationId", "flowId", "flowName")
       SELECT "flowRunId", "organizationId", "flowId", "flowName" FROM cancelled
     )
     SELECT "flowRunId", "organizationId", "flowId", "flowName" FROM cancelled`,
    only ? [only.flowId, only.organizationId] : [],
  );
}

/** One page of the cancelled runs whose end has not been announced, in the order of the run id. */
export function runsToAnnounce(em: EntityManager, limit: number, after?: string): Promise<CancelledRun[]> {
  return em.query<CancelledRun[]>(
    `/* @cross-org: the sweep covers every organization */
     SELECT "flowRunId", "organizationId", "flowId", "flowName" FROM "pending_run_cancel_events"
      WHERE $2::uuid IS NULL OR "flowRunId" > $2 ORDER BY "flowRunId" LIMIT $1`,
    [limit, after ?? null],
  );
}

/**
 * Takes over the announcement of those of `runs` that nobody has announced, or is
 * announcing now. Whoever gets a run sends its event before the transaction ends:
 * without the commit the next sweep finds it again.
 */
export async function claimAnnouncements(em: EntityManager, runs: CancelledRun[]): Promise<CancelledRun[]> {
  const claimed = await em.query<Array<{ flowRunId: string }>>(
    `/* @cross-org: by the ids of runs that were just read */
     WITH claimed AS (
       DELETE FROM "pending_run_cancel_events" WHERE "flowRunId" IN (
         SELECT "flowRunId" FROM "pending_run_cancel_events" WHERE "flowRunId" = ANY($1::uuid[]) FOR UPDATE SKIP LOCKED)
       RETURNING "flowRunId"
     )
     SELECT "flowRunId" FROM claimed`,
    [runs.map((run) => run.flowRunId)],
  );
  const ids = new Set(claimed.map((row) => row.flowRunId));
  return runs.filter((run) => ids.has(run.flowRunId));
}
