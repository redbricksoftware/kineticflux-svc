import { BadRequestException, HttpException, InternalServerErrorException } from '@nestjs/common';
import { DelayedError, type Job } from 'bullmq';
import type { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';
import type { FlowRunVertexResultService } from '../../flowRunVertexResults/services/flowRunVertexResult.service.js';
import type { DroppedLlmUsageService } from '../../flowRunVertexResults/services/droppedLlmUsage.service.js';
import type { ShutdownCoordinator } from '../../shared/shutdownCoordinator.js';
import type { UsageMetersService } from '../../token-svc/services/usageMeters.service.js';
import type { ConnectorCallRecord } from '../../token-svc/usage/connectorCall.js';
import type { UsageRecord } from '../../token-svc/usage/usageRecord.js';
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

/** Stands for both the client of token-svc and the meters. */
function makeTokenSvc() {
  return {
    recordUsageAdmin: jest.fn().mockResolvedValue({ id: 'llm-event-id' }),
    recordConnectorCall: jest.fn().mockResolvedValue({ id: 'connector-event-id' }),
  };
}

function makeVertexResultSvc() {
  return {
    setUsageEventId: jest.fn().mockResolvedValue(undefined),
    parkEventSeq: jest.fn().mockResolvedValue(undefined),
  };
}

function makeDroppedUsage() {
  return { insertRejection: jest.fn().mockResolvedValue(true) };
}

// onApplicationBootstrap (registration with the shared shutdown coordinator)
// is unrelated to process()/onFailed() behaviour under test here — a no-op
// stub is sufficient. See shutdownCoordinator.spec.ts for coordinator tests.
function makeShutdownCoordinator() {
  return { register: jest.fn() };
}

/** `attemptsMade` is what BullMQ gives a running job: the attempts before this one. */
function makeJob(data: UsageRetryJobData, attemptsMade = 0) {
  return { data, attemptsMade, opts: { attempts: 5 } } as unknown as Job<UsageRetryJobData>;
}

describe('UsageRetryProcessor', () => {
  it('re-POSTs LLM usage and updates usageEventId on success', async () => {
    const tokenSvc = makeTokenSvc();
    const vertexResultSvc = makeVertexResultSvc();
    const droppedUsage = makeDroppedUsage();
    const processor = new UsageRetryProcessor(
      tokenSvc as unknown as TokenSvcClientService,
      vertexResultSvc as unknown as FlowRunVertexResultService,
      droppedUsage as unknown as DroppedLlmUsageService,
      makeShutdownCoordinator() as unknown as ShutdownCoordinator,
      tokenSvc as unknown as UsageMetersService,
    );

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
        payer: { source: 'BYO' },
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

  // SVC-BUG-084: a record ≥1 of a multi-record usage event carries the compound
  // `<seq>:<recordIndex>` token. `appliedEventSeqs` is bigint[] with ONE entry per
  // run event, so the backfill must match on the bare seq. Passing the compound
  // form through made Postgres reject the `::bigint` cast (22P02) — the throw
  // escaped process(), BullMQ burned all 5 attempts, and the run raised a FALSE
  // `retry_exhausted` billing-integrity alarm even though the POST had succeeded.
  it('folds a multi-record compound eventSeq down to the bare bigint for the usageEventId backfill', async () => {
    const tokenSvc = makeTokenSvc();
    const vertexResultSvc = makeVertexResultSvc();
    const droppedUsage = makeDroppedUsage();
    const processor = new UsageRetryProcessor(
      tokenSvc as unknown as TokenSvcClientService,
      vertexResultSvc as unknown as FlowRunVertexResultService,
      droppedUsage as unknown as DroppedLlmUsageService,
      makeShutdownCoordinator() as unknown as ShutdownCoordinator,
      tokenSvc as unknown as UsageMetersService,
    );

    const job = makeJob({
      type: 'llm',
      orgId: 'org-1',
      body: { orgId: 'org-1', idempotencyKey: 'run-1:v1:170000000000000123:1' } as UsageRecord,
      flowRunId: 'run-1',
      vertexId: 'v1',
      eventSeq: '170000000000000123:1',
    });

    await expect(processor.process(job)).resolves.toBeUndefined(); // no throw
    expect(vertexResultSvc.setUsageEventId).toHaveBeenCalledWith('org-1', 'run-1', 'v1', '170000000000000123', 'llm-event-id');
    // NEGATIVE CONTROL: the compound token must never reach the ::bigint cast.
    expect(vertexResultSvc.setUsageEventId).not.toHaveBeenCalledWith('org-1', 'run-1', 'v1', '170000000000000123:1', 'llm-event-id');
  });

  it('warns and skips the backfill when the eventSeq token carries no usable bigint prefix', async () => {
    const tokenSvc = makeTokenSvc();
    const vertexResultSvc = makeVertexResultSvc();
    const droppedUsage = makeDroppedUsage();
    const processor = new UsageRetryProcessor(
      tokenSvc as unknown as TokenSvcClientService,
      vertexResultSvc as unknown as FlowRunVertexResultService,
      droppedUsage as unknown as DroppedLlmUsageService,
      makeShutdownCoordinator() as unknown as ShutdownCoordinator,
      tokenSvc as unknown as UsageMetersService,
    );
    const warnSpy = jest.spyOn((processor as unknown as { logger: { warn: (msg: string, meta?: unknown) => void } }).logger, 'warn');

    const job = makeJob({
      type: 'llm',
      orgId: 'org-1',
      body: { orgId: 'org-1', idempotencyKey: 'run-1:v1:garbage' } as UsageRecord,
      flowRunId: 'run-1',
      vertexId: 'v1',
      eventSeq: 'garbage',
    });

    await expect(processor.process(job)).resolves.toBeUndefined();
    expect(vertexResultSvc.setUsageEventId).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalled();
  });

  it('warns (no secret) and skips backfill when an LLM retry job has eventSeq undefined', async () => {
    const tokenSvc = makeTokenSvc();
    const vertexResultSvc = makeVertexResultSvc();
    const droppedUsage = makeDroppedUsage();
    const processor = new UsageRetryProcessor(
      tokenSvc as unknown as TokenSvcClientService,
      vertexResultSvc as unknown as FlowRunVertexResultService,
      droppedUsage as unknown as DroppedLlmUsageService,
      makeShutdownCoordinator() as unknown as ShutdownCoordinator,
      tokenSvc as unknown as UsageMetersService,
    );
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
        payer: { source: 'BYO' },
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
    const droppedUsage = makeDroppedUsage();
    const processor = new UsageRetryProcessor(
      tokenSvc as unknown as TokenSvcClientService,
      vertexResultSvc as unknown as FlowRunVertexResultService,
      droppedUsage as unknown as DroppedLlmUsageService,
      makeShutdownCoordinator() as unknown as ShutdownCoordinator,
      tokenSvc as unknown as UsageMetersService,
    );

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

    expect(tokenSvc.recordConnectorCall).toHaveBeenCalledWith(expect.objectContaining({ connectorSlug: 'github' }));
    expect(vertexResultSvc.setUsageEventId).not.toHaveBeenCalled();
  });

  it('on permanent token-svc 4xx, persists a reject record and COMPLETES the job (no throw → no retry)', async () => {
    const tokenSvc = makeTokenSvc();
    tokenSvc.recordUsageAdmin.mockRejectedValue(new BadRequestException('Unknown model'));
    const vertexResultSvc = makeVertexResultSvc();
    const droppedUsage = makeDroppedUsage();
    const processor = new UsageRetryProcessor(
      tokenSvc as unknown as TokenSvcClientService,
      vertexResultSvc as unknown as FlowRunVertexResultService,
      droppedUsage as unknown as DroppedLlmUsageService,
      makeShutdownCoordinator() as unknown as ShutdownCoordinator,
      tokenSvc as unknown as UsageMetersService,
    );

    const job = makeJob({
      type: 'llm',
      orgId: 'org-1',
      body: {
        orgId: 'org-1',
        name: 'flow-run:v1',
        occurredAt: '2026-05-24T00:00:00Z',
        llm: 'openai',
        model: 'gpt-uncatalogued',
        inputTokens: '100',
        outputTokens: '50',
        cacheWriteTokens: '0',
        cacheReadTokens: '0',
        idempotencyKey: 'run-1:v1:170000000000000123',
        payer: { source: 'BYO' },
      },
      flowRunId: 'run-1',
      vertexId: 'v1',
      eventSeq: '170000000000000123',
    });

    await expect(processor.process(job)).resolves.toBeUndefined(); // completes — no throw
    expect(droppedUsage.insertRejection).toHaveBeenCalledWith(expect.objectContaining({ flowRunId: 'run-1', vertexId: 'v1', idempotencyKey: 'run-1:v1:170000000000000123', reason: 'upstream_catalog_miss' }));
    expect(vertexResultSvc.setUsageEventId).not.toHaveBeenCalled();
  });

  it('on permanent token-svc 4xx, parks the seq so the cron stops re-POSTing it', async () => {
    const tokenSvc = makeTokenSvc();
    tokenSvc.recordUsageAdmin.mockRejectedValue(new BadRequestException('Unknown model'));
    const vertexResultSvc = makeVertexResultSvc();
    const droppedUsage = makeDroppedUsage();
    const processor = new UsageRetryProcessor(
      tokenSvc as unknown as TokenSvcClientService,
      vertexResultSvc as unknown as FlowRunVertexResultService,
      droppedUsage as unknown as DroppedLlmUsageService,
      makeShutdownCoordinator() as unknown as ShutdownCoordinator,
      tokenSvc as unknown as UsageMetersService,
    );

    await processor.process(
      makeJob({
        type: 'llm',
        orgId: 'org-1',
        body: {
          orgId: 'org-1',
          name: 'flow-run:v1',
          occurredAt: '2026-05-24T00:00:00Z',
          llm: 'openai',
          model: 'gpt-uncatalogued',
          inputTokens: '100',
          outputTokens: '50',
          cacheWriteTokens: '0',
          cacheReadTokens: '0',
          idempotencyKey: 'run-1:v1:170000000000000123',
          payer: { source: 'BYO' },
        },
        flowRunId: 'run-1',
        vertexId: 'v1',
        eventSeq: '170000000000000123',
      }),
    );

    expect(droppedUsage.insertRejection).toHaveBeenCalled();
    expect(vertexResultSvc.parkEventSeq).toHaveBeenCalledWith('org-1', 'run-1', 'v1', '170000000000000123');
  });

  it('on permanent token-svc 4xx with a multi-record-shaped eventSeq, persists the reject and completes but skips parkEventSeq (would throw on the ::bigint cast)', async () => {
    const tokenSvc = makeTokenSvc();
    tokenSvc.recordUsageAdmin.mockRejectedValue(new BadRequestException('Unknown model'));
    const vertexResultSvc = makeVertexResultSvc();
    const droppedUsage = makeDroppedUsage();
    const processor = new UsageRetryProcessor(
      tokenSvc as unknown as TokenSvcClientService,
      vertexResultSvc as unknown as FlowRunVertexResultService,
      droppedUsage as unknown as DroppedLlmUsageService,
      makeShutdownCoordinator() as unknown as ShutdownCoordinator,
      tokenSvc as unknown as UsageMetersService,
    );

    // eventSeq carries the multi-record compound form `${seq}:${recordIndex}`
    // (runEventsConsumer.resolveUsage, recordIndex > 0) — not a plain bigint.
    const job = makeJob({
      type: 'llm',
      orgId: 'org-1',
      body: {
        orgId: 'org-1',
        name: 'flow-run:v1',
        occurredAt: '2026-05-24T00:00:00Z',
        llm: 'openai',
        model: 'gpt-uncatalogued',
        inputTokens: '100',
        outputTokens: '50',
        cacheWriteTokens: '0',
        cacheReadTokens: '0',
        idempotencyKey: 'run-1:v1:170000000000000123:1',
        payer: { source: 'BYO' },
      },
      flowRunId: 'run-1',
      vertexId: 'v1',
      eventSeq: '170000000000000123:1',
    });

    await expect(processor.process(job)).resolves.toBeUndefined(); // completes — no throw
    expect(droppedUsage.insertRejection).toHaveBeenCalledWith(expect.objectContaining({ flowRunId: 'run-1', vertexId: 'v1', idempotencyKey: 'run-1:v1:170000000000000123:1', reason: 'upstream_catalog_miss' }));
    expect(vertexResultSvc.parkEventSeq).not.toHaveBeenCalled();
  });

  it('on transient token-svc 5xx, rethrows so BullMQ retries and does NOT persist a reject record', async () => {
    const tokenSvc = makeTokenSvc();
    tokenSvc.recordUsageAdmin.mockRejectedValue(new InternalServerErrorException());
    const vertexResultSvc = makeVertexResultSvc();
    const droppedUsage = makeDroppedUsage();
    const processor = new UsageRetryProcessor(
      tokenSvc as unknown as TokenSvcClientService,
      vertexResultSvc as unknown as FlowRunVertexResultService,
      droppedUsage as unknown as DroppedLlmUsageService,
      makeShutdownCoordinator() as unknown as ShutdownCoordinator,
      tokenSvc as unknown as UsageMetersService,
    );

    const job = makeJob({
      type: 'llm',
      orgId: 'org-1',
      body: {
        orgId: 'org-1',
        name: 'flow-run:v1',
        occurredAt: '2026-05-24T00:00:00Z',
        llm: 'anthropic',
        model: 'claude-sonnet-4-6',
        inputTokens: '100',
        outputTokens: '50',
        cacheWriteTokens: '0',
        cacheReadTokens: '0',
        idempotencyKey: 'run-1:v1:170000000000000123',
        payer: { source: 'BYO' },
      },
      flowRunId: 'run-1',
      vertexId: 'v1',
      eventSeq: '170000000000000123',
    });

    await expect(processor.process(job)).rejects.toThrow();
    expect(droppedUsage.insertRejection).not.toHaveBeenCalled();
  });

  it('when insertRejection itself fails on a permanent 4xx, propagates that error (no swallow) so BullMQ keeps the job alive', async () => {
    const tokenSvc = makeTokenSvc();
    tokenSvc.recordUsageAdmin.mockRejectedValue(new BadRequestException('Unknown model'));
    const vertexResultSvc = makeVertexResultSvc();
    const droppedUsage = makeDroppedUsage();
    droppedUsage.insertRejection.mockRejectedValue(new Error('db down'));
    const processor = new UsageRetryProcessor(
      tokenSvc as unknown as TokenSvcClientService,
      vertexResultSvc as unknown as FlowRunVertexResultService,
      droppedUsage as unknown as DroppedLlmUsageService,
      makeShutdownCoordinator() as unknown as ShutdownCoordinator,
      tokenSvc as unknown as UsageMetersService,
    );

    const job = makeJob({
      type: 'llm',
      orgId: 'org-1',
      body: {
        orgId: 'org-1',
        name: 'flow-run:v1',
        occurredAt: '2026-05-24T00:00:00Z',
        llm: 'openai',
        model: 'gpt-uncatalogued',
        inputTokens: '100',
        outputTokens: '50',
        cacheWriteTokens: '0',
        cacheReadTokens: '0',
        idempotencyKey: 'run-1:v1:170000000000000123',
        payer: { source: 'BYO' },
      },
      flowRunId: 'run-1',
      vertexId: 'v1',
      eventSeq: '170000000000000123',
    });

    // The exception from insertRejection propagates unswallowed — a future
    // try/catch refactor around the persist call would break this.
    await expect(processor.process(job)).rejects.toThrow('db down');
    // Trace-before-park ordering (ROULETTE-2B 8b fix round 1, no park-without-trace):
    // the throw happens before the parkEventSeq call is reached at all.
    expect(vertexResultSvc.parkEventSeq).not.toHaveBeenCalled();
  });

  it('throws (not a malformed empty-segment key) when a permanent-reject job body has neither idempotencyKey nor eventSeq', async () => {
    const tokenSvc = makeTokenSvc();
    tokenSvc.recordUsageAdmin.mockRejectedValue(new BadRequestException('Unknown model'));
    const vertexResultSvc = makeVertexResultSvc();
    const droppedUsage = makeDroppedUsage();
    const processor = new UsageRetryProcessor(
      tokenSvc as unknown as TokenSvcClientService,
      vertexResultSvc as unknown as FlowRunVertexResultService,
      droppedUsage as unknown as DroppedLlmUsageService,
      makeShutdownCoordinator() as unknown as ShutdownCoordinator,
      tokenSvc as unknown as UsageMetersService,
    );

    const job = makeJob({
      type: 'llm',
      orgId: 'org-1',
      body: { orgId: 'org-1', name: 'flow-run:v1', occurredAt: '2026-05-24T00:00:00Z', llm: 'openai', model: 'gpt-uncatalogued', inputTokens: '100', outputTokens: '50', cacheWriteTokens: '0', cacheReadTokens: '0' } as UsageRecord, // no idempotencyKey
      flowRunId: 'run-1',
      vertexId: 'v1',
      // eventSeq omitted too — no way to derive a dedup key.
    });

    await expect(processor.process(job)).rejects.toThrow();
    expect(droppedUsage.insertRejection).not.toHaveBeenCalled();
  });

  /**
   * F3, retry half. The connector arm had no try/catch at all, so a permanent
   * rejection propagated and BullMQ retried a body token-svc will never accept
   * until the attempts ran out — firing the retry_exhausted billing-integrity
   * alarm and then erasing the job under removeOnFail.
   *
   * This arm matters even though ingress now parks permanent rejections itself:
   * the job only exists because the FIRST attempt failed transiently, and a
   * later attempt coming back 400 is exactly the case ingress cannot see.
   */
  // Neither connector calls nor speech usage nor the records of an event whose sibling was
  // billed are found by the sweep over the vertex rows. (svc-090-01, svc-092-03)
  describe('the last attempt', () => {
    const LAST = 4;
    const outage = new InternalServerErrorException('token-svc 503');
    const connector: UsageRetryJobData = { type: 'connector', orgId: 'org-1', flowRunId: 'run-1', vertexId: 'v1', body: { orgId: 'org-1', connectorSlug: 'github', idempotencyKey: 'run-1:v1:3' } as ConnectorCallRecord };
    const speech: UsageRetryJobData = { type: 'llm', orgId: 'org-1', flowRunId: 'run-1', vertexId: 'v1', eventSeq: '17:1', body: { orgId: 'org-1', model: 'whisper', durationSec: '600', idempotencyKey: 'run-1:v1:17:1' } as UsageRecord };

    function make() {
      const tokenSvc = makeTokenSvc();
      tokenSvc.recordUsageAdmin.mockRejectedValue(outage);
      tokenSvc.recordConnectorCall.mockRejectedValue(outage);
      const droppedUsage = makeDroppedUsage();
      const vertexResultSvc = makeVertexResultSvc();
      const processor = new UsageRetryProcessor(
        tokenSvc as unknown as TokenSvcClientService,
        vertexResultSvc as unknown as FlowRunVertexResultService,
        droppedUsage as unknown as DroppedLlmUsageService,
        makeShutdownCoordinator() as unknown as ShutdownCoordinator,
        tokenSvc as unknown as UsageMetersService,
      );
      return { processor, droppedUsage, vertexResultSvc };
    }

    it.each([
      ['connector', connector],
      ['llm', speech],
    ])('keeps what was to be sent, as a record that can be replayed, and still fails the job (%s)', async (_type, data) => {
      const { processor, droppedUsage, vertexResultSvc } = make();
      await expect(processor.process(makeJob(data, LAST - 1))).rejects.toBe(outage);
      expect(droppedUsage.insertRejection).not.toHaveBeenCalled();

      await expect(processor.process(makeJob(data, LAST))).rejects.toBe(outage);
      expect(droppedUsage.insertRejection).toHaveBeenCalledWith({ organizationId: 'org-1', flowRunId: 'run-1', vertexId: 'v1', idempotencyKey: data.body.idempotencyKey, reason: 'retry_exhausted', submissionBody: data.body });
      // token-svc did not refuse it, so the sweep may still bill it.
      expect(vertexResultSvc.parkEventSeq).not.toHaveBeenCalled();
    });

    it('fails with the reason of token-svc when the record cannot be written either', async () => {
      const { processor, droppedUsage } = make();
      droppedUsage.insertRejection.mockRejectedValue(new Error('db down'));
      await expect(processor.process(makeJob(connector, LAST))).rejects.toBe(outage);
    });
  });

  // The first submission is a job as well since svc-092-02, so these count here.
  it.each([
    [undefined, 'success', undefined],
    [new InternalServerErrorException('token-svc 503'), 'failed', 'token_svc_5xx'],
    [new BadRequestException('Unknown model'), 'dropped', 'upstream_rejected'],
  ])('counts each submission by what came of it (%s)', async (answer, status, reason) => {
    const tokenSvc = makeTokenSvc();
    if (answer) {
      tokenSvc.recordUsageAdmin.mockRejectedValue(answer);
      tokenSvc.recordConnectorCall.mockRejectedValue(answer);
    }
    const processor = new UsageRetryProcessor(
      tokenSvc as unknown as TokenSvcClientService,
      makeVertexResultSvc() as unknown as FlowRunVertexResultService,
      makeDroppedUsage() as unknown as DroppedLlmUsageService,
      makeShutdownCoordinator() as unknown as ShutdownCoordinator,
      tokenSvc as unknown as UsageMetersService,
    );
    const events = { add: jest.fn() };
    const failures = { add: jest.fn() };
    Object.assign(processor, { meteringEventsCounter: events, meteringFailuresCounter: failures });

    for (const type of ['llm', 'connector'] as const) {
      const run = processor.process(makeJob({ type, orgId: 'org-1', flowRunId: 'run-1', vertexId: 'v1', eventSeq: '17', body: { idempotencyKey: 'run-1:v1:17' } } as UsageRetryJobData));
      await (status === 'failed' ? expect(run).rejects.toBe(answer) : run);
      expect(events.add.mock.calls).toEqual([[1, { status, type, org_id: 'org-1' }]]);
      expect(failures.add.mock.calls).toEqual(reason ? [[1, { reason, type, org_id: 'org-1' }]] : []);
      events.add.mockClear();
      failures.add.mockClear();
    }
  });

  it('submits several at a time, so a token-svc that hangs does not let the queue grow at once', () => {
    expect(Reflect.getMetadata('bullmq:worker_metadata', UsageRetryProcessor)).toMatchObject({ concurrency: 10 });
  });

  describe('connector arm — permanent rejection', () => {
    const CONNECTOR_BODY = {
      orgId: 'org-1',
      connectorSlug: 'github',
      method: 'GET',
      endpoint: '/repos',
      statusCode: 200,
      occurredAt: '2026-08-06T00:00:00Z',
      flowRunId: 'run-1',
      vertexId: 'v1',
      idempotencyKey: 'run-1:v1:3',
    };

    function makeProcessor(connectorErr?: Error) {
      const tokenSvc = makeTokenSvc();
      if (connectorErr) tokenSvc.recordConnectorCall.mockRejectedValue(connectorErr);
      const vertexResultSvc = makeVertexResultSvc();
      const droppedUsage = makeDroppedUsage();
      const processor = new UsageRetryProcessor(
        tokenSvc as unknown as TokenSvcClientService,
        vertexResultSvc as unknown as FlowRunVertexResultService,
        droppedUsage as unknown as DroppedLlmUsageService,
        makeShutdownCoordinator() as unknown as ShutdownCoordinator,
        tokenSvc as unknown as UsageMetersService,
      );
      return { processor, tokenSvc, vertexResultSvc, droppedUsage };
    }

    const job = () => makeJob({ type: 'connector', orgId: 'org-1', body: { ...CONNECTOR_BODY }, flowRunId: 'run-1', vertexId: 'v1' });

    it('parks a reject record and COMPLETES the job on a 400 instead of burning attempts', async () => {
      const { processor, droppedUsage } = makeProcessor(new BadRequestException('unknown connectorSlug'));

      await expect(processor.process(job())).resolves.toBeUndefined();

      expect(droppedUsage.insertRejection).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'org-1', flowRunId: 'run-1', vertexId: 'v1', idempotencyKey: 'run-1:v1:3', reason: 'connector_upstream_reject' }));
    });

    it('does the same for a hard cap, which a later attempt would meet again', async () => {
      const { processor, droppedUsage } = makeProcessor(new HttpException({ code: 'METER_HARD_CAP_EXCEEDED' }, 429));
      await expect(processor.process(job())).resolves.toBeUndefined();
      expect(droppedUsage.insertRejection).toHaveBeenCalledTimes(1);
    });

    it('stores the job body as the replay source of truth', async () => {
      const { processor, droppedUsage } = makeProcessor(new BadRequestException('nope'));
      await processor.process(job());
      expect((droppedUsage.insertRejection.mock.calls[0] as [{ submissionBody: unknown }])[0].submissionBody).toEqual(CONNECTOR_BODY);
    });

    it('never parks an eventSeq — connector calls do not land in appliedEventSeqs', async () => {
      const { processor, vertexResultSvc } = makeProcessor(new BadRequestException('nope'));
      await processor.process(job());
      expect(vertexResultSvc.parkEventSeq).not.toHaveBeenCalled();
    });

    it('still rethrows a TRANSIENT failure so BullMQ retries it', async () => {
      const { processor, droppedUsage } = makeProcessor(new InternalServerErrorException('token-svc 500'));

      await expect(processor.process(job())).rejects.toThrow();

      expect(droppedUsage.insertRejection).not.toHaveBeenCalled();
    });

    it('propagates a failed insertRejection so the job stays alive for another try', async () => {
      const { processor, droppedUsage } = makeProcessor(new BadRequestException('nope'));
      droppedUsage.insertRejection.mockRejectedValue(new Error('db down'));

      await expect(processor.process(job())).rejects.toThrow('db down');
    });

    it('throws rather than persist a trace under a made-up key when the body has no idempotencyKey', async () => {
      const { processor, droppedUsage } = makeProcessor(new BadRequestException('nope'));
      const { idempotencyKey: _key, ...body } = CONNECTOR_BODY;

      await expect(processor.process(makeJob({ type: 'connector', orgId: 'org-1', body: body as ConnectorCallRecord, flowRunId: 'run-1', vertexId: 'v1' }))).rejects.toThrow(/idempotencyKey/);

      expect(droppedUsage.insertRejection).not.toHaveBeenCalled();
    });

    it('leaves the success path untouched', async () => {
      const { processor, tokenSvc, droppedUsage } = makeProcessor();

      await expect(processor.process(job())).resolves.toBeUndefined();

      expect(tokenSvc.recordConnectorCall).toHaveBeenCalledWith(CONNECTOR_BODY);
      expect(droppedUsage.insertRejection).not.toHaveBeenCalled();
    });
  });
});

// token-svc takes ten a second from svc: a step with 300 calls lost those that met the limit six times.
describe('UsageRetryProcessor and the rate limit of token-svc (svc-950-04)', () => {
  const DAY = 24 * 60 * 60_000;
  const limited = (retryAfterSeconds?: number) => new HttpException({ message: 'Too Many Requests', retryAfterSeconds }, 429);
  const run = async (type: 'llm' | 'connector', error: Error, age = 0, attemptsMade = 5) => {
    const tokenSvc = { recordUsageAdmin: jest.fn().mockRejectedValue(error), recordConnectorCall: jest.fn().mockRejectedValue(error) };
    const droppedUsage = makeDroppedUsage();
    const moveToDelayed = jest.fn().mockResolvedValue(undefined);
    const processor = new UsageRetryProcessor(tokenSvc as never, makeVertexResultSvc() as never, droppedUsage as never, makeShutdownCoordinator() as never, tokenSvc as never);
    const data = { type, orgId: 'o', flowRunId: 'r', vertexId: 'v', body: { idempotencyKey: 'k' } } as UsageRetryJobData;
    const job = { data, attemptsMade, timestamp: Date.now() - age, opts: { attempts: 6 }, moveToDelayed } as unknown as Job<UsageRetryJobData>;
    const outcome: unknown = await processor.process(job, 'token').catch((e: unknown) => e);
    return { outcome, moveToDelayed, insertRejection: droppedUsage.insertRejection };
  };

  it.each(['llm', 'connector'] as const)('%s: waits as long as it is told, on the last attempt too, and that is no attempt', async (type) => {
    const before = Date.now();
    const { outcome, moveToDelayed, insertRejection } = await run(type, limited(7));
    expect(outcome).toBeInstanceOf(DelayedError); // BullMQ counts no attempt for it
    const [[until, token]] = moveToDelayed.mock.calls as [[number, string]];
    expect(token).toBe('token');
    expect(until - before).toBeGreaterThanOrEqual(7_000);
    expect(until - before).toBeLessThan(7_000 + 31_000);
    expect(insertRejection).not.toHaveBeenCalled();
  });

  it('those of one step do not all come back at the same moment', async () => {
    const until = await Promise.all(Array.from({ length: 20 }, async () => ((await run('connector', limited())).moveToDelayed.mock.calls as Array<[number]>)[0][0]));
    expect(Math.max(...until) - Math.min(...until)).toBeGreaterThan(2_000);
  });

  it('ends: after a day it counts as a failure like any other', async () => {
    const { outcome, moveToDelayed, insertRejection } = await run('connector', limited(1), DAY + 1);
    expect(outcome).toBeInstanceOf(HttpException);
    expect(moveToDelayed).not.toHaveBeenCalled();
    expect(insertRejection).toHaveBeenCalledWith(expect.objectContaining({ reason: 'retry_exhausted' }));
  });
});
