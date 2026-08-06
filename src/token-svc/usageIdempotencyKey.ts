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

/** A bare Postgres-bigint literal — the only shape `$n::bigint` accepts. */
const BARE_EVENT_SEQ = /^\d+$/;

/**
 * True only for the record-0 shape: a bare bigint literal with no `:recordIndex`
 * suffix. This is what `parkEventSeq`'s `$4::bigint` cast accepts.
 *
 * Stricter than the old `Number.isInteger(Number(x))` check it replaces, which
 * accepted exponent/decimal shapes (`'1e5'`) that Postgres would still reject.
 */
export function isPlainEventSeqToken(token: string): boolean {
  return BARE_EVENT_SEQ.test(token);
}

/**
 * The inverse of {@link eventSeqToken}: recover the run-event's APPLIED eventSeq
 * from a token of either shape.
 *
 * SVC-BUG-084: `appliedEventSeqs` stores one bigint per run EVENT — every record
 * of a multi-record event shares that single seq — so any array membership test
 * (`$n::bigint = ANY("appliedEventSeqs")`) must use the bare value. Threading the
 * compound `<seq>:<recordIndex>` token straight into that predicate made Postgres
 * fail the cast (22P02) server-side, which threw out of the retry processor and
 * burned all 5 BullMQ attempts — raising a FALSE `retry_exhausted` billing-integrity
 * alarm for the exact scenario the retry queue exists to handle (the first attempt's
 * POST had already landed, so no billing was lost).
 *
 * Returns null for a token that carries no usable bigint prefix, so callers can
 * skip-and-warn rather than throw after work has already been committed upstream.
 */
export function bareEventSeq(token: string): string | null {
  const bare = token.split(':')[0];
  return BARE_EVENT_SEQ.test(bare) ? bare : null;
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
 * The idempotency key for one billable CONNECTOR API call.
 *
 * Grammar is `<flowRunId>:<vertexId>:<callSeq>` — deliberately identical in
 * SHAPE to the LLM record-0 key, because it predates this module and token-svc
 * has already stored keys in that form. Changing it would orphan every in-flight
 * retry job and every key token-svc has deduped against, so it is reproduced
 * here rather than renamed; centralising it stops the three writers (consumer
 * ingress, the BullMQ retry job, the reject record) from drifting apart the way
 * the LLM keys did before ROULETTE-2B-FU(a).
 *
 * The two key spaces share the `uq_dropped_llm_usage_reject_idem` unique index
 * on parked reject rows, so the collision question is worth stating: an LLM key
 * carries the folded stream id `ms * 1e5 + seq` (~1.7e17 for any real entry),
 * while `callSeq` is a small per-vertex ordinal. A collision would need a run
 * event whose entire folded stream id was a single-digit-ish integer, which
 * would mean a Redis stream id from within a second of the epoch. Not reachable.
 */
export function connectorUsageIdempotencyKey(flowRunId: string, vertexId: string, callSeq: number): string {
  return `${flowRunId}:${vertexId}:${callSeq}`;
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

/**
 * True when a usage row's stored tokens are NOT a faithful sum of per-record
 * submissions — i.e. `recordCount` (how many individual billable LLM calls
 * were folded into the row) does not equal `appliedEventCount` (how many
 * distinct run events contributed to it). Every path that can re-submit a
 * row's tokens to token-svc must check this BEFORE building a per-record
 * body keyed off one applied seq: re-submitting under record 0's key while
 * unreplayable claims a sum across several distinct billable calls (e.g.
 * RAG's embed + chat) as if it were one record, double-billing whichever of
 * those calls already has a surviving per-record trace elsewhere.
 *
 * `recordCount = appliedEventCount = 0` (a row predating the `recordCount`
 * column) is deliberately UNREPLAYABLE-by-omission at the caller: this
 * function alone returns `false` (0 === 0 reads as "replayable"), so callers
 * that can reach a genuinely empty row (no applied events at all) must guard
 * that case themselves before calling this — this predicate only expresses
 * the recordCount-vs-appliedEventCount comparison, not "was there any usage
 * at all". Both current callers already filter to rows with `costMicros`/
 * `inputTokens+outputTokens` > 0, which cannot occur with zero applied events.
 *
 * ROULETTE-2B-FU(e) introduced this as a private method on the cron sweep
 * (`UsageEventRetrySchedule.isUnreplayable`), decided from the EXPLICIT
 * `recordCount` column rather than inferred from a null `modelSlug`/
 * `providerSlug` (which conflated "multi-record aggregate" with "legacy row
 * predating the column" and with "non-LLM vertex"). Lifted here so the
 * boot-scan reconciler (`UsageRetryReconciler`) can share the SAME check
 * instead of re-deriving it — the reconciler's row shape carries a scalar
 * `eventSeq`, not the cron's `appliedEventSeqs[]` array, so both callers pass
 * normalized `(recordCount, appliedEventCount)` inputs rather than a shared
 * row type.
 */
export function isUsageRecordUnreplayable(recordCount: number, appliedEventCount: number): boolean {
  return recordCount !== appliedEventCount;
}
