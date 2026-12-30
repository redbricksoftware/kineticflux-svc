/**
 * What svc sends to the token service for LLM usage, from the code that makes it, through
 * svc's own client, to the real service with the settings of a deployment. Each body must be
 * taken, and charge exactly who pays for the call.
 */
import { randomUUID } from 'node:crypto';
import type { Job } from 'bullmq';
import { AssistProviderENUM } from '@kineticflux/shared-dto';
import type { LlmUsageWireDTO } from '@kineticflux/shared-dto/runs/runEvent.dto';
import { AssistUsageRecorder, type AssistUsageInput } from '../../src/assist/usage/assistUsageRecorder.service.js';
import { DiagnosisJobService } from '../../src/flow-diagnosis/services/diagnosisJob.service.js';
import { UsageEventRetrySchedule } from '../../src/flowRunVertexResults/services/usage-event-retry.schedule.js';
import { UsageRetryProcessor, type UsageRetryJobData } from '../../src/runEvents/processors/usage-retry.processor.js';
import { RunEventsConsumerService } from '../../src/runEvents/services/runEventsConsumer.service.js';
import { outboxOver } from '../helpers/usageOutboxKit.js';
import { clientOf, closeDatabases, deployed, newOrganization, usageOf } from './kit.js';

const client = clientOf(deployed);
const LLM = { provider: 'anthropic', model: 'claude-sonnet-5-6' };
const TOKENS = { inputTokens: 1_000_000, outputTokens: 1_000 };
const FLOW = randomUUID();
const VERTEX = randomUUID();

const refused: unknown[] = [];
const dropped = {
  insertRejection: (record: unknown) => Promise.resolve(void refused.push(record)),
  resolveBilled: () => Promise.resolve(),
};

/** The usage of a step, as the consumer of the run events turns it into a job, and the job as the queue runs it. */
async function sendStep(orgId: string, wire: Partial<LlmUsageWireDTO>, runId: string = randomUUID()): Promise<string> {
  const self = { pricingCache: { lookup: () => null }, logger: { warn: () => undefined } };
  const resolve = (RunEventsConsumerService.prototype as unknown as { resolveUsage: (...args: unknown[]) => { job: UsageRetryJobData } }).resolveUsage;
  const { job } = resolve.call(self, { ...LLM, ...TOKENS, ...wire }, runId, VERTEX, '17', 0, orgId, FLOW, new Date().toISOString());
  const results = { setUsageEventId: () => Promise.resolve(), parkEventSeq: () => Promise.resolve() };
  const processor = new UsageRetryProcessor(client, results as never, dropped as never, {} as never, {} as never);
  // Through JSON, as Redis keeps it.
  await processor.process({ data: JSON.parse(JSON.stringify(job)) as UsageRetryJobData, attemptsMade: 0, opts: { attempts: 6 }, timestamp: Date.now() } as Job<UsageRetryJobData>);
  return runId;
}

/** The same usage from the row of the step, which the sweep sends when the job failed. */
async function sweepStep(orgId: string, row: { providerSource: string | null; tierKey?: string; tierVersion?: string }, runId: string = randomUUID()): Promise<void> {
  const stored = {
    flowRunVertexResultId: randomUUID(),
    organizationId: orgId,
    flowRunId: runId,
    flowId: FLOW,
    vertexId: VERTEX,
    inputTokens: String(TOKENS.inputTokens),
    outputTokens: String(TOKENS.outputTokens),
    cacheCreationTokens: '0',
    cacheReadTokens: '0',
    modelSlug: LLM.model,
    providerSlug: LLM.provider,
    tierKey: null,
    tierVersion: null,
    usageOccurredAt: new Date(),
    createdAt: new Date(),
    createdAtText: new Date().toISOString(),
    appliedEventSeqs: ['17'],
    parkedEventSeqs: [],
    recordCount: 1,
    ...row,
  };
  const repo = { query: jest.fn().mockResolvedValueOnce([stored]).mockResolvedValue([]), update: () => Promise.resolve() };
  await new UsageEventRetrySchedule(repo as never, client, dropped as never, { parkEventSeq: () => Promise.resolve() } as never).sweep();
}

async function sendAssist(orgId: string, more: Partial<AssistUsageInput>): Promise<string> {
  const { outbox } = outboxOver(client);
  return new AssistUsageRecorder(outbox).recordAssistUsage({
    organizationId: orgId,
    eventName: 'assist_turn',
    idempotencyKey: randomUUID(),
    source: 'platform',
    provider: AssistProviderENUM.ANTHROPIC,
    modelId: LLM.model,
    usage: { ...TOKENS, cacheCreationTokens: 0, cacheReadTokens: 0 },
    occurredAt: new Date(),
    metadata: { conversationId: randomUUID() },
    ...more,
  });
}

async function sendDiagnosis(orgId: string, source: 'org' | 'platform'): Promise<void> {
  const { outbox } = outboxOver(client);
  const results: unknown[] = [];
  const self = { trackBilledPlatformSpend: () => undefined, liveCreditHoldId: () => null, usageSettled: (_d: unknown, _h: unknown, result: unknown) => void results.push(result), outbox };
  const record = (DiagnosisJobService.prototype as unknown as { recordUsage: (...args: unknown[]) => Promise<{ posted: Promise<void> }> }).recordUsage;
  const diagnosis = { diagnosisId: randomUUID(), organizationId: orgId, flowId: FLOW, flowRunId: randomUUID() };
  const { posted } = await record.call(self, diagnosis, { status: 'OK', source, provider: 'ANTHROPIC', modelId: LLM.model }, { ...TOKENS, cacheCreationTokens: 0, cacheReadTokens: 0 }, null, {}, null);
  await posted;
  expect(results).toMatchObject([{ outcome: 'posted' }]);
}

let orgId: string;
beforeAll(async () => {
  // One credit is worth a cent, from before all usage of these tests.
  await client.adminPost('/v1/admin/credit/peg', { creditValueMicroCents: '1000000', effectiveFrom: '2020-01-01T00:00:00.000Z' });
});
beforeEach(async () => {
  refused.length = 0;
  orgId = await newOrganization(client);
});
afterEach(() => expect(refused).toEqual([]));
afterAll(closeDatabases);

const charged = async () => {
  const [event, ...others] = await usageOf(deployed, orgId);
  expect(others).toEqual([]);
  expect(event).toBeDefined();
  // The price is known in all of these, so what is not charged is not charged on purpose.
  expect(Number(event.cost_cents)).toBeGreaterThan(0);
  expect(BigInt(event.credits_charged_micro) > 0n).toBe(event.billable);
  return event;
};

describe('usage of a step of a run', () => {
  it('of the own key of the organization is not charged', async () => {
    const run = await sendStep(orgId, {});
    expect(await charged()).toMatchObject({ billable: false, waived_reason: 'BYO', metadata: { flowRunId: run, flowId: FLOW, vertexId: VERTEX, providerSource: 'BYO' } });
  });

  it('of a tier is charged and names the tier', async () => {
    await sendStep(orgId, { providerSource: 'KF_TIER', tierKey: 'FOCUS', tierVersion: '1.0' });
    expect(await charged()).toMatchObject({ billable: true, waived_reason: null, metadata: { providerSource: 'KF_TIER', tierKey: 'FOCUS', tierVersion: '1.0' } });
  });

  it.each(['PLATFORM', 'PLATFORM_COST_CENTER', 'SOMETHING'])('with a source that a runner cannot have (%s) is not charged', async (providerSource) => {
    await sendStep(orgId, { providerSource });
    expect(await charged()).toMatchObject({ billable: false, waived_reason: 'BYO' });
  });

  it('is counted once, also when its job and the sweep send it again', async () => {
    const run = await sendStep(orgId, { providerSource: 'KF_TIER', tierKey: 'FOCUS', tierVersion: '1.0' });
    const first = await charged();
    await sendStep(orgId, { providerSource: 'KF_TIER', tierKey: 'FOCUS', tierVersion: '1.0' }, run);
    await sweepStep(orgId, { providerSource: 'KF_TIER', tierKey: 'FOCUS', tierVersion: '1.0' }, run);
    expect(await charged()).toEqual(first);
  });

  it.each([
    ['BYO', { providerSource: 'BYO' }, { billable: false, waived_reason: 'BYO' }],
    ['a tier', { providerSource: 'KF_TIER', tierKey: 'DEEP', tierVersion: '2.1' }, { billable: true, waived_reason: null }],
    ['a source nobody knows any more', { providerSource: null }, { billable: false, waived_reason: 'UNKNOWN_SOURCE' }],
  ])('sent by the sweep, of %s, is charged alike', async (_what, row, expected) => {
    await sweepStep(orgId, row);
    expect(await charged()).toMatchObject(expected);
  });

  it('of speech is taken with its seconds', async () => {
    await sendStep(orgId, { provider: 'openai', model: 'whisper-1', inputTokens: 0, outputTokens: 0, durationSec: 12.5 });
    expect(await usageOf(deployed, orgId)).toMatchObject([{ billable: false, cost_cents: '1' }]);
  });

  it('of a model that has no price is kept, with an unknown cost', async () => {
    const orgId = await newOrganization(client);
    await sendStep(orgId, { provider: 'openai', model: 'not-in-the-catalog', inputTokens: 10, outputTokens: 5 });
    expect(await usageOf(deployed, orgId)).toMatchObject([{ billable: false, cost_cents: null }]);
  });
});

describe('usage of the assistant', () => {
  it.each([
    ['the platform key', { source: 'platform' }, { billable: true, waived_reason: null, metadata: { providerSource: 'PLATFORM', assistPlatformKey: true } }],
    ['the cost centre', { source: 'platform', platformBilling: 'COST_CENTER' }, { billable: false, waived_reason: 'PLATFORM_COST_CENTER', metadata: { providerSource: 'PLATFORM_COST_CENTER' } }],
    ['the key of the organization', { source: 'org' }, { billable: false, waived_reason: 'BYO', metadata: { providerSource: 'BYO' } }],
    ['the key of a user', { source: 'user' }, { billable: false, waived_reason: 'BYO', metadata: { providerSource: 'BYO' } }],
  ] as const)('on %s', async (_what, input, expected) => {
    expect(await sendAssist(orgId, input)).toBe('posted');
    expect(await charged()).toMatchObject(expected);
  });

  it('settles the credits that were set aside for it', async () => {
    await client.adminPatch(`/v1/admin/organizations/${orgId}/credit/policy`, { allotmentCredits: '100000' });
    await client.adminPut(`/v1/admin/organizations/${orgId}/credit/metering`, { metered: true, reason: 'contract' });
    const { reservationId } = await client.reserveCredits(orgId, '5000000', randomUUID());
    expect(reservationId).toEqual(expect.any(String) as unknown);
    expect(await sendAssist(orgId, { creditReservationId: reservationId })).toBe('posted');
    expect(await client.consumeCredits(orgId, reservationId!)).toMatchObject({ consumed: false });
  });
});

describe('usage of a diagnosis', () => {
  it.each([
    ['platform', { billable: true, metadata: { providerSource: 'PLATFORM' } }],
    ['org', { billable: false, waived_reason: 'BYO', metadata: { providerSource: 'BYO' } }],
  ] as const)('on the key of: %s', async (source, expected) => {
    await sendDiagnosis(orgId, source);
    expect(await charged()).toMatchObject(expected);
  });
});

describe('the answers that svc reads', () => {
  it('recorded usage, new and repeated', async () => {
    const orgUsage = { source: 'platform', idempotencyKey: randomUUID() } as const;
    const seen: unknown[] = [];
    const spy = jest.spyOn(client, 'recordUsageAdmin').mockImplementation(async (usage) => {
      const answer = await clientOf(deployed).recordUsageAdmin(usage);
      seen.push(answer);
      return answer;
    });
    await sendAssist(orgId, orgUsage);
    await sendAssist(orgId, orgUsage);
    spy.mockRestore();
    expect(seen).toMatchObject([
      { id: expect.any(String) as unknown, replayed: false, costCents: expect.stringMatching(/^\d+$/) as unknown, costUsd: expect.any(String) as unknown, creditHoldStatus: null },
      { id: (seen[0] as { id: string })?.id, replayed: true },
    ]);
  });

  it('the credit value, the credit verdict and the life of a hold', async () => {
    expect(await client.getCreditPeg()).toMatchObject({ creditValueMicroCents: '1000000' });
    expect(await client.creditCheck(orgId)).toMatchObject({ configured: false, canProceed: true, blockedBy: null });
    expect(await client.reserveCredits(orgId, '1000000')).toMatchObject({ configured: false, reservationId: null });

    await client.adminPatch(`/v1/admin/organizations/${orgId}/credit/policy`, { allotmentCredits: '10' });
    await client.adminPut(`/v1/admin/organizations/${orgId}/credit/metering`, { metered: true, reason: 'contract' });
    expect(await client.creditCheck(orgId)).toMatchObject({ configured: true, canProceed: true, remainingCredits: '10', effectiveLimitCredits: '10', boundWindow: null });
    const { reservationId } = await client.reserveCredits(orgId, '4000000', randomUUID());
    expect(await client.extendCredits(orgId, reservationId!)).toMatchObject({ extended: true, status: 'extended', expiresAt: expect.any(String) as unknown });
    expect(await client.releaseCredits(orgId, reservationId!)).toEqual({ released: true, status: 'released' });
    expect(await client.reserveCredits(orgId, '11000000', randomUUID())).toMatchObject({ canProceed: false, blockedBy: 'CREDITS', reservationId: null, remainingCredits: '10', effectiveLimitCredits: '10' });
  });
});
