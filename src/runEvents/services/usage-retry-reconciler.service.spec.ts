import type { Repository } from 'typeorm';
import type { Queue } from 'bullmq';
import { FlowRunVertexResult } from '@kineticflux/shared-dto';
import { UsageRetryReconciler } from './usage-retry-reconciler.service.js';

// svc-31-F4: TokenSvcClientService was unused in UsageRetryReconciler (the actual
// token-svc POST happens in the processor, not here).  Removed from constructor.

function makeRepo(rows: unknown[] = []) {
  return {
    find: jest.fn().mockResolvedValue(rows),
  };
}

function makeQueue() {
  return {
    add: jest.fn().mockResolvedValue(undefined),
  };
}

describe('UsageRetryReconciler', () => {
  it('enqueues orphaned vertex results on boot', async () => {
    const orphanedRows = [
      {
        flowRunId: 'run-1',
        vertexId: 'v1',
        organizationId: 'org-1',
        costMicros: '5000',
        // bigint above 2^53 — a Number() coercion here would corrupt it (P0.3).
        eventSeq: '170000000000000123',
        modelSlug: 'claude-3-5-sonnet',
        providerSlug: 'anthropic',
        inputTokens: '100',
        outputTokens: '50',
        cacheCreationTokens: '0',
        cacheReadTokens: '0',
        usageOccurredAt: new Date('2026-05-24T00:00:00Z'),
      },
    ];
    const repo = makeRepo(orphanedRows);
    const queue = makeQueue();
    const reconciler = new UsageRetryReconciler(repo as unknown as Repository<FlowRunVertexResult>, queue as unknown as Queue);

    await reconciler.onApplicationBootstrap();

    // eventSeq is enqueued as the EXACT string from the row — never Number()-coerced,
    // which would lose precision and break the downstream backfill UPDATE (P0.3).
    expect(queue.add).toHaveBeenCalledWith('usage-retry', expect.objectContaining({ type: 'llm', flowRunId: 'run-1', vertexId: 'v1', eventSeq: '170000000000000123' }), expect.objectContaining({ delay: 5_000, attempts: 3 }));
  });

  it('does nothing when no orphans exist', async () => {
    const repo = makeRepo([]);
    const queue = makeQueue();
    const reconciler = new UsageRetryReconciler(repo as unknown as Repository<FlowRunVertexResult>, queue as unknown as Queue);

    await reconciler.onApplicationBootstrap();

    expect(queue.add).not.toHaveBeenCalled();
  });

  it('SVC-BUG-006: skips aggregated multi-model rows (null modelSlug/providerSlug) instead of re-enqueuing with empty model/llm', async () => {
    const orphanedRows = [
      {
        flowRunId: 'run-agg',
        vertexId: 'v-agg',
        organizationId: 'org-1',
        costMicros: '9000',
        eventSeq: '1',
        modelSlug: null,
        providerSlug: null,
        inputTokens: '10',
        outputTokens: '5',
        cacheCreationTokens: '0',
        cacheReadTokens: '0',
        usageOccurredAt: new Date('2026-05-24T00:00:00Z'),
      },
      {
        flowRunId: 'run-single',
        vertexId: 'v-single',
        organizationId: 'org-1',
        costMicros: '5000',
        eventSeq: '2',
        modelSlug: 'claude-3-5-sonnet',
        providerSlug: 'anthropic',
        inputTokens: '100',
        outputTokens: '50',
        cacheCreationTokens: '0',
        cacheReadTokens: '0',
        usageOccurredAt: new Date('2026-05-24T00:00:00Z'),
      },
    ];
    const repo = makeRepo(orphanedRows);
    const queue = makeQueue();
    const reconciler = new UsageRetryReconciler(repo as unknown as Repository<FlowRunVertexResult>, queue as unknown as Queue);

    await reconciler.onApplicationBootstrap();

    // Only the single-model row is enqueued; the null-model aggregate row is skipped.
    expect(queue.add).toHaveBeenCalledTimes(1);
    expect(queue.add).toHaveBeenCalledWith('usage-retry', expect.objectContaining({ flowRunId: 'run-single' }), expect.anything());
    expect(queue.add).not.toHaveBeenCalledWith('usage-retry', expect.objectContaining({ flowRunId: 'run-agg' }), expect.anything());
  });
});
