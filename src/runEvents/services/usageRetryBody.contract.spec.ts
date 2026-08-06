/**
 * Wire-contract guard for the svc → token-svc usage POST body on the two RETRY
 * paths, mirroring what `runEventsConsumer.usageBody.contract.spec.ts` already
 * pins for live ingress.
 *
 * token-svc validates the admin usage endpoint against `PostAdminUsageDTO`
 * under `{ whitelist, forbidNonWhitelisted }`. A field svc adds that the DTO
 * does not declare (or a required one it drops) 422s at runtime, and the usage
 * silently fails to bill — on a retry path that failure is invisible, because
 * the row was already in the "billing failed once" state that put it here.
 *
 * Live ingress was pinned; the retry paths were not, which is how the
 * ROULETTE-2B-FU(e) BYO-waiver gap (svc b2a9845b) could be fixed on the cron
 * path and missed on the boot scan. So these tests do NOT hand-copy a body
 * shape — a hand-copy drifts from the code exactly like the two paths drifted
 * from each other. They drive the REAL services with mocked collaborators and
 * validate whatever body those services actually hand to token-svc:
 *
 *   - `UsageEventRetrySchedule.sweep()`  → the 5-minute cron retry window and
 *                                          the 24h age-out belt's stored body
 *   - `UsageRetryReconciler.onApplicationBootstrap()` → the boot-scan body,
 *                                          POSTed later by UsageRetryProcessor
 */
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import * as opentelemetry from '@opentelemetry/api';
import type { Repository } from 'typeorm';
import type { Queue } from 'bullmq';
import type { FlowRunVertexResult } from '@kineticflux/shared-dto';
import { PostAdminUsageDTO } from '../../token-svc/dto/index.js';
import type { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';
import type { DroppedLlmUsageService } from '../../flowRunVertexResults/services/droppedLlmUsage.service.js';
import type { FlowRunVertexResultService } from '../../flowRunVertexResults/services/flowRunVertexResult.service.js';
import { UsageEventRetrySchedule } from '../../flowRunVertexResults/services/usage-event-retry.schedule.js';
import { UsageRetryReconciler } from './usage-retry-reconciler.service.js';

const VALIDATION_OPTS = { whitelist: true, forbidNonWhitelisted: true };
/** token-svc's `orgId` is `@IsUUID()`, so the fixture org must be a real one. */
const ORG_ID = '00000000-0000-4000-8000-000000000000';

function expectValidAdminUsageBody(body: Record<string, unknown>): void {
  const errors = validateSync(plainToInstance(PostAdminUsageDTO, body), VALIDATION_OPTS);
  expect(errors.map((e) => `${e.property}: ${Object.values(e.constraints ?? {}).join(', ')}`)).toEqual([]);
}

// ---------------------------------------------------------------- cron path

function cronRow(overrides: Record<string, unknown> = {}) {
  return {
    flowRunVertexResultId: 'result-1',
    organizationId: ORG_ID,
    flowRunId: 'run-1',
    vertexId: 'vertex-1',
    inputTokens: '600',
    outputTokens: '300',
    cacheCreationTokens: '0',
    cacheReadTokens: '0',
    modelSlug: 'claude-sonnet-4-6',
    providerSlug: 'anthropic',
    providerSource: 'BYO',
    tierKey: null,
    tierVersion: null,
    usageOccurredAt: new Date('2026-05-21T10:00:00Z'),
    createdAt: new Date('2026-05-21T10:00:00Z'),
    appliedEventSeqs: ['1700000000000001'],
    parkedEventSeqs: [],
    recordCount: 1,
    ...overrides,
  };
}

/** Runs the real cron sweep and returns every body it handed to token-svc. */
async function cronBodies(rows: ReturnType<typeof cronRow>[]): Promise<Record<string, unknown>[]> {
  const posted: Record<string, unknown>[] = [];
  const repo = {
    query: jest.fn<Promise<unknown>, [string, unknown[]?]>().mockResolvedValueOnce(rows).mockResolvedValueOnce([]),
    update: jest.fn<Promise<unknown>, unknown[]>().mockResolvedValue({ affected: 1 }),
  };
  const tokenSvc = {
    recordUsageAdmin: jest.fn((body: Record<string, unknown>) => {
      posted.push(body);
      return Promise.resolve({ id: 'event-1', replayed: false, costCents: '100', costUsd: '1.00' });
    }),
  };
  const droppedUsage = { insertRejection: jest.fn<Promise<boolean>, [Record<string, unknown>]>().mockResolvedValue(true) };
  const vertexResults = { parkEventSeq: jest.fn<Promise<void>, unknown[]>().mockResolvedValue(undefined) };

  await new UsageEventRetrySchedule(
    repo as unknown as Repository<FlowRunVertexResult>,
    tokenSvc as unknown as TokenSvcClientService,
    droppedUsage as unknown as DroppedLlmUsageService,
    vertexResults as unknown as FlowRunVertexResultService,
  ).sweep();

  return posted;
}

// --------------------------------------------------------- boot-scan path

function reconcilerRow(overrides: Record<string, unknown> = {}) {
  return {
    flowRunId: 'run-1',
    vertexId: 'vertex-1',
    organizationId: ORG_ID,
    costMicros: '5000',
    eventSeq: '1700000000000001',
    modelSlug: 'claude-sonnet-4-6',
    providerSlug: 'anthropic',
    providerSource: 'BYO',
    tierKey: null,
    tierVersion: null,
    inputTokens: '100',
    outputTokens: '50',
    cacheCreationTokens: '0',
    cacheReadTokens: '0',
    usageOccurredAt: new Date('2026-05-24T00:00:00Z'),
    // One record from one applied event ⇒ per-record replayable (reconciler-
    // recordcount-divergence). Matches cronRow()'s default above.
    appliedEventSeqs: ['1700000000000001'],
    recordCount: 1,
    ...overrides,
  };
}

/** Runs the real boot scan and returns every body it enqueued for the processor. */
async function reconcilerBodies(rows: ReturnType<typeof reconcilerRow>[]): Promise<Record<string, unknown>[]> {
  const repo = { find: jest.fn<Promise<unknown>, unknown[]>().mockResolvedValue(rows) };
  const queue = { add: jest.fn<Promise<void>, [string, { body: Record<string, unknown> }, unknown]>().mockResolvedValue(undefined) };

  await new UsageRetryReconciler(repo as unknown as Repository<FlowRunVertexResult>, queue as unknown as Queue).onApplicationBootstrap();

  return queue.add.mock.calls.map((c) => c[1].body);
}

describe('svc retry paths → token-svc usage body ⟷ PostAdminUsageDTO contract', () => {
  beforeEach(() => {
    // UsageEventRetrySchedule builds its OTEL counter in the CONSTRUCTOR from
    // the global meter, so the meter must be stubbed before it is instantiated.
    jest.spyOn(opentelemetry.metrics, 'getMeter').mockReturnValue({ createCounter: () => ({ add: jest.fn() }) } as unknown as ReturnType<typeof opentelemetry.metrics.getMeter>);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('cron retry window (UsageEventRetrySchedule.sweep)', () => {
    it('POSTs a DTO-valid body for a BYO row', async () => {
      const [body] = await cronBodies([cronRow()]);
      expect(body).toBeDefined();
      expectValidAdminUsageBody(body);
      expect(body['providerSource']).toBe('BYO');
    });

    it('POSTs a DTO-valid body for a KF_TIER row carrying tierKey + tierVersion', async () => {
      const [body] = await cronBodies([cronRow({ providerSource: 'KF_TIER', tierKey: 'FOCUS', tierVersion: '1.0' })]);
      expectValidAdminUsageBody(body);
      expect(body).toMatchObject({ providerSource: 'KF_TIER', tierKey: 'FOCUS', tierVersion: '1.0' });
    });

    it('POSTs a DTO-valid body for a legacy row with no served identity at all', async () => {
      const [body] = await cronBodies([cronRow({ providerSource: null })]);
      expectValidAdminUsageBody(body);
      // NOT defaulted to BYO — an unrecorded waiver is a revenue leak.
      expect(body).not.toHaveProperty('providerSource');
    });

    it('splits a multi-seq row into per-seq bodies that are each DTO-valid', async () => {
      const bodies = await cronBodies([cronRow({ appliedEventSeqs: ['1700000000000001', '1700000000000002'], recordCount: 2 })]);
      expect(bodies).toHaveLength(2);
      for (const body of bodies) expectValidAdminUsageBody(body);
      // The split preserves the total exactly (svc-18-F1 remainder distribution).
      expect(bodies.reduce((sum, b) => sum + BigInt(b['inputTokens'] as string), 0n)).toBe(600n);
    });
  });

  describe('boot-scan reconciler (UsageRetryReconciler.onApplicationBootstrap)', () => {
    it('enqueues a DTO-valid body for a BYO row', async () => {
      const [body] = await reconcilerBodies([reconcilerRow()]);
      expect(body).toBeDefined();
      expectValidAdminUsageBody(body);
      expect(body['providerSource']).toBe('BYO');
    });

    it('enqueues a DTO-valid body for a KF_TIER row carrying tierKey + tierVersion', async () => {
      const [body] = await reconcilerBodies([reconcilerRow({ providerSource: 'KF_TIER', tierKey: 'FOCUS', tierVersion: '1.0' })]);
      expectValidAdminUsageBody(body);
      expect(body).toMatchObject({ providerSource: 'KF_TIER', tierKey: 'FOCUS', tierVersion: '1.0' });
    });

    it('enqueues a DTO-valid body for a legacy row with no served identity at all', async () => {
      const [body] = await reconcilerBodies([reconcilerRow({ providerSource: null })]);
      expectValidAdminUsageBody(body);
      expect(body).not.toHaveProperty('providerSource');
    });
  });

  /**
   * The two retry paths and live ingress must remain ONE wire shape. A field
   * added to one and not the others is the drift class that produced the
   * BYO-waiver leak, and it is invisible until an org is mis-billed — so pin
   * the key sets against each other rather than against a literal.
   */
  it('the cron and boot-scan bodies carry the same field set for the same logical row', async () => {
    const tierRow = { providerSource: 'KF_TIER', tierKey: 'FOCUS', tierVersion: '1.0' };
    const [cron] = await cronBodies([cronRow(tierRow)]);
    const [boot] = await reconcilerBodies([reconcilerRow(tierRow)]);

    // `orgId` rides the body on both; `metadata` differs only in the cron's
    // `retried: true` marker, which is free-form and not part of the contract.
    expect(Object.keys(boot).sort()).toEqual(Object.keys(cron).sort());
  });

  it('rejects an unknown top-level property — proof the guard would catch a drifting field', () => {
    const errors = validateSync(plainToInstance(PostAdminUsageDTO, { orgId: ORG_ID, name: 'flow-run:v1', occurredAt: '2026-05-21T10:00:00.000Z', llm: 'anthropic', model: 'claude-sonnet-4-6', inputTokens: '1', outputTokens: '1', injected: 'evil' }), VALIDATION_OPTS);
    expect(errors.length).toBeGreaterThan(0);
  });
});
