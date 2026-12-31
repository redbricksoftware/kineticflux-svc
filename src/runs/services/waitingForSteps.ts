import { FlowRun, type RequiredStep, RunStatusENUM } from '@kineticflux/shared-dto';
import type { Repository } from 'typeorm';
import { WORKER_STALE_AFTER_S } from '../../platform/health/liveWorkers.js';
import { requiredSteps, stepKey } from './preparedRun.js';

/**
 * Why a waiting run does not start: the steps that none of the living workers of its tier knows in the version that the run
 * needs. During a release that ends by itself; after it, a worker of the new version is missing. Undefined when a worker can
 * take the run, or when none is alive at all, which is another trouble (RunnerPoolProbe).
 */
export async function waitingForSteps(runs: Repository<FlowRun>, run: Pick<FlowRun, 'flowRunId' | 'organizationId' | 'status' | 'executionTargetAgentId' | 'flowSnapshot'>): Promise<RequiredStep[] | undefined> {
  if (run.status !== RunStatusENUM.QUEUED || run.executionTargetAgentId) return undefined;
  const [found] = await runs.query<Array<{ missing: string[][] | null; prepared: FlowRun['preparedGraph'] }>>(
    `SELECT r."preparedGraph" AS "prepared",
            (SELECT jsonb_agg((SELECT COALESCE(jsonb_agg(s), '[]') FROM unnest(x."steps") s WHERE NOT w."steps" ? s))
               FROM "runner_v1"."workers" w
              WHERE r."priorityTier" = ANY(w."tiers") AND w."heartbeatAt" > now() - make_interval(secs => $3)) AS "missing"
       FROM "flow_runs" r JOIN "runner_v1"."step_sets" x ON x."stepSetId" = r."stepSetId"
      WHERE r."flowRunId" = $1 AND r."organizationId" = $2 AND r."status" = 'QUEUED'`,
    [run.flowRunId, run.organizationId, WORKER_STALE_AFTER_S],
  );
  // Of the worker that comes closest.
  const [missing] = (found?.missing ?? []).sort((a, b) => a.length - b.length);
  if (!missing?.length) return undefined;
  const graph = found.prepared?.graph ?? run.flowSnapshot;
  const named = requiredSteps(graph, found.prepared?.steps ?? []).filter((step) => missing.includes(stepKey(step)));
  return named.length > 0 ? named : undefined;
}
