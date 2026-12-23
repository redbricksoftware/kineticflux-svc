/**
 * SVC-DIAG-16 follow-up: the runner may not choose its own billing source.
 *
 * `resolveUsage` used to pass `wire.providerSource` through with a bare
 * `as ProviderSourceENUM` cast. That cast is a compile-time fiction —
 * `LlmUsageWireDTO` is a plain interface carried as JSON on a Redis stream,
 * with no class-validator anywhere on the path — so whatever string the runner
 * stamped became svc's billing decision verbatim.
 *
 * That was survivable while every ProviderSourceENUM member was either waived
 * (BYO) or tier-priced (KF_TIER). R1 added PLATFORM, which CONSUMES CREDITS AT
 * ACTUAL COST, and token-svc accepts it as a valid enum member — so a buggy or
 * compromised runner stamping `'PLATFORM'` would bill an org at cost for calls
 * its own BYO key had already paid for, with no validation error anywhere to
 * signal it.
 *
 * The runner has no legitimate PLATFORM case: its only producer of this field
 * is `TierLlmClient` (`readonly providerSource = 'KF_TIER'`), BYO clients omit
 * the field entirely, and PLATFORM is svc-originated — flow-diagnosis builds
 * its own PostAdminUsageWithHoldsDTO and POSTs token-svc directly, never
 * touching this consumer or the vertex-result rows.
 *
 * So the wire is now an explicit allowlist of exactly the value the runner can
 * legitimately produce, with everything else degrading to the waived default.
 * Both destinations are pinned: the token-svc POST body (what gets billed) and
 * the persisted UsageResultInput (which drives read-side KF_TIER masking, so a
 * forged value there would also distort the UI).
 */
import type { Redis } from 'ioredis';
import type { RunEvent } from '@kineticflux/shared-dto';
import { ProviderSourceENUM } from '@kineticflux/shared-dto/enums/providerSource.enum';
import type { UsageResultInput } from '../../flowRunVertexResults/services/flowRunVertexResult.service.js';
import type { RecordUsageAdminResponse } from '../../token-svc/services/token-svc-client.service.js';
import { RunEventsConsumerService } from './runEventsConsumer.service.js';

const STREAM_ID = '1716249600123-0';

function makeConsumer() {
  const redis = {
    xgroup: jest.fn().mockResolvedValue('OK'),
    xreadgroup: jest.fn().mockResolvedValue(null),
    xack: jest.fn().mockResolvedValue(1),
    xadd: jest.fn().mockResolvedValue('0-0'),
    xrange: jest.fn().mockResolvedValue([]),
    hdel: jest.fn().mockResolvedValue(1),
  } as unknown as Redis;

  const snapshotCache = {
    getComponentId: jest.fn().mockResolvedValue('anthropic.agent'),
    getFlowId: jest.fn().mockResolvedValue('flow-1'),
    getOrganizationId: jest.fn().mockResolvedValue('org-123'),
  };
  const results = {
    getSnapshotCache: jest.fn().mockReturnValue(snapshotCache),
    upsertFromEvent: jest.fn<Promise<boolean>, [RunEvent, string, UsageResultInput | undefined]>().mockResolvedValue(true),
  };
  const pricingCache = { lookup: jest.fn().mockReturnValue({ inputPerMtok: 3.0, outputPerMtok: 15.0 }) };
  const tokenSvc = {
    recordUsageAdmin: jest.fn<Promise<RecordUsageAdminResponse>, [Record<string, unknown>]>().mockResolvedValue({ id: 'evt-1', replayed: false, costCents: '5', costUsd: '$0.05', creditHoldStatus: null }),
  };
  const stepTraceFlush = { resolveFlowId: jest.fn().mockResolvedValue(null), noteContent: jest.fn().mockResolvedValue(undefined), flushIfPresent: jest.fn().mockResolvedValue(undefined) };
  const droppedUsage = { insertMany: jest.fn().mockResolvedValue(0), insertRejection: jest.fn().mockResolvedValue(true) };
  const usageRetryQueue = { add: jest.fn().mockResolvedValue(undefined) };

  const consumer = new (RunEventsConsumerService as unknown as new (...args: unknown[]) => RunEventsConsumerService)(redis, results, pricingCache, tokenSvc, stepTraceFlush, droppedUsage, usageRetryQueue);
  return { consumer, results, tokenSvc };
}

/** Drives one vertex-built event carrying a single LLM usage record. */
async function ingest(usageOverrides: Record<string, unknown>) {
  const { consumer, results, tokenSvc } = makeConsumer();
  const event: RunEvent = {
    type: 'vertex-built',
    runId: 'fr-1',
    vertexId: 'v-abc',
    ts: '2026-05-21T00:00:00Z',
    usage: [{ inputTokens: 100, outputTokens: 200, provider: 'anthropic', model: 'claude-sonnet-4-6', ...usageOverrides }],
    category: 'terminal',
  };

  await consumer.processEntry(STREAM_ID, ['event', JSON.stringify(event)]);

  return {
    /** What token-svc would bill. */
    posted: tokenSvc.recordUsageAdmin.mock.calls[0]?.[0],
    /** What gets persisted on the vertex row (drives read-side masking). */
    persisted: results.upsertFromEvent.mock.calls[0]?.[2],
  };
}

describe('RunEventsConsumerService — the runner cannot choose its own billing source', () => {
  it('degrades a wire-stamped PLATFORM to BYO — a runner must never bill an org at actual cost', async () => {
    const { posted, persisted } = await ingest({ providerSource: 'PLATFORM' });

    expect(posted?.['providerSource']).toBe(ProviderSourceENUM.BYO);
    expect(persisted?.providerSource).toBe(ProviderSourceENUM.BYO);
  });

  it('degrades an unrecognized providerSource to BYO rather than forwarding it', async () => {
    const { posted, persisted } = await ingest({ providerSource: 'NOT_A_SOURCE' });

    expect(posted?.['providerSource']).toBe(ProviderSourceENUM.BYO);
    expect(persisted?.providerSource).toBe(ProviderSourceENUM.BYO);
  });

  it('passes KF_TIER through — the one value TierLlmClient legitimately stamps', async () => {
    const { posted, persisted } = await ingest({ providerSource: 'KF_TIER', tierKey: 'FOCUS', tierVersion: '1.0' });

    expect(posted?.['providerSource']).toBe(ProviderSourceENUM.KF_TIER);
    expect(persisted?.providerSource).toBe(ProviderSourceENUM.KF_TIER);
  });

  it('defaults an absent providerSource to BYO — a BYO client omits the field', async () => {
    const { posted, persisted } = await ingest({});

    expect(posted?.['providerSource']).toBe(ProviderSourceENUM.BYO);
    expect(persisted?.providerSource).toBe(ProviderSourceENUM.BYO);
  });

  /**
   * Case-sensitivity is deliberate. The allowlist compares against the exact
   * enum member, so `'kf_tier'` is NOT accepted — it degrades to the waived
   * default like any other unrecognized string. Failing toward "we don't
   * charge" is the safe direction for a value we cannot independently verify.
   */
  it('does not accept a differently-cased KF_TIER', async () => {
    const { posted } = await ingest({ providerSource: 'kf_tier' });

    expect(posted?.['providerSource']).toBe(ProviderSourceENUM.BYO);
  });

  /**
   * The billed value and the persisted value are read from ONE expression, so
   * they cannot disagree. A drift here would mean the UI masks (or fails to
   * mask) a served identity that differs from what the org was charged under.
   */
  it('bills and persists the same value for every input', async () => {
    for (const providerSource of ['PLATFORM', 'NOT_A_SOURCE', 'KF_TIER', 'BYO']) {
      const { posted, persisted } = await ingest({ providerSource });
      expect(persisted?.providerSource).toBe(posted?.['providerSource']);
    }
  });
});

/**
 * The same problem, one field over: `tierKey` was forwarded with a bare
 * `as TierKeyENUM` cast two lines below the comment explaining why
 * `providerSource` needed an explicit allowlist. Nothing validated it — same
 * plain-interface-over-a-Redis-stream, same absence of class-validator on the
 * path — and `tierVersion` was not checked at all.
 *
 * That cast was not merely untidy. token-svc's `PostAdminUsageDTO` declares
 * `@IsEnum(TierKeyENUM)` on tierKey and `@IsString() @MaxLength(16)` on
 * tierVersion, so a malformed value produced a 400 — a PERMANENT rejection.
 * Since ROULETTE-2B that parks a durable reject record instead of retrying, and
 * a replay of that record re-submits the same malformed body and 400s again: the
 * usage becomes unbillable and the record unclearable, by hand, forever.
 *
 * Handling matches what an unrecognized providerSource gets, because it is the
 * same judgement — for a billing identity svc cannot independently verify,
 * failing toward "we don't charge" is the only safe direction. An unusable tier
 * identity degrades the WHOLE identity to the waived default rather than
 * forwarding a KF_TIER charge svc cannot price.
 */
describe('RunEventsConsumerService — tier identity is validated, not cast (F7)', () => {
  it('forwards a valid tierKey/tierVersion pair unchanged', async () => {
    const { posted, persisted } = await ingest({ providerSource: 'KF_TIER', tierKey: 'DEEP', tierVersion: '2.1' });

    expect(posted?.['tierKey']).toBe('DEEP');
    expect(posted?.['tierVersion']).toBe('2.1');
    expect(persisted?.tierKey).toBe('DEEP');
    expect(persisted?.tierVersion).toBe('2.1');
  });

  it('waives a KF_TIER record whose tierKey is not a TierKeyENUM member', async () => {
    const { posted, persisted } = await ingest({ providerSource: 'KF_TIER', tierKey: 'PLATINUM', tierVersion: '1.0' });

    expect(posted?.['providerSource']).toBe(ProviderSourceENUM.BYO);
    expect(posted?.['tierKey']).toBeUndefined();
    expect(posted?.['tierVersion']).toBeUndefined();
    expect(persisted?.providerSource).toBe(ProviderSourceENUM.BYO);
    expect(persisted?.tierKey).toBeNull();
  });

  it('does not accept a differently-cased tier key', async () => {
    const { posted } = await ingest({ providerSource: 'KF_TIER', tierKey: 'focus', tierVersion: '1.0' });

    expect(posted?.['tierKey']).toBeUndefined();
    expect(posted?.['providerSource']).toBe(ProviderSourceENUM.BYO);
  });

  it('rejects a tierVersion longer than the 16 chars token-svc accepts', async () => {
    const { posted } = await ingest({ providerSource: 'KF_TIER', tierKey: 'FOCUS', tierVersion: '1'.repeat(17) });

    expect(posted?.['tierVersion']).toBeUndefined();
    expect(posted?.['providerSource']).toBe(ProviderSourceENUM.BYO);
  });

  it('rejects an empty-string tierVersion', async () => {
    const { posted } = await ingest({ providerSource: 'KF_TIER', tierKey: 'FOCUS', tierVersion: '' });

    expect(posted?.['tierVersion']).toBeUndefined();
    expect(posted?.['providerSource']).toBe(ProviderSourceENUM.BYO);
  });

  it('rejects a non-string tierVersion that survived JSON.parse as a number', async () => {
    const { posted } = await ingest({ providerSource: 'KF_TIER', tierKey: 'FOCUS', tierVersion: 1.0 });

    expect(posted?.['tierVersion']).toBeUndefined();
    expect(posted?.['providerSource']).toBe(ProviderSourceENUM.BYO);
  });

  it('rejects a non-string tierKey', async () => {
    const { posted } = await ingest({ providerSource: 'KF_TIER', tierKey: 7 });

    expect(posted?.['tierKey']).toBeUndefined();
    expect(posted?.['providerSource']).toBe(ProviderSourceENUM.BYO);
  });

  /**
   * rec-1: a KF_TIER wire missing its tier pair is WAIVED, not forwarded.
   *
   * token-svc prices a KF_TIER charge from the pair and hard-400s a KF_TIER usage
   * record missing either field ("KF_TIER usage requires both tierKey and
   * tierVersion"). Since ROULETTE-2B a 400 parks a durable reject record whose
   * replay re-submits the same tier-less body and 400s forever — unbillable AND
   * unclearable, the exact outcome resolveBillingIdentity exists to prevent. The
   * absent-pair allowance is safe only for a NON-KF_TIER source (see the BYO case
   * below), which waives to BYO regardless.
   */
  it('waives a KF_TIER record that omits BOTH tier fields — token-svc would 400 it into an unclearable reject', async () => {
    const { posted, persisted } = await ingest({ providerSource: 'KF_TIER' });

    expect(posted?.['providerSource']).toBe(ProviderSourceENUM.BYO);
    expect(posted?.['tierKey']).toBeUndefined();
    expect(posted?.['tierVersion']).toBeUndefined();
    expect(persisted?.providerSource).toBe(ProviderSourceENUM.BYO);
    expect(persisted?.tierKey).toBeNull();
  });

  it('waives a KF_TIER record missing ONLY tierVersion', async () => {
    const { posted } = await ingest({ providerSource: 'KF_TIER', tierKey: 'FOCUS' });

    expect(posted?.['providerSource']).toBe(ProviderSourceENUM.BYO);
    expect(posted?.['tierKey']).toBeUndefined();
    expect(posted?.['tierVersion']).toBeUndefined();
  });

  it('waives a KF_TIER record missing ONLY tierKey', async () => {
    const { posted } = await ingest({ providerSource: 'KF_TIER', tierVersion: '1.0' });

    expect(posted?.['providerSource']).toBe(ProviderSourceENUM.BYO);
    expect(posted?.['tierKey']).toBeUndefined();
    expect(posted?.['tierVersion']).toBeUndefined();
  });

  it('leaves an absent tier identity absent for a BYO record — a BYO client omits both', async () => {
    // The absent-pair allowance survives for a non-KF_TIER source: a BYO wire
    // legitimately carries neither field and is NOT degraded by their absence.
    const { posted, persisted } = await ingest({ providerSource: 'BYO' });

    expect(posted?.['providerSource']).toBe(ProviderSourceENUM.BYO);
    expect(posted?.['tierKey']).toBeUndefined();
    expect(persisted?.tierKey).toBeNull();
  });

  it('bills and persists the same tier identity — the two cannot drift', async () => {
    for (const wire of [
      { providerSource: 'KF_TIER', tierKey: 'SWIFT', tierVersion: '1.0' },
      { providerSource: 'KF_TIER', tierKey: 'NOPE', tierVersion: '1.0' },
      { providerSource: 'KF_TIER', tierKey: 'FOCUS', tierVersion: '#'.repeat(20) },
      { providerSource: 'BYO' },
    ]) {
      const { posted, persisted } = await ingest(wire);
      expect(persisted?.tierKey).toBe(posted?.['tierKey'] ?? null);
      expect(persisted?.tierVersion).toBe(posted?.['tierVersion'] ?? null);
      expect(persisted?.providerSource).toBe(posted?.['providerSource']);
    }
  });
});
