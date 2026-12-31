import type { RunPriorityTierENUM } from '@kineticflux/shared-dto';
import type { EntityManager } from 'typeorm';

/** A worker gives a sign of life every 10 s. */
export const WORKER_STALE_AFTER_S = 30;

export interface LiveWorker {
  workerId: string;
  tiers: RunPriorityTierENUM[];
  version: string | null;
  startedAt: Date;
}

/**
 * The workers of the cloud that are alive. They register in the database, which is also where they take their runs from: one
 * that cannot reach it takes none, whatever Redis says.
 */
export function liveWorkers(em: EntityManager): Promise<LiveWorker[]> {
  return em.query<LiveWorker[]>(
    `SELECT w."workerId", to_jsonb(w."tiers") AS "tiers", w."runnerVersion" AS "version", w."startedAt"
       FROM "runner_v1"."workers" w WHERE w."heartbeatAt" > now() - make_interval(secs => $1) ORDER BY w."workerId"`,
    [WORKER_STALE_AFTER_S],
  );
}
