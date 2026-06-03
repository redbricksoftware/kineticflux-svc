import type { Repository } from 'typeorm';
import type { Queue } from 'bullmq';
import { FlowRunVertexResult } from '@kineticflux/shared-dto';
import type { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';
import { UsageRetryReconciler } from './usage-retry-reconciler.service.js';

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

function makeTokenSvc() {
  return {
    recordUsageAdmin: jest.fn().mockResolvedValue({ id: 'llm-event-id' }),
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
    const tokenSvc = makeTokenSvc();
    const reconciler = new UsageRetryReconciler(repo as unknown as Repository<FlowRunVertexResult>, queue as unknown as Queue, tokenSvc as unknown as TokenSvcClientService);

    await reconciler.onApplicationBootstrap();

    // eventSeq is enqueued as the EXACT string from the row — never Number()-coerced,
    // which would lose precision and break the downstream backfill UPDATE (P0.3).
    expect(queue.add).toHaveBeenCalledWith('usage-retry', expect.objectContaining({ type: 'llm', flowRunId: 'run-1', vertexId: 'v1', eventSeq: '170000000000000123' }), expect.objectContaining({ delay: 5_000, attempts: 3 }));
  });

  it('does nothing when no orphans exist', async () => {
    const repo = makeRepo([]);
    const queue = makeQueue();
    const tokenSvc = makeTokenSvc();
    const reconciler = new UsageRetryReconciler(repo as unknown as Repository<FlowRunVertexResult>, queue as unknown as Queue, tokenSvc as unknown as TokenSvcClientService);

    await reconciler.onApplicationBootstrap();

    expect(queue.add).not.toHaveBeenCalled();
  });
});
