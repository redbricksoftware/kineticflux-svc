/**
 * The closed vocabulary of `flow_runs.error.type` values that mean "the PLATFORM
 * failed", not "the flow is broken".
 *
 * Every one of these is (or was) written by a sweeper that force-FAILs a run it
 * found stranded — the run's own steps never reported anything, and nothing about
 * the flow's authoring caused the failure:
 *
 *   - `worker_lost`          — the runner's reaper: the worker died mid-run, and the
 *                              run may not be repeated.
 *   - `enqueue_lost`         — the runner's sweeper: the job of a QUEUED run was lost
 *                              twice.
 *   - `svc_restart`          — no longer written (svc leaves the runs of the cloud to
 *                              the reaper, svc-920-02); kept for existing rows.
 *   - `enqueue_failed`       — no longer written (the QUEUED sweep now leaves such
 *                              a run QUEUED and retries); kept for existing rows.
 *   - `agent_stale_heartbeat`— `AgentDispatcherService`: the on-prem agent stopped
 *                              heartbeating mid-run.
 *   - `agent_offline`        — `AgentDispatcherService`: the agent never came back.
 *
 * SVC-DIAG-4: these are the discriminator the auto-diagnosis eligibility trigger
 * gates on. The sweepers emit one `run.failed` per stranded run, and after
 * a rolling deploy or an OOM that is a burst spanning many distinct flows — each of
 * which would otherwise get its own FlowDiagnosis row and its own PAID LLM call
 * asking a model to diagnose "no heartbeat within 60s". Every one of
 * those answers is guaranteed useless, and the per-(org, flow) SAME_ERROR/cooldown
 * de-dupe does not collapse a fan-out that spans flows.
 *
 * Producers import these constants rather than re-typing the literal, so the set and
 * the strings it must match can never drift apart. If you add a new sweeper that
 * force-FAILs runs for an infrastructure reason, add its type here.
 */
export const PLATFORM_INCIDENT_RUN_ERROR = {
  WORKER_LOST: 'worker_lost',
  ENQUEUE_LOST: 'enqueue_lost',
  SVC_RESTART: 'svc_restart',
  ENQUEUE_FAILED: 'enqueue_failed',
  AGENT_STALE_HEARTBEAT: 'agent_stale_heartbeat',
  AGENT_OFFLINE: 'agent_offline',
} as const;

export type PlatformIncidentRunErrorType = (typeof PLATFORM_INCIDENT_RUN_ERROR)[keyof typeof PLATFORM_INCIDENT_RUN_ERROR];

const PLATFORM_INCIDENT_RUN_ERROR_TYPES: ReadonlySet<string> = new Set<string>(Object.values(PLATFORM_INCIDENT_RUN_ERROR));

/**
 * True when `errorType` is one of the platform-incident markers above.
 *
 * Deliberately an exact match against a named constant — NOT a substring/regex over
 * the human-readable `message`, which would silently start (or stop) matching the
 * first time someone reworded a log string.
 */
export function isPlatformIncidentRunError(errorType: string | null | undefined): boolean {
  return errorType != null && PLATFORM_INCIDENT_RUN_ERROR_TYPES.has(errorType);
}
