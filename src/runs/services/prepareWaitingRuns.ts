import type { ComponentManifestDTO, FlowGraph, RunPriorityTierENUM } from '@kineticflux/shared-dto';
import type { EntityManager } from 'typeorm';
import { MANIFEST_BY_ID } from '../../flows/liveGraph.js';
import { parseStepKey, prepareRun, stepSetIdOf } from './preparedRun.js';

/** Each comes with its graph, which can be some hundred KB. */
const PAGE = 25;

/** A run of the cloud that waits, also one that waits for its next attempt. */
const WAITING = `r."status" = 'QUEUED' AND r."executionTargetAgentId" IS NULL`;

interface WaitingRun {
  flowRunId: string;
  organizationId: string;
  priorityTier: RunPriorityTierENUM;
  targetVertexId: string | null;
  enqueueNonce: string | null;
  stepSetId: string | null;
  flowSnapshot: FlowGraph;
}

/**
 * Prepares the waiting runs again whose components have got a new version since: the workers of a release know only the new
 * one, and without this such a run would wait forever. A run without a step set is one from before there were any.
 *
 * NEVER A LOWER VERSION. While a release rolls out, servers of two versions do this side by side. One leaves alone every run
 * that one with a newer catalog has prepared: a step set with a component of a higher version than here, or one that is not
 * known here at all.
 *
 * It writes only to the run that it has read: still waiting, with the same nonce, so no worker has had it in between, and with
 * the same step set, so no other server has prepared it in between.
 *
 * Returns the tiers of the runs that it changed. Ends early when it is `until()`; the next call goes on, for what is done does not match
 * any more.
 */
export async function prepareWaitingRuns(em: EntityManager, until: () => number, manifests: ReadonlyMap<string, ComponentManifestDTO> = MANIFEST_BY_ID): Promise<{ prepared: number; tiers: Set<RunPriorityTierENUM> }> {
  const sets = await em.query<Array<{ stepSetId: string; steps: string[] }>>(
    `/* @cross-org: system sweep over the waiting runs of all orgs */
     SELECT s."stepSetId", s."steps" FROM "runner_v1"."step_sets" s
      WHERE s."stepSetId" IN (SELECT r."stepSetId" FROM "flow_runs" r WHERE ${WAITING} AND r."stepSetId" IS NOT NULL)`,
  );
  const difference = (steps: string[]): number => {
    const all = steps.map(parseStepKey).map(({ componentId, version }) => version - (manifests.get(componentId)?.version ?? 0));
    return all.some((d) => d > 0) ? 1 : Math.min(0, ...all);
  };
  const notNewer = sets.filter(({ steps }) => difference(steps) <= 0).map((s) => s.stepSetId);
  const outdated = sets.filter(({ steps }) => difference(steps) < 0).map((s) => s.stepSetId);

  const tiers = new Set<RunPriorityTierENUM>();
  let prepared = 0;
  let after = '00000000-0000-0000-0000-000000000000';
  while (Date.now() < until()) {
    const page = await em.query<WaitingRun[]>(
      `/* @cross-org: system sweep over the waiting runs of all orgs */
       SELECT r."flowRunId", r."organizationId", r."priorityTier", r."targetVertexId", r."enqueueNonce", r."stepSetId", r."flowSnapshot"
         FROM "flow_runs" r
        WHERE ${WAITING} AND r."flowRunId" > $1
          AND (r."stepSetId" IS NULL OR r."stepSetId" = ANY($2::uuid[]) OR (r."stepSetId" = ANY($3::uuid[]) AND r."preparedGraph" IS NOT NULL
               -- A step that stopped the run is not in its set. The new version may have an answer to it.
               AND EXISTS (SELECT FROM jsonb_array_elements(r."preparedGraph" -> 'steps') s JOIN unnest($4::text[], $5::int[]) live(id, version) ON live.id = s ->> 'componentId' WHERE (s ->> 'to')::int < live.version)
               AND NOT EXISTS (SELECT FROM jsonb_array_elements(r."preparedGraph" -> 'steps') s LEFT JOIN unnest($4::text[], $5::int[]) live(id, version) ON live.id = s ->> 'componentId' WHERE (s ->> 'to')::int > COALESCE(live.version, 0))))
        ORDER BY r."flowRunId" LIMIT ${PAGE}`,
      [after, outdated, notNewer, [...manifests.keys()], [...manifests.values()].map((m) => m.version)],
    );
    for (const run of page) {
      if (Date.now() >= until()) return { prepared, tiers };
      const { preparedGraph, steps } = prepareRun(run.flowSnapshot, run.targetVertexId, manifests);
      const stepSetId = await stepSetIdOf(em, steps);
      const changed = await em.query<unknown[]>(
        `WITH changed AS (
           UPDATE "flow_runs" r SET "preparedGraph" = $3, "stepSetId" = $4, "updatedDate" = now()
            WHERE r."flowRunId" = $1 AND r."organizationId" = $2 AND ${WAITING}
              AND r."enqueueNonce" IS NOT DISTINCT FROM $5 AND r."stepSetId" IS NOT DISTINCT FROM $6
           RETURNING 1)
         SELECT * FROM changed`,
        [run.flowRunId, run.organizationId, preparedGraph && JSON.stringify(preparedGraph), stepSetId, run.enqueueNonce, run.stepSetId],
      );
      if (changed.length === 0) continue;
      prepared++;
      tiers.add(run.priorityTier);
    }
    if (page.length < PAGE) break;
    after = page[page.length - 1].flowRunId;
  }
  return { prepared, tiers };
}
