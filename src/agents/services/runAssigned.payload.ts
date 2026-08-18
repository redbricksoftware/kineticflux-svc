// svc/src/agents/services/runAssigned.payload.ts

/**
 * SSE event name for a dispatch push to a connected agent.
 *
 * Named here rather than inline at the `res.write` so the reconciliation
 * endpoint's doc-comments can reference the exact wire event it mirrors.
 */
export const RUN_ASSIGNED_EVENT = 'run-assigned';

/**
 * The dispatch payload an agent receives for one run — over the `run-assigned`
 * SSE frame (live push) OR in the `items` array of `GET /agent/runs/assigned`
 * (reconnect reconciliation).
 *
 * ONE shape, ONE builder, TWO transports. The reconciliation endpoint exists
 * because an agent that reconnects after an SSE outage never learns about runs
 * assigned to it while it was disconnected — the runner feeds each returned item
 * through the SAME `dispatchRun` path a live `run-assigned` event uses, so any
 * field the SSE frame grows and this list does not (or vice versa) is a run the
 * agent executes differently depending on how it heard about it. Both paths call
 * {@link buildRunAssignedPayload}; `runAssigned.payload.spec.ts` pins that they
 * still produce byte-identical payloads.
 */
export interface RunAssignedPayload {
  flowRunId: string;
}

/** Build the dispatch payload for `flowRunId`. Both transports go through here. */
export function buildRunAssignedPayload(flowRunId: string): RunAssignedPayload {
  return { flowRunId };
}
