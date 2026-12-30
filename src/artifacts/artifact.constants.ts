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
 * 'step-trace'` makes `findStepTraceKey()` find one for the run forever, permanently
 * suppressing the genuine step-trace flush.
 */
export const RUN_SENTINEL_VERTEX_ID = 'run' as const;

/**
 * Where the step trace of a run lives in the bucket of the platform. The checksum of the content is in the
 * name: two traces of one run never write the same object, so it stays what its row says (svc-1014-01).
 * Older ones are without it.
 */
export function stepTraceKey(organizationId: string, flowRunId: string, checksum?: string): string {
  return `step-traces/${organizationId}/${flowRunId}/${checksum ?? 'steps'}.jsonl`;
}

/** The key of a stored trace: one of the two that svc writes for this run, whatever else its row says. */
export function stepTraceKeyOfRow(row: { organizationId: string; flowRunId: string; checksum?: string | null; destinationRef?: unknown }): string {
  const own = row.checksum ? stepTraceKey(row.organizationId, row.flowRunId, row.checksum) : undefined;
  const named = (row.destinationRef as { bucketKey?: unknown } | null | undefined)?.bucketKey;
  return own !== undefined && named === own ? own : stepTraceKey(row.organizationId, row.flowRunId);
}

/** Far more than a step gives. A longer line is neither stored nor read into memory. */
export const STEP_TRACE_MAX_LINE_CHARS = 16 * 1024 * 1024;

const OMITTED = {
  'too long': 'This part of the trace is too large to be shown.',
  'too much': 'This part of the trace is left out, because the trace of this run is too large.',
  unreadable: 'This part of the trace could not be read.',
};

/** Stands in a step trace for a line that is left out. Clients show it like an error of the step. */
export function omittedTraceLine(why: 'too long' | 'too much' | 'unreadable', of: { vertexId?: unknown; ts?: unknown } = {}): string {
  const message = OMITTED[why];
  return JSON.stringify({ vertexId: of.vertexId ?? '', ts: of.ts ?? '', block: { type: 'error', reason: 'unknown', message } });
}

/**
 * `metadataJson.kind` discriminator on the step-trace sentinel row. Together
 * with {@link RUN_SENTINEL_VERTEX_ID} this is the identity of a run's step
 * trace — `RunArtifactService.findStepTraceKey` and the in-lock re-check in
 * `createInternal` must agree on it exactly, or the idempotency guard and the
 * race guard would be looking for different rows.
 */
export const STEP_TRACE_METADATA_KIND = 'step-trace' as const;
