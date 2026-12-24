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
 * The same statement notes in `pending_run_cancel_events` that their end has to be told.
 * After its commit the caller calls RunsCancelService.announceCancelled, and if it does
 * not get to that, the QUEUED sweep does.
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

/** After this time a claim counts as left behind by a server that was killed. */
const CLAIM_LEASE = '5 minutes';

/**
 * The next cancelled runs that nobody has announced or is announcing now. The caller sends
 * their events and then calls `announced`, or `unclaim` for those it did not get to.
 * Not one transaction: it would hold a connection while the listeners need theirs.
 */
export function claimAnnouncements(em: EntityManager, limit: number): Promise<Array<CancelledRun & { agentId: string | null }>> {
  return em.query<Array<CancelledRun & { agentId: string | null }>>(
    `/* @cross-org: runs of every organization wait to be announced */
     WITH claimed AS (
       UPDATE "pending_run_cancel_events" SET "claimedAt" = now() WHERE "flowRunId" IN (
         SELECT "flowRunId" FROM "pending_run_cancel_events"
          WHERE "claimedAt" IS NULL OR "claimedAt" < now() - interval '${CLAIM_LEASE}'
          ORDER BY "createdAt" LIMIT $1 FOR UPDATE SKIP LOCKED)
       RETURNING "flowRunId", "organizationId", "flowId", "flowName"
     )
     SELECT c."flowRunId", c."organizationId", c."flowId", c."flowName", r."executionTargetAgentId" AS "agentId"
       FROM claimed c LEFT JOIN "flow_runs" r ON r."flowRunId" = c."flowRunId" AND r."organizationId" = c."organizationId"`,
    [limit],
  );
}

const idsOf = (runs: CancelledRun[]): string[] => runs.map((run) => run.flowRunId);

export async function announced(em: EntityManager, runs: CancelledRun[]): Promise<void> {
  await em.query(`/* @cross-org: by the ids of claimed runs */ DELETE FROM "pending_run_cancel_events" WHERE "flowRunId" = ANY($1::uuid[])`, [idsOf(runs)]);
}

export async function unclaim(em: EntityManager, runs: CancelledRun[]): Promise<void> {
  await em.query(`/* @cross-org: by the ids of claimed runs */ UPDATE "pending_run_cancel_events" SET "claimedAt" = NULL WHERE "flowRunId" = ANY($1::uuid[])`, [idsOf(runs)]);
}
