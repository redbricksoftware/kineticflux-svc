import { AGGREGATE_KEY_SEGMENT, aggregateUsageTraceKey, eventSeqToken, usageIdempotencyKey, usageIdempotencyKeyFromToken } from './usageIdempotencyKey.js';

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
