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
