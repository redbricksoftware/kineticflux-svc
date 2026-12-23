/**
 * F3: a permanently-rejected connector call is parked, not retried into the void.
 *
 * `resolveConnectorUsage`'s catch enqueued EVERY failure onto the usage-retry
 * queue, including a 400/422 that could never succeed. The LLM lane sixty lines
 * above has branched on `isPermanentTokenSvcError` since ROULETTE-2B and parks a
 * durable, replayable reject record; the connector lane did not. The result for
 * a permanent connector rejection was: five BullMQ attempts burned on a body
 * token-svc will never accept, then `kf_metering_failures_total{reason:
 * 'retry_exhausted'}` — a billing-integrity alarm that is supposed to mean "we
 * may have lost billable usage", fired for a case no operator could act on —
 * then `removeOnFail` erased the job and with it every trace of the call.
 *
 * The reject record reuses `DroppedLlmUsageRecord` with `source =
 * TOKEN_SVC_REJECT` (no schema change); the connector lane is identified by its
 * reason and by the `connectorSlug` on the stored body.
 */
import type { Redis } from 'ioredis';
import type { Queue } from 'bullmq';
import { BadRequestException, InternalServerErrorException, UnprocessableEntityException } from '@nestjs/common';
import { RunEventsConsumerService } from './runEventsConsumer.service.js';
import { DROPPED_USAGE_REASON } from '../../flowRunVertexResults/services/droppedLlmUsage.service.js';
import type { DroppedLlmUsageService } from '../../flowRunVertexResults/services/droppedLlmUsage.service.js';
import type { FlowRunVertexResultService } from '../../flowRunVertexResults/services/flowRunVertexResult.service.js';
import type { PricingCacheService } from '../../cost/pricing-cache.service.js';
import type { StepTraceFlushService } from './stepTraceFlush.service.js';
import type { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';

const CALL = { connectorSlug: 'github', method: 'GET', endpoint: '/repos', statusCode: 200, occurredAt: '2026-08-06T00:00:00Z', vertexId: 'v1', callSeq: 3 };

function makeConsumer(connectorErr?: Error) {
  const redis = {
    xgroup: jest.fn().mockResolvedValue('OK'),
    xreadgroup: jest.fn().mockResolvedValue(null),
    xack: jest.fn().mockResolvedValue(1),
    xadd: jest.fn().mockResolvedValue('0-0'),
    xclaim: jest.fn().mockResolvedValue([]),
    xpending: jest.fn().mockResolvedValue([]),
  };
  const recordConnectorUsageAdmin = connectorErr ? jest.fn().mockRejectedValue(connectorErr) : jest.fn().mockResolvedValue({ id: 'c-1' });
  const tokenSvc = { recordUsageAdmin: jest.fn(), recordConnectorUsageAdmin };
  const droppedUsage = { insertMany: jest.fn().mockResolvedValue(0), insertRejection: jest.fn().mockResolvedValue(true) };
  const usageRetryQueue = { add: jest.fn().mockResolvedValue(undefined) };
  const consumer = new RunEventsConsumerService(
    redis as unknown as Redis,
    {
      upsertFromEvent: jest.fn().mockResolvedValue(true),
      getSnapshotCache: jest.fn().mockReturnValue({ getFlowId: jest.fn().mockResolvedValue('flow-1'), getOrganizationId: jest.fn().mockResolvedValue('org-1') }),
    } as unknown as FlowRunVertexResultService,
    { lookup: jest.fn().mockReturnValue(null) } as unknown as PricingCacheService,
    tokenSvc as unknown as TokenSvcClientService,
    { noteContent: jest.fn().mockResolvedValue(undefined), flushIfPresent: jest.fn(), resolveFlowId: jest.fn() } as unknown as StepTraceFlushService,
    droppedUsage as unknown as DroppedLlmUsageService,
    usageRetryQueue as unknown as Queue,
  );
  return { consumer, tokenSvc, droppedUsage, usageRetryQueue };
}

describe('resolveConnectorUsage — permanent rejections are parked (F3)', () => {
  it('parks a 400 as a replayable reject record instead of enqueuing a retry', async () => {
    const { consumer, droppedUsage, usageRetryQueue } = makeConsumer(new BadRequestException('unknown connectorSlug'));

    await consumer.resolveConnectorUsage([CALL], 'org-1', 'run-1');

    expect(usageRetryQueue.add).not.toHaveBeenCalled();
    expect(droppedUsage.insertRejection).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-1',
        flowRunId: 'run-1',
        vertexId: 'v1',
        idempotencyKey: 'run-1:v1:3',
        reason: DROPPED_USAGE_REASON.CONNECTOR_UPSTREAM_REJECT,
      }),
    );
  });

  it('parks a 422 the same way', async () => {
    const { consumer, droppedUsage, usageRetryQueue } = makeConsumer(new UnprocessableEntityException('bad body'));

    await consumer.resolveConnectorUsage([CALL], 'org-1', 'run-1');

    expect(usageRetryQueue.add).not.toHaveBeenCalled();
    expect(droppedUsage.insertRejection).toHaveBeenCalled();
  });

  it('stores the EXACT submitted body so a replay re-bills under the same idempotency key', async () => {
    const { consumer, tokenSvc, droppedUsage } = makeConsumer(new BadRequestException('nope'));

    await consumer.resolveConnectorUsage([CALL], 'org-1', 'run-1');

    const submitted = (tokenSvc.recordConnectorUsageAdmin.mock.calls[0] as [Record<string, unknown>])[0];
    const parked = (droppedUsage.insertRejection.mock.calls[0] as [{ submissionBody: Record<string, unknown> }])[0].submissionBody;
    expect(parked).toEqual(submitted);
  });

  it('still enqueues a retry for a TRANSIENT failure — the retry lane is not removed', async () => {
    const { consumer, droppedUsage, usageRetryQueue } = makeConsumer(new InternalServerErrorException('token-svc 500'));

    await consumer.resolveConnectorUsage([CALL], 'org-1', 'run-1');

    expect(droppedUsage.insertRejection).not.toHaveBeenCalled();
    expect(usageRetryQueue.add).toHaveBeenCalledWith('usage-retry', expect.objectContaining({ type: 'connector', flowRunId: 'run-1' }), expect.any(Object));
  });

  it('enqueues a retry carrying the same body that was submitted', async () => {
    const { consumer, tokenSvc, usageRetryQueue } = makeConsumer(new InternalServerErrorException('token-svc 500'));

    await consumer.resolveConnectorUsage([CALL], 'org-1', 'run-1');

    const submitted = (tokenSvc.recordConnectorUsageAdmin.mock.calls[0] as [Record<string, unknown>])[0];
    expect((usageRetryQueue.add.mock.calls[0] as [string, { body: Record<string, unknown> }])[1].body).toEqual(submitted);
  });

  it('does not park anything on success', async () => {
    const { consumer, droppedUsage, usageRetryQueue } = makeConsumer();

    await consumer.resolveConnectorUsage([CALL], 'org-1', 'run-1');

    expect(droppedUsage.insertRejection).not.toHaveBeenCalled();
    expect(usageRetryQueue.add).not.toHaveBeenCalled();
  });

  it('keeps processing later calls when the reject-record persist itself fails', async () => {
    // The run event still has to ACK; a trace we could not write must not take
    // the remaining calls of the same vertex down with it.
    const { consumer, droppedUsage, tokenSvc } = makeConsumer(new BadRequestException('nope'));
    droppedUsage.insertRejection.mockRejectedValue(new Error('db down'));

    await expect(consumer.resolveConnectorUsage([CALL, { ...CALL, callSeq: 4 }], 'org-1', 'run-1')).resolves.toBeUndefined();

    expect(tokenSvc.recordConnectorUsageAdmin).toHaveBeenCalledTimes(2);
  });

  it('parks each rejected call under its own callSeq key', async () => {
    const { consumer, droppedUsage } = makeConsumer(new BadRequestException('nope'));

    await consumer.resolveConnectorUsage([CALL, { ...CALL, callSeq: 4 }], 'org-1', 'run-1');

    const keys = (droppedUsage.insertRejection.mock.calls as [{ idempotencyKey: string }][]).map((c) => c[0].idempotencyKey);
    expect(keys).toEqual(['run-1:v1:3', 'run-1:v1:4']);
  });
});
