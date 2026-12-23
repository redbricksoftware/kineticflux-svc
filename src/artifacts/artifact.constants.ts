/**
 * Shared artifact constants.
 *
 * Extracted from run-artifact.service.ts to break the run-artifact.service ↔
 * signed-url.service import cycle: signed-url needs this sentinel, and
 * run-artifact needs SignedUrlService. Under native ESM that cycle caused a
 * module-eval TDZ ("Cannot access 'SignedUrlService' before initialization").
 * Both services now import the sentinel from this leaf module instead.
 */
export const PLATFORM_S3_SENTINEL = '__platform_s3__' as const;

/**
 * `vertexId` sentinel for run-scoped (rather than vertex-scoped) artifacts —
 * currently only the step-trace JSONL written by StepTraceFlushService via
 * `RunArtifactService.createInternal` (spec §7.3).
 *
 * RESERVED: it is rejected on the caller-facing `createBatch` ingress path (both
 * the internal runner controller and the agent runtime). A caller-supplied
 * sentinel row skips batch dedup, and one carrying `metadataJson.kind =
 * 'step-trace'` makes `existsStepTrace()` true for the run forever, permanently
 * suppressing the genuine step-trace flush.
 */
export const RUN_SENTINEL_VERTEX_ID = 'run' as const;

/** Where the step trace of a run lives in the bucket of the platform. */
export function stepTraceKey(organizationId: string, flowRunId: string): string {
  return `step-traces/${organizationId}/${flowRunId}/steps.jsonl`;
}

/**
 * `metadataJson.kind` discriminator on the step-trace sentinel row. Together
 * with {@link RUN_SENTINEL_VERTEX_ID} this is the identity of a run's step
 * trace — `RunArtifactService.existsStepTrace` and the in-lock re-check in
 * `createInternal` must agree on it exactly, or the idempotency guard and the
 * race guard would be looking for different rows.
 */
export const STEP_TRACE_METADATA_KIND = 'step-trace' as const;
