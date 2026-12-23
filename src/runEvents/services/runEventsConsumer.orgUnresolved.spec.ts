/**
 * F2/F4: metering that gets skipped must say so.
 *
 * `processEntry` resolves the run's organizationId from the snapshot cache
 * before each of its three billing branches. Every one of them was written as a
 * bare `if (orgId) { ... }` with no else, so a run whose org could not be
 * resolved — a deleted run, a snapshot-cache miss, a replica that has not caught
 * up — silently skipped LLM metering, connector metering AND dropped-usage
 * persistence, then ACKed the entry with outcome 'ok'. Nothing in the logs or
 * the metrics distinguished that from a genuinely non-billable event.
 *
 * The ACK is deliberately unchanged: a deleted run is a legitimate terminal
 * state and re-delivering the entry cannot make its org resolvable. What was
 * missing is the signal, not a retry.
 *
 * F4 is the same class one level down: the dropped-usage persist swallows its
 * own failure, and the entry is ACKed a few lines later, so a failed insert is
 * gone for good — it does NOT "re-arrive on redelivery" as the comment claimed.
 */
import type { Redis } from 'ioredis';
import type { Queue } from 'bullmq';
import type { RunEvent } from '@kineticflux/shared-dto';
import { RunEventsConsumerService } from './runEventsConsumer.service.js';
import type { DroppedLlmUsageService } from '../../flowRunVertexResults/services/droppedLlmUsage.service.js';
import type { FlowRunVertexResultService } from '../../flowRunVertexResults/services/flowRunVertexResult.service.js';
import type { PricingCacheService } from '../../cost/pricing-cache.service.js';
import type { StepTraceFlushService } from './stepTraceFlush.service.js';
import type { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';

const STREAM_ID = '1716249600000-0';

/**
 * Counter mocks are swapped onto the constructed instance rather than installed
 * by mocking `@opentelemetry/api`.
 *
 * Two reasons. `jest.mock` is a silent no-op in this package (svc runs native
 * ESM, where only `jest.unstable_mockModule` intercepts a module) — a factory
 * written here would be ignored and the assertions below would pass or fail for
 * reasons unrelated to the code. And with the real API unmocked, `createCounter`
 * hands back the same no-op singleton for every name, so the events counter and
 * the failures counter would be indistinguishable objects.
 */
const failuresAdd = jest.fn();
const eventsAdd = jest.fn();

function makeHarness(orgId: string | null) {
  const redis = {
    xgroup: jest.fn().mockResolvedValue('OK'),
    xreadgroup: jest.fn().mockResolvedValue(null),
    xack: jest.fn().mockResolvedValue(1),
    xadd: jest.fn().mockResolvedValue('0-0'),
    xrange: jest.fn().mockResolvedValue([]),
    xclaim: jest.fn().mockResolvedValue([]),
    xpending: jest.fn().mockResolvedValue([]),
  };
  const snapshotCache = { getFlowId: jest.fn().mockResolvedValue('flow-1'), getOrganizationId: jest.fn().mockResolvedValue(orgId), getComponentId: jest.fn().mockResolvedValue(null) };
  const results = { upsertFromEvent: jest.fn().mockResolvedValue(true), getSnapshotCache: jest.fn().mockReturnValue(snapshotCache) };
  const tokenSvc = {
    recordUsageAdmin: jest.fn().mockResolvedValue({ id: 'evt-1', replayed: false, costCents: '0', costUsd: '$0' }),
    recordConnectorUsageAdmin: jest.fn().mockResolvedValue({ id: 'c-1' }),
  };
  const droppedUsage = { insertMany: jest.fn().mockResolvedValue(1), insertRejection: jest.fn().mockResolvedValue(true) };
  const consumer = new RunEventsConsumerService(
    redis as unknown as Redis,
    results as unknown as FlowRunVertexResultService,
    { lookup: jest.fn().mockReturnValue({ inputPerMtok: 3, outputPerMtok: 15 }) } as unknown as PricingCacheService,
    tokenSvc as unknown as TokenSvcClientService,
    { noteContent: jest.fn().mockResolvedValue(undefined), flushIfPresent: jest.fn().mockResolvedValue(undefined), resolveFlowId: jest.fn().mockResolvedValue(null) } as unknown as StepTraceFlushService,
    droppedUsage as unknown as DroppedLlmUsageService,
    { add: jest.fn().mockResolvedValue(undefined) } as unknown as Queue,
  );
  Object.assign(consumer as unknown as Record<string, unknown>, {
    meteringFailuresCounter: { add: failuresAdd },
    meteringEventsCounter: { add: eventsAdd },
  });
  return { consumer, redis, results, tokenSvc, droppedUsage };
}

/** A terminal vertex event carrying one of each metering payload. */
function makeEvent(overrides: Partial<Record<string, unknown>> = {}): RunEvent {
  return {
    type: 'vertex-built',
    category: 'terminal',
    runId: 'fr-1',
    vertexId: 'v1',
    ts: '2026-08-06T00:00:00Z',
    ...overrides,
  };
}

const USAGE = [{ inputTokens: 10, outputTokens: 20, provider: 'anthropic', model: 'claude-sonnet-4-6' }];
const CONNECTOR_CALLS = [{ connectorSlug: 'github', method: 'GET', endpoint: '/repos', statusCode: 200, occurredAt: '2026-08-06T00:00:00Z', vertexId: 'v1', callSeq: 0 }];
const DROPPED = [{ vertexId: 'v1', componentType: 'llm', dropSeq: 0, reason: 'no_model', inputTokens: 5, outputTokens: 5, occurredAt: '2026-08-06T00:00:00Z' }];

/** Reason labels the counter was called with, in order. */
function failureReasons(): string[] {
  return (failuresAdd.mock.calls as [number, { reason: string }][]).map((c) => c[1].reason);
}

beforeEach(() => {
  failuresAdd.mockClear();
  eventsAdd.mockClear();
});

describe('processEntry — unresolvable orgId is observable, not silent (F2)', () => {
  it('counts the skipped LLM metering with reason=org_unresolved', async () => {
    const { consumer, tokenSvc } = makeHarness(null);
    await consumer.processEntry(STREAM_ID, ['event', JSON.stringify(makeEvent({ usage: USAGE }))]);

    expect(tokenSvc.recordUsageAdmin).not.toHaveBeenCalled();
    expect(failureReasons()).toContain('org_unresolved');
    expect(failuresAdd).toHaveBeenCalledWith(1, expect.objectContaining({ reason: 'org_unresolved', type: 'llm' }));
  });

  it('counts the skipped connector metering with reason=org_unresolved', async () => {
    const { consumer, tokenSvc } = makeHarness(null);
    await consumer.processEntry(STREAM_ID, ['event', JSON.stringify(makeEvent({ connectorApiCalls: CONNECTOR_CALLS }))]);

    expect(tokenSvc.recordConnectorUsageAdmin).not.toHaveBeenCalled();
    expect(failuresAdd).toHaveBeenCalledWith(1, expect.objectContaining({ reason: 'org_unresolved', type: 'connector' }));
  });

  it('counts the skipped dropped-usage persistence with reason=org_unresolved', async () => {
    const { consumer, droppedUsage } = makeHarness(null);
    await consumer.processEntry(STREAM_ID, ['event', JSON.stringify(makeEvent({ droppedUsage: DROPPED }))]);

    expect(droppedUsage.insertMany).not.toHaveBeenCalled();
    expect(failuresAdd).toHaveBeenCalledWith(1, expect.objectContaining({ reason: 'org_unresolved', type: 'dropped_usage' }));
  });

  it('still ACKs the entry — an unresolvable org is terminal, not retryable', async () => {
    const { consumer, redis } = makeHarness(null);
    await consumer.processEntry(STREAM_ID, ['event', JSON.stringify(makeEvent({ usage: USAGE, connectorApiCalls: CONNECTOR_CALLS, droppedUsage: DROPPED }))]);

    expect(redis.xack).toHaveBeenCalled();
  });

  it('fires once per skipped branch when one event carries all three payloads', async () => {
    const { consumer } = makeHarness(null);
    await consumer.processEntry(STREAM_ID, ['event', JSON.stringify(makeEvent({ usage: USAGE, connectorApiCalls: CONNECTOR_CALLS, droppedUsage: DROPPED }))]);

    expect(failureReasons().filter((r) => r === 'org_unresolved')).toHaveLength(3);
  });

  it('stays quiet when the org resolves — no false org_unresolved signal', async () => {
    const { consumer, tokenSvc } = makeHarness('org-1');
    await consumer.processEntry(STREAM_ID, ['event', JSON.stringify(makeEvent({ usage: USAGE, connectorApiCalls: CONNECTOR_CALLS, droppedUsage: DROPPED }))]);

    expect(tokenSvc.recordUsageAdmin).toHaveBeenCalled();
    expect(failureReasons()).not.toContain('org_unresolved');
  });

  it('stays quiet when the event carries no metering payload at all', async () => {
    // A plain vertex-started event resolves no org and bills nothing; it must
    // not be reported as a skipped metering branch.
    const { consumer } = makeHarness(null);
    await consumer.processEntry(STREAM_ID, ['event', JSON.stringify({ type: 'vertex-started', runId: 'fr-1', vertexId: 'v1', ts: '' })]);

    expect(failureReasons()).not.toContain('org_unresolved');
  });
});

describe('processEntry — a lost dropped-usage persist is counted (F4)', () => {
  it('counts reason=dropped_usage_persist_failed when insertMany throws', async () => {
    const { consumer, droppedUsage } = makeHarness('org-1');
    droppedUsage.insertMany.mockRejectedValueOnce(new Error('db down'));

    await consumer.processEntry(STREAM_ID, ['event', JSON.stringify(makeEvent({ droppedUsage: DROPPED }))]);

    expect(failuresAdd).toHaveBeenCalledWith(1, expect.objectContaining({ reason: 'dropped_usage_persist_failed', type: 'dropped_usage' }));
  });

  it('still ACKs after a failed dropped-usage persist (records are lost, by design)', async () => {
    const { consumer, redis, droppedUsage } = makeHarness('org-1');
    droppedUsage.insertMany.mockRejectedValueOnce(new Error('db down'));

    await consumer.processEntry(STREAM_ID, ['event', JSON.stringify(makeEvent({ droppedUsage: DROPPED }))]);

    expect(redis.xack).toHaveBeenCalledWith(expect.any(String), expect.any(String), STREAM_ID);
  });
});
