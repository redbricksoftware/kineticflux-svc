/**
 * The single source of truth for token-svc admin-usage idempotency keys.
 *
 * The SAME logical billable record must derive the SAME key on every path that
 * can submit or trace it — consumer ingress, the BullMQ retry processor, the
 * cron retry window, the 24h age-out belt, and platform-admin replay. Before
 * ROULETTE-2B-FU(a) each path hand-rolled its own template literal, and the
 * multi-record shapes drifted: ingress emitted a 4-segment key for records ≥1
 * while the belt only ever emitted 3 segments. A trace written under a
 * non-matching key is invisible to token-svc's dedup, so replaying it bills the
 * same tokens twice.
 *
 * Key grammar:
 *   `<flowRunId>:<vertexId>:<eventSeq>`               record 0 (the only record
 *                                                     on a single-record vertex)
 *   `<flowRunId>:<vertexId>:<eventSeq>:<recordIndex>` records ≥1 (e.g. RAG's
 *                                                     chat call after its embed)
 *   `<flowRunId>:<vertexId>:<eventSeq>:aggregate`     a WHOLE-EVENT trace that
 *                                                     is not any one record
 */

/**
 * The per-record suffix carried on BullMQ `UsageRetryJobData.eventSeq` and on
 * `parkEventSeq` inputs. Record 0 keeps the bare bigint so the value still
 * casts to `bigint` for `appliedEventSeqs` array ops; records ≥1 append the
 * index, which is why those cannot be parked (see UsageRetryProcessor).
 */
export function eventSeqToken(eventSeq: string, recordIndex: number): string {
  return recordIndex === 0 ? eventSeq : `${eventSeq}:${recordIndex}`;
}

/** The idempotency key for one billable record of one run event. */
export function usageIdempotencyKey(flowRunId: string, vertexId: string, eventSeq: string, recordIndex = 0): string {
  return usageIdempotencyKeyFromToken(flowRunId, vertexId, eventSeqToken(eventSeq, recordIndex));
}

/**
 * Same key, derived from an already-composed `eventSeqToken`. Used where only
 * the token survived (the BullMQ job's `eventSeq` field), so a job carrying the
 * compound `<seq>:<recordIndex>` form still reproduces its ingress key exactly.
 */
export function usageIdempotencyKeyFromToken(flowRunId: string, vertexId: string, eventSeqToken_: string): string {
  return `${flowRunId}:${vertexId}:${eventSeqToken_}`;
}

/**
 * The final segment of an aggregate-trace key. Non-numeric by construction, so
 * an aggregate key can never collide with a `:<recordIndex>` per-record key.
 */
export const AGGREGATE_KEY_SEGMENT = 'aggregate';

/**
 * The key for a WHOLE-EVENT trace: the durable record the age-out belt writes
 * for a row it cannot decompose back into per-record submissions (a multi-record
 * vertex aggregates to `modelSlug`/`providerSlug` = null — see
 * `aggregateUsageResults` — so its stored tokens are a sum across several
 * distinct billable calls, and its own model is unknown).
 *
 * Such a trace is NOT record 0, so claiming record 0's key would let an admin
 * replay both it and the surviving per-record traces and bill the overlapping
 * tokens twice. It gets its own namespace instead, and is written with reason
 * `retry_age_out_unreplayable` so `replayRejection` refuses to forward it.
 */
export function aggregateUsageTraceKey(flowRunId: string, vertexId: string, eventSeq: string): string {
  return `${flowRunId}:${vertexId}:${eventSeq}:${AGGREGATE_KEY_SEGMENT}`;
}
