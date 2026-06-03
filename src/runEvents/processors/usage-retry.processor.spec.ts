import type { Job } from 'bullmq';
import type { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';
import type { FlowRunVertexResultService } from '../../flowRunVertexResults/services/flowRunVertexResult.service.js';
import { UsageRetryProcessor, type UsageRetryJobData } from './usage-retry.processor.js';

jest.mock('@opentelemetry/api', () => ({
  metrics: {
    getMeter: jest.fn().mockReturnValue({
      createCounter: jest.fn().mockReturnValue({ add: jest.fn() }),
      createObservableGauge: jest.fn().mockReturnValue({ addCallback: jest.fn() }),
      createUpDownCounter: jest.fn().mockReturnValue({ add: jest.fn() }),
      createHistogram: jest.fn().mockReturnValue({ record: jest.fn() }),
    }),
  },
}));

function makeTokenSvc() {
  return {
    recordUsageAdmin: jest.fn().mockResolvedValue({ id: 'llm-event-id' }),
    recordConnectorUsageAdmin: jest.fn().mockResolvedValue({ id: 'connector-event-id' }),
  };
}

function makeVertexResultSvc() {
  return {
    setUsageEventId: jest.fn().mockResolvedValue(undefined),
  };
}

function makeJob(data: UsageRetryJobData) {
  return { data } as unknown as Job<UsageRetryJobData>;
}

describe('UsageRetryProcessor', () => {
  it('re-POSTs LLM usage and updates usageEventId on success', async () => {
    const tokenSvc = makeTokenSvc();
    const vertexResultSvc = makeVertexResultSvc();
    const processor = new UsageRetryProcessor(tokenSvc as unknown as TokenSvcClientService, vertexResultSvc as unknown as FlowRunVertexResultService);

    const job = makeJob({
      type: 'llm',
      orgId: 'org-1',
      body: {
        orgId: 'org-1',
        name: 'flow-run:v1',
        occurredAt: '2026-05-24T00:00:00Z',
        llm: 'anthropic',
        model: 'claude-3-5-sonnet',
        inputTokens: '100',
        outputTokens: '50',
        cacheWriteTokens: '0',
        cacheReadTokens: '0',
        idempotencyKey: 'run-1:v1:123',
      },
      flowRunId: 'run-1',
      vertexId: 'v1',
      // eventSeq is a bigint carried as a string. This value exceeds 2^53, so a
      // Number() coercion anywhere on the path would corrupt it and the backfill
      // UPDATE would match zero rows (P0.3 billing-integrity).
      eventSeq: '170000000000000123',
    });

    await processor.process(job);

    expect(tokenSvc.recordUsageAdmin).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'org-1' }));
    // orgId is threaded through so the backfill UPDATE is org-scoped (G-finding).
    // The exact string is forwarded verbatim — never through Number(...).
    expect(vertexResultSvc.setUsageEventId).toHaveBeenCalledWith('org-1', 'run-1', 'v1', '170000000000000123', 'llm-event-id');
  });

  it('warns (no secret) and skips backfill when an LLM retry job has eventSeq undefined', async () => {
    const tokenSvc = makeTokenSvc();
    const vertexResultSvc = makeVertexResultSvc();
    const processor = new UsageRetryProcessor(tokenSvc as unknown as TokenSvcClientService, vertexResultSvc as unknown as FlowRunVertexResultService);
    const warnSpy = jest.spyOn((processor as unknown as { logger: { warn: (msg: string, meta?: unknown) => void } }).logger, 'warn');

    const job = makeJob({
      type: 'llm',
      orgId: 'org-1',
      body: {
        orgId: 'org-1',
        name: 'flow-run:v1',
        occurredAt: '2026-05-24T00:00:00Z',
        llm: 'anthropic',
        model: 'claude-3-5-sonnet',
        inputTokens: '100',
        outputTokens: '50',
        cacheWriteTokens: '0',
        cacheReadTokens: '0',
        idempotencyKey: 'run-1:v1:123',
      },
      flowRunId: 'run-1',
      vertexId: 'v1',
      // eventSeq omitted — the silent skip should now be observable via a warn.
    });

    await processor.process(job);

    expect(tokenSvc.recordUsageAdmin).toHaveBeenCalled();
    expect(vertexResultSvc.setUsageEventId).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalled();
    // Structured fields only — no secret/body in the message string.
    const warnArgs = warnSpy.mock.calls[0];
    expect(String(warnArgs[0])).not.toContain('claude-3-5-sonnet');
  });

  it('re-POSTs connector usage without updating usageEventId', async () => {
    const tokenSvc = makeTokenSvc();
    const vertexResultSvc = makeVertexResultSvc();
    const processor = new UsageRetryProcessor(tokenSvc as unknown as TokenSvcClientService, vertexResultSvc as unknown as FlowRunVertexResultService);

    const job = makeJob({
      type: 'connector',
      orgId: 'org-1',
      body: {
        orgId: 'org-1',
        connectorSlug: 'github',
        method: 'GET',
        endpoint: '/repos',
        statusCode: 200,
        occurredAt: '2026-05-24T00:00:00Z',
        flowRunId: 'run-1',
        vertexId: 'v1',
        idempotencyKey: 'run-1:v1:0',
      },
      flowRunId: 'run-1',
      vertexId: 'v1',
    });

    await processor.process(job);

    expect(tokenSvc.recordConnectorUsageAdmin).toHaveBeenCalledWith(expect.objectContaining({ connectorSlug: 'github' }));
    expect(vertexResultSvc.setUsageEventId).not.toHaveBeenCalled();
  });
});
