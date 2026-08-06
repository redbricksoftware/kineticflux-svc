import { AGGREGATE_KEY_SEGMENT, aggregateUsageTraceKey, bareEventSeq, eventSeqToken, isPlainEventSeqToken, isUsageRecordUnreplayable, usageIdempotencyKey, usageIdempotencyKeyFromToken } from './usageIdempotencyKey.js';

const RUN = 'fr-1';
const VERTEX = 'v-abc';
const SEQ = '171624960012300000';

describe('usageIdempotencyKey', () => {
  it('record 0 keeps the 3-segment legacy key', () => {
    expect(usageIdempotencyKey(RUN, VERTEX, SEQ)).toBe(`${RUN}:${VERTEX}:${SEQ}`);
    expect(usageIdempotencyKey(RUN, VERTEX, SEQ, 0)).toBe(`${RUN}:${VERTEX}:${SEQ}`);
  });

  it('records >=1 append the record index', () => {
    expect(usageIdempotencyKey(RUN, VERTEX, SEQ, 1)).toBe(`${RUN}:${VERTEX}:${SEQ}:1`);
    expect(usageIdempotencyKey(RUN, VERTEX, SEQ, 2)).toBe(`${RUN}:${VERTEX}:${SEQ}:2`);
  });

  it('derives the identical key from a compound eventSeq token — the shape a BullMQ retry job carries', () => {
    for (const recordIndex of [0, 1, 5]) {
      expect(usageIdempotencyKeyFromToken(RUN, VERTEX, eventSeqToken(SEQ, recordIndex))).toBe(usageIdempotencyKey(RUN, VERTEX, SEQ, recordIndex));
    }
  });

  it('keeps a bare bigint token for record 0 so it still casts for appliedEventSeqs array ops', () => {
    expect(eventSeqToken(SEQ, 0)).toBe(SEQ);
    expect(eventSeqToken(SEQ, 3)).toBe(`${SEQ}:3`);
  });

  it('the aggregate-trace key can never equal a per-record key (its last segment is non-numeric)', () => {
    const aggregate = aggregateUsageTraceKey(RUN, VERTEX, SEQ);
    expect(aggregate).toBe(`${RUN}:${VERTEX}:${SEQ}:${AGGREGATE_KEY_SEGMENT}`);
    expect(Number.isNaN(Number(AGGREGATE_KEY_SEGMENT))).toBe(true);
    for (let recordIndex = 0; recordIndex < 50; recordIndex++) {
      expect(aggregate).not.toBe(usageIdempotencyKey(RUN, VERTEX, SEQ, recordIndex));
    }
  });
});

// SVC-BUG-084: `bareEventSeq` is the inverse of `eventSeqToken` — it recovers the
// value that `appliedEventSeqs` (bigint[], one entry per run EVENT) actually holds.
describe('bareEventSeq / isPlainEventSeqToken', () => {
  it('round-trips every eventSeqToken back to the bare seq', () => {
    for (const recordIndex of [0, 1, 5, 42]) {
      expect(bareEventSeq(eventSeqToken(SEQ, recordIndex))).toBe(SEQ);
    }
  });

  it('recognizes only the record-0 shape as plain (parkEventSeq\'s $4::bigint contract)', () => {
    expect(isPlainEventSeqToken(eventSeqToken(SEQ, 0))).toBe(true);
    expect(isPlainEventSeqToken(eventSeqToken(SEQ, 1))).toBe(false);
    // Stricter than the Number.isInteger(Number(x)) check it replaced: these all
    // pass that test but Postgres still rejects them as bigint literals.
    for (const bad of ['1e5', '12.0', ' 42', '', '-7']) {
      expect(isPlainEventSeqToken(bad)).toBe(false);
    }
  });

  it('returns null rather than throwing for a token with no bigint prefix', () => {
    for (const bad of ['garbage', '', ':3', 'abc:1']) {
      expect(bareEventSeq(bad)).toBeNull();
    }
  });

  it('preserves full bigint precision (the seq exceeds 2^53)', () => {
    // Deliberately a value that does NOT round-trip through Number(): if the
    // fold ever went via Number(), `= ANY(appliedEventSeqs)` would match zero
    // rows and the backfill would silently no-op (P0.3 billing-integrity).
    const lossySeq = '170000000000000123';
    expect(lossySeq).not.toBe(String(Number(lossySeq))); // sanity
    expect(bareEventSeq(`${lossySeq}:9`)).toBe(lossySeq);
  });
});

// reconciler-recordcount-divergence: shared by UsageEventRetrySchedule (the
// cron) and UsageRetryReconciler (the boot scan) so the two paths cannot
// drift on what "replayable" means.
describe('isUsageRecordUnreplayable', () => {
  it('is replayable when every applied event contributed exactly one record (the common case)', () => {
    expect(isUsageRecordUnreplayable(1, 1)).toBe(false);
  });

  it('is replayable across multiple applied events, one record each', () => {
    expect(isUsageRecordUnreplayable(3, 3)).toBe(false);
  });

  it('is unreplayable when one applied event folded several distinct billable calls (e.g. RAG embed + chat)', () => {
    expect(isUsageRecordUnreplayable(2, 1)).toBe(true);
  });

  it('is unreplayable when recordCount is LESS than appliedEventCount too — any mismatch, not just "more records than events"', () => {
    // Not a realistic production shape (recordCount only ever accumulates
    // alongside appliedEventSeqs), but the predicate is a strict equality
    // check, not a one-directional "at least" comparison — pin that it
    // actually is.
    expect(isUsageRecordUnreplayable(1, 2)).toBe(true);
  });

  // Negative control for the two tests above — proves TRUE isn't returned
  // unconditionally.
  it('negative control: equal counts above 1 are replayable, not vacuously unreplayable', () => {
    expect(isUsageRecordUnreplayable(5, 5)).toBe(false);
  });
});
