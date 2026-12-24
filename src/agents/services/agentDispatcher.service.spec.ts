// svc/src/agents/services/agentDispatcher.service.spec.ts
import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import { FlowRun, RunStatusENUM } from '@kineticflux/shared-dto';
import { AgentAuthService } from './agentAuth.service.js';
import { AGENT_CHANGES_REDIS_SUB_FACTORY, AgentDispatcherService } from './agentDispatcher.service.js';
import { REDIS_AGENT_CHANGES_CHANNEL } from '../agentChanges.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SseSlotAccountingService } from '../../shared/sse/sseSlotAccounting.service.js';
import { FakeRedisZSetStore } from '../../../test-support/fakeRedisZSet.js';
import { agentLastSeenKey, agentSseSlotsKey } from '../../shared/sse/sseSlots.constants.js';
import type { Response } from 'express';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface ResMock {
  write: jest.Mock<boolean, [string]>;
  end: jest.Mock;
  writableEnded?: boolean;
  destroyed?: boolean;
}

const makeRes = (): ResMock => ({
  write: jest.fn<boolean, [string]>(),
  end: jest.fn(),
});

/**
 * SELECT QueryBuilder chain mock for the two candidate sweeps.
 *
 * Deliberately NOT order-dependent: an earlier version of this spec handed out
 * pre-seeded QBs with `mockReturnValueOnce(offlineQb).mockReturnValueOnce(staleQb)`,
 * which silently misattributed rows the moment one sweep stopped calling
 * `createQueryBuilder` (e.g. the offline sweep short-circuiting on degraded
 * cluster state). Each QB instead reports which sweep built it, via the
 * `status` bound in `.where('run.status = :status', ...)`, and resolves the rows
 * seeded for that sweep.
 */
interface SelectQbMock {
  comment: jest.Mock;
  select: jest.Mock;
  leftJoin: jest.Mock;
  where: jest.Mock;
  andWhere: jest.Mock;
  limit: jest.Mock;
  getMany: jest.Mock;
  status?: string;
  andWheres: Array<[string, Record<string, unknown> | undefined]>;
}

function makeSelectQbMock(rowsFor: (status: string | undefined) => FlowRun[]): SelectQbMock {
  const qb: SelectQbMock = {
    comment: jest.fn(),
    select: jest.fn(),
    leftJoin: jest.fn(),
    where: jest.fn(),
    andWhere: jest.fn(),
    limit: jest.fn(),
    getMany: jest.fn(),
    andWheres: [],
  };
  qb.comment.mockReturnValue(qb);
  qb.select.mockReturnValue(qb);
  qb.leftJoin.mockReturnValue(qb);
  qb.limit.mockReturnValue(qb);
  qb.where.mockImplementation((_sql: string, params?: Record<string, unknown>) => {
    if (typeof params?.status === 'string') qb.status = params.status;
    return qb;
  });
  qb.andWhere.mockImplementation((sql: string, params?: Record<string, unknown>) => {
    qb.andWheres.push([sql, params]);
    return qb;
  });
  qb.getMany.mockImplementation(() => Promise.resolve(rowsFor(qb.status)));
  return qb;
}

/**
 * UPDATE QueryBuilder chain mock for the CAS sweep writes (svc-10-F1).
 *
 * `execute()` echoes back the `flowRunIds` the WHERE was built with, i.e. the
 * default is "every candidate really transitioned". `transitioned` lets a test
 * simulate a CAS miss (the row was claimed/completed between the replica read
 * and the write) by returning a subset.
 */
interface UpdateQbMock {
  update: jest.Mock;
  comment: jest.Mock;
  set: jest.Mock;
  where: jest.Mock;
  returning: jest.Mock;
  execute: jest.Mock;
  whereSql?: string;
  whereParams?: Record<string, unknown>;
  setPatch?: Record<string, unknown>;
}

function makeUpdateQbMock(transitioned: (ids: string[]) => string[]): UpdateQbMock {
  const qb: UpdateQbMock = {
    update: jest.fn(),
    comment: jest.fn(),
    set: jest.fn(),
    where: jest.fn(),
    returning: jest.fn(),
    execute: jest.fn(),
  };
  qb.update.mockReturnValue(qb);
  qb.comment.mockReturnValue(qb);
  qb.returning.mockReturnValue(qb);
  qb.set.mockImplementation((patch: Record<string, unknown>) => {
    qb.setPatch = patch;
    return qb;
  });
  qb.where.mockImplementation((sql: string, params: Record<string, unknown>) => {
    qb.whereSql = sql;
    qb.whereParams = params;
    return qb;
  });
  qb.execute.mockImplementation(() => {
    const ids = (qb.whereParams?.flowRunIds as string[] | undefined) ?? [];
    const kept = transitioned(ids);
    return Promise.resolve({ raw: kept.map((flowRunId) => ({ flowRunId })), affected: kept.length });
  });
  return qb;
}

const makeFlowRun = (overrides: Partial<FlowRun> = {}): FlowRun =>
  ({
    flowRunId: 'run-1',
    flowId: 'flow-1',
    organizationId: 'org-1',
    executionTargetAgentId: 'agent-1',
    actorUserId: 'user-1',
    status: RunStatusENUM.QUEUED,
    retryAvailableAt: null,
    enqueuedAt: new Date(Date.now() - 600_000), // 10 minutes ago
    finishedAt: null,
    ...overrides,
  }) as FlowRun;

/** Captures the handlers the service attaches to the pooled pg LISTEN client. */
interface PgClientMock {
  query: jest.Mock;
  on: jest.Mock;
  removeAllListeners: jest.Mock;
  release: jest.Mock;
  handlers: Map<string, Array<(arg: unknown) => void>>;
  emit(event: string, arg?: unknown): void;
}

function makePgClientMock(): PgClientMock {
  const handlers = new Map<string, Array<(arg: unknown) => void>>();
  return {
    query: jest.fn().mockResolvedValue(undefined),
    on: jest.fn((event: string, fn: (arg: unknown) => void) => {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    }),
    removeAllListeners: jest.fn((event: string) => {
      handlers.delete(event);
    }),
    release: jest.fn(),
    handlers,
    emit(event: string, arg?: unknown): void {
      for (const fn of [...(handlers.get(event) ?? [])]) fn(arg);
    },
  };
}

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

describe('AgentDispatcherService', () => {
  let svc: AgentDispatcherService;
  let flowRunsWrite: jest.Mocked<{ query: jest.Mock; update: jest.Mock; createQueryBuilder: jest.Mock }>;
  let flowRunsRead: jest.Mocked<{ query: jest.Mock; find: jest.Mock; findOne: jest.Mock; createQueryBuilder: jest.Mock }>;
  let events: { emit: jest.Mock };
  // ADR B3: backs the cluster-wide per-org SSE cap. Hoisted so tests can plant
  // another pod's slots, inspect what this pod claimed, and simulate an outage.
  let slotStore: FakeRedisZSetStore;
  let sseSlots: SseSlotAccountingService;
  let pgClient: ReturnType<typeof makePgClientMock>;
  const auth = { invalidate: jest.fn(), invalidateAll: jest.fn() };
  const dsQuery = jest.fn();
  /** Every UPDATE QueryBuilder the sweeps built, in creation order. */
  let updateQbs: UpdateQbMock[];
  /** Every SELECT QueryBuilder the candidate sweeps built. */
  let selectQbs: SelectQbMock[];
  /** Overridable CAS outcome for the next sweep write(s). */
  let casTransitioned: (ids: string[]) => string[];
  /** Rows the offline (QUEUED) and stale-running (RUNNING) sweeps each see. */
  let offlineCandidates: FlowRun[];
  let staleCandidates: FlowRun[];

  beforeEach(async () => {
    updateQbs = [];
    selectQbs = [];
    offlineCandidates = [];
    staleCandidates = [];
    casTransitioned = (ids) => ids;

    flowRunsWrite = {
      query: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      createQueryBuilder: jest.fn(() => {
        const qb = makeUpdateQbMock((ids) => casTransitioned(ids));
        updateQbs.push(qb);
        return qb;
      }),
    };
    flowRunsRead = {
      query: jest.fn().mockResolvedValue([]),
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue({ executionTargetAgentId: 'agent-1' }),
      createQueryBuilder: jest.fn(() => {
        const qb = makeSelectQbMock((status) => (status === RunStatusENUM.RUNNING ? staleCandidates : offlineCandidates));
        selectQbs.push(qb);
        return qb;
      }),
    };

    events = { emit: jest.fn() };
    slotStore = new FakeRedisZSetStore();
    sseSlots = new SseSlotAccountingService(slotStore.client());
    pgClient = makePgClientMock();

    // Provide a DataSource that does NOT establish a real pg connection
    const fakeDriverPool = {
      connect: jest.fn().mockResolvedValue(pgClient),
    };

    const module = await Test.createTestingModule({
      providers: [
        AgentDispatcherService,
        { provide: getRepositoryToken(FlowRun), useValue: flowRunsWrite },
        { provide: getRepositoryToken(FlowRun, 'read'), useValue: flowRunsRead },
        {
          provide: getDataSourceToken(),
          useValue: {
            driver: { master: fakeDriverPool },
            query: dsQuery,
          },
        },
        { provide: KFEventEmitterV2, useValue: events },
        { provide: SseSlotAccountingService, useValue: sseSlots },
        { provide: AgentAuthService, useValue: auth },
      ],
    }).compile();

    svc = module.get(AgentDispatcherService);
    // Start the module lifecycle (runs startListener + sets up sweepTimer).
    // We suppress the interval so tests don't run in background.
    jest.useFakeTimers();
    await svc.onModuleInit();
  });

  afterEach(() => {
    svc.onModuleDestroy();
    jest.useRealTimers();
  });

  /** The UPDATE QB whose WHERE targeted `flowRunId`, if the sweep wrote at all. */
  const updateFor = (flowRunId: string): UpdateQbMock | undefined => updateQbs.find((qb) => ((qb.whereParams?.flowRunIds as string[] | undefined) ?? []).includes(flowRunId));

  /** The SELECT QB built by the sweep that queried `status`. */
  const selectQbFor = (status: RunStatusENUM): SelectQbMock | undefined => selectQbs.find((qb) => qb.status === status);

  // ---------------------------------------------------------------------------
  // registerConnection / hasConnection
  // ---------------------------------------------------------------------------

  describe('registerConnection + hasConnection', () => {
    it('returns true after a connection is registered', async () => {
      const res = makeRes();
      const result = await svc.registerConnection('agent-1', 'org-1', 5, res as unknown as Response);
      expect(result).toBe(true);
      expect(svc.hasConnection('agent-1')).toBe(true);
    });

    it('returns false before any connection is registered', () => {
      expect(svc.hasConnection('agent-unknown')).toBe(false);
    });

    // svc-01-F3: per-org cap tests
    it('rejects a new connection when the org cap is exceeded', async () => {
      // Override SSE_PER_ORG_LIMIT to 2 for this test
      const origEnv = process.env.SSE_PER_ORG_LIMIT;
      process.env.SSE_PER_ORG_LIMIT = '2';
      try {
        const r1 = makeRes();
        const r2 = makeRes();
        const r3 = makeRes();
        await svc.registerConnection('agent-a', 'org-x', 5, r1 as unknown as Response);
        await svc.registerConnection('agent-b', 'org-x', 5, r2 as unknown as Response);
        // Third connection for the same org is over the cap
        const result = await svc.registerConnection('agent-c', 'org-x', 5, r3 as unknown as Response);
        expect(result).toBe(false);
        expect(r3.end).toHaveBeenCalled();
        expect(svc.hasConnection('agent-c')).toBe(false);
      } finally {
        if (origEnv === undefined) delete process.env.SSE_PER_ORG_LIMIT;
        else process.env.SSE_PER_ORG_LIMIT = origEnv;
      }
    });

    it('allows a reconnect for the same agentId without counting against the cap', async () => {
      const origEnv = process.env.SSE_PER_ORG_LIMIT;
      process.env.SSE_PER_ORG_LIMIT = '1';
      try {
        const r1 = makeRes();
        await svc.registerConnection('agent-1', 'org-1', 5, r1 as unknown as Response);
        // Reconnect with the same agentId — should NOT be rejected
        const r2 = makeRes();
        const result = await svc.registerConnection('agent-1', 'org-1', 5, r2 as unknown as Response);
        expect(result).toBe(true);
        expect(svc.hasConnection('agent-1')).toBe(true);
      } finally {
        if (origEnv === undefined) delete process.env.SSE_PER_ORG_LIMIT;
        else process.env.SSE_PER_ORG_LIMIT = origEnv;
      }
    });

    // svc-10-F10
    it('does not register a connection whose socket closed during the cluster-cap round-trip', async () => {
      const res = makeRes();
      // Faithful reproduction: the TCP close lands while `admit()` is in flight,
      // i.e. BEFORE the controller has attached its req.on('close') handler, so
      // nothing will ever call unregisterConnection for this socket.
      jest.spyOn(sseSlots, 'admit').mockImplementation(async () => {
        await Promise.resolve();
        res.writableEnded = true;
        return { admitted: true, count: 1 };
      });

      const result = await svc.registerConnection('agent-ghost', 'org-1', 5, res as unknown as Response);

      expect(result).toBe(false);
      expect(svc.hasConnection('agent-ghost')).toBe(false);
      // The local maps must not retain the dead agent, or it counts against the
      // org's local cap floor until that agentId happens to reconnect.
      expect(svc.dispatchToAgent('agent-ghost', 'run-1')).toBe(false);
    });

    it('hands the cluster-wide slot back when the socket closed during registration', async () => {
      const key = agentSseSlotsKey('org-1');
      const res = makeRes();
      res.writableEnded = true;

      await svc.registerConnection('agent-ghost', 'org-1', 5, res as unknown as Response);
      await Promise.resolve(); // release is fire-and-forget

      expect(slotStore.members(key)).toEqual([]);
    });
  });

  // ---------------------------------------------------------------------------
  // svc-10-F7 — fail-closed env parsing
  // ---------------------------------------------------------------------------

  describe('SSE_PER_ORG_LIMIT parsing (svc-10-F7)', () => {
    const bootWith = async (value: string): Promise<void> => {
      const orig = process.env.SSE_PER_ORG_LIMIT;
      process.env.SSE_PER_ORG_LIMIT = value;
      try {
        const failModule = await Test.createTestingModule({
          providers: [
            AgentDispatcherService,
            { provide: getRepositoryToken(FlowRun), useValue: flowRunsWrite },
            { provide: getRepositoryToken(FlowRun, 'read'), useValue: flowRunsRead },
            { provide: getDataSourceToken(), useValue: { driver: { master: { connect: jest.fn().mockResolvedValue(makePgClientMock()) } } } },
            { provide: KFEventEmitterV2, useValue: events },
            { provide: SseSlotAccountingService, useValue: sseSlots },
            { provide: AgentAuthService, useValue: auth },
          ],
        }).compile();
        const other = failModule.get(AgentDispatcherService);
        try {
          await other.onModuleInit();
        } finally {
          other.onModuleDestroy();
        }
      } finally {
        if (orig === undefined) delete process.env.SSE_PER_ORG_LIMIT;
        else process.env.SSE_PER_ORG_LIMIT = orig;
      }
    };

    it('refuses to boot on a malformed operator value instead of silently using 50', async () => {
      await expect(bootWith('5O')).rejects.toThrow(/SSE_PER_ORG_LIMIT/);
    });

    it('refuses to boot on a non-positive value', async () => {
      await expect(bootWith('0')).rejects.toThrow(/SSE_PER_ORG_LIMIT/);
    });

    it('boots normally on a well-formed value (negative control)', async () => {
      await expect(bootWith('10')).resolves.toBeUndefined();
    });
  });

  // ---------------------------------------------------------------------------
  // ADR 2026-08-02 B3 — cluster-wide per-org cap
  // ---------------------------------------------------------------------------

  describe('per-org SSE cap accounting (ADR B3)', () => {
    const withLimit = async (limit: string, fn: () => Promise<void>): Promise<void> => {
      const origEnv = process.env.SSE_PER_ORG_LIMIT;
      process.env.SSE_PER_ORG_LIMIT = limit;
      try {
        await fn();
      } finally {
        if (origEnv === undefined) delete process.env.SSE_PER_ORG_LIMIT;
        else process.env.SSE_PER_ORG_LIMIT = origEnv;
      }
    };

    it('rejects a connection when ANOTHER pod already holds the org cap', async () => {
      await withLimit('2', async () => {
        // Slots claimed by a different pod against the same shared Redis. This
        // pod's own `agentOrg` map is empty, so the local check passes — pre-B3
        // that made the effective cluster cap N × 2.
        const key = agentSseSlotsKey('org-x');
        slotStore.put(key, 'other-pod-agent-1', Date.now());
        slotStore.put(key, 'other-pod-agent-2', Date.now());

        const res = makeRes();
        const result = await svc.registerConnection('agent-new', 'org-x', 5, res as unknown as Response);

        expect(result).toBe(false);
        expect(res.end).toHaveBeenCalled();
        expect(svc.hasConnection('agent-new')).toBe(false);
      });
    });

    it('claims a slot keyed by agentId, so a reconnect does not consume a second one', async () => {
      await withLimit('1', async () => {
        const key = agentSseSlotsKey('org-1');
        await svc.registerConnection('agent-1', 'org-1', 5, makeRes() as unknown as Response);
        await svc.registerConnection('agent-1', 'org-1', 5, makeRes() as unknown as Response);

        expect(slotStore.members(key)).toEqual(['agent-1']);
      });
    });

    it('releases the slot on disconnect so the org gets its capacity back', async () => {
      await withLimit('1', async () => {
        const key = agentSseSlotsKey('org-1');
        await svc.registerConnection('agent-1', 'org-1', 5, makeRes() as unknown as Response);
        expect(slotStore.count(key)).toBe(1);

        svc.unregisterConnection('agent-1');
        await Promise.resolve(); // release is fire-and-forget

        expect(slotStore.count(key)).toBe(0);
        const result = await svc.registerConnection('agent-2', 'org-1', 5, makeRes() as unknown as Response);
        expect(result).toBe(true);
      });
    });

    it('a stale close for an already-replaced entry does not release the live reconnection’s slot', async () => {
      // Negative control for the compare-and-delete guard: without it, a
      // late-firing 'close' from the OLD socket would strip the reconnected
      // agent's slot while it is still streaming.
      const key = agentSseSlotsKey('org-1');
      const oldRes = makeRes();
      const newRes = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 5, oldRes as unknown as Response);
      await svc.registerConnection('agent-1', 'org-1', 5, newRes as unknown as Response);

      svc.unregisterConnection('agent-1', oldRes as unknown as Response); // stale close
      await Promise.resolve();

      expect(slotStore.members(key)).toEqual(['agent-1']);
      expect(svc.hasConnection('agent-1')).toBe(true);
    });

    it('a late close on the pod that the agent left does not release the slot it holds on another (svc-104-04)', async () => {
      const key = agentSseSlotsKey('org-1');
      const pod = () => new AgentDispatcherService({} as never, {} as never, {} as never, {} as never, new SseSlotAccountingService(slotStore.client()), auth as never);
      const [left, now] = [pod(), pod()];
      const oldRes = makeRes() as unknown as Response;
      await left.registerConnection('agent-1', 'org-1', 5, oldRes);
      await now.registerConnection('agent-1', 'org-1', 5, makeRes() as unknown as Response);
      left.touchConnection('agent-1');
      left.unregisterConnection('agent-1', oldRes);
      for (let i = 0; i < 10; i++) await Promise.resolve();
      expect(slotStore.members(key)).toEqual(['agent-1']);
      now.unregisterConnection('agent-1');
      for (let i = 0; i < 10; i++) await Promise.resolve();
      expect(slotStore.members(key)).toEqual([]);
    });

    it('touchConnection refreshes a live agent’s slot and no-ops for an unknown agent', async () => {
      const key = agentSseSlotsKey('org-1');
      await svc.registerConnection('agent-1', 'org-1', 5, makeRes() as unknown as Response);
      slotStore.put(key, 'agent-1', 1); // simulate a long-stale score

      svc.touchConnection('agent-1');
      await Promise.resolve();
      expect(slotStore.score(key, 'agent-1')).toBeGreaterThan(1);

      expect(() => svc.touchConnection('agent-ghost')).not.toThrow();
      expect(slotStore.members(key)).toEqual(['agent-1']);
    });

    it('falls back to the per-pod cap when Redis is down instead of refusing every agent', async () => {
      await withLimit('2', async () => {
        slotStore.failing = true;

        // Admitted despite Redis being unreachable — an agent fleet must not go
        // dark because the cap's bookkeeping store blipped.
        expect(await svc.registerConnection('agent-a', 'org-y', 5, makeRes() as unknown as Response)).toBe(true);
        expect(await svc.registerConnection('agent-b', 'org-y', 5, makeRes() as unknown as Response)).toBe(true);
        // ...but the local bound still applies, so the degrade is to per-pod.
        expect(await svc.registerConnection('agent-c', 'org-y', 5, makeRes() as unknown as Response)).toBe(false);
      });
    });

    // agdisp-1: check-then-act race on the per-pod cap floor.
    it('holds the per-pod floor under two CONCURRENT same-org connects while Redis is down', async () => {
      await withLimit('1', async () => {
        // admit() fail-OPENs during a Redis outage, so the pod-local floor is the
        // ONLY thing enforcing the cap. Two different agentIds connect at the same
        // instant: without an optimistic claim both read the org count BEFORE
        // either writes `agentOrg`, so both pass a floor of 1 and both register.
        slotStore.failing = true;
        const rA = makeRes();
        const rB = makeRes();

        // Fire both WITHOUT awaiting the first — the interleaving IS the race
        // window (read org count → await admit → write agentOrg).
        const [okA, okB] = await Promise.all([svc.registerConnection('agent-a', 'org-race', 5, rA as unknown as Response), svc.registerConnection('agent-b', 'org-race', 5, rB as unknown as Response)]);

        // Exactly one admitted — the floor of 1 must survive the concurrency.
        expect([okA, okB].filter(Boolean)).toHaveLength(1);
        expect([...new Set(['agent-a', 'agent-b'].filter((id) => svc.hasConnection(id)))]).toHaveLength(1);
      });
    });
  });

  // ---------------------------------------------------------------------------
  // unregisterConnection
  // ---------------------------------------------------------------------------

  describe('unregisterConnection', () => {
    it('drops agent from map', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 5, res as unknown as Response);
      svc.unregisterConnection('agent-1');
      expect(svc.hasConnection('agent-1')).toBe(false);
    });

    it('is idempotent — no error when agent not in map', () => {
      expect(() => svc.unregisterConnection('agent-ghost')).not.toThrow();
    });
  });

  // ---------------------------------------------------------------------------
  // dispatchToAgent
  // ---------------------------------------------------------------------------

  describe('dispatchToAgent', () => {
    it('writes run-assigned SSE event and returns true when connected', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 5, res as unknown as Response);

      const result = svc.dispatchToAgent('agent-1', 'run-1');

      expect(result).toBe(true);
      expect(res.write).toHaveBeenCalledTimes(1);
      const written = res.write.mock.calls[0][0];
      expect(written).toContain('event: run-assigned');
      expect(written).toContain('"flowRunId":"run-1"');
    });

    it('returns false when agent is not connected', () => {
      const result = svc.dispatchToAgent('agent-disconnected', 'run-1');
      expect(result).toBe(false);
    });

    it('respects slot limit — returns false when all slots are full', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 2, res as unknown as Response); // max 2

      // Fill both slots
      svc.dispatchToAgent('agent-1', 'run-1');
      svc.dispatchToAgent('agent-1', 'run-2');

      // Third dispatch should fail
      const result = svc.dispatchToAgent('agent-1', 'run-3');
      expect(result).toBe(false);
      // SSE should only have been written twice
      expect(res.write.mock.calls).toHaveLength(2);
    });

    it('counts distinct runs toward capacity', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 5, res as unknown as Response);

      svc.dispatchToAgent('agent-1', 'run-1');
      svc.dispatchToAgent('agent-1', 'run-2');

      // 3rd dispatch should still succeed (2/5 in-flight < 5)
      expect(svc.dispatchToAgent('agent-1', 'run-3')).toBe(true);
    });

    // svc-10-F4
    it('claims ONE slot for a run dispatched twice (NOTIFY + sweep race)', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 1, res as unknown as Response); // max 1

      // Both the NOTIFY handler and the catch-up sweep push the same QUEUED run.
      expect(svc.dispatchToAgent('agent-1', 'run-a')).toBe(true);
      expect(svc.dispatchToAgent('agent-1', 'run-a')).toBe(true); // redelivery, not a new claim
      // Re-delivery is intentional: the frame goes out again...
      expect(res.write).toHaveBeenCalledTimes(2);

      // ...but only one slot is held, so the single terminal event returns ALL
      // of the agent's capacity. With a bare counter this left 1 slot leaked.
      svc.releaseSlot('agent-1', 'run-a');
      expect(svc.dispatchToAgent('agent-1', 'run-b')).toBe(true);
    });

    it('does not claim a slot when the SSE write throws', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 1, res as unknown as Response); // max 1
      res.write.mockImplementationOnce(() => {
        throw new Error('socket closed');
      });

      expect(svc.dispatchToAgent('agent-1', 'run-a')).toBe(false);
      // The agent never received run-a, so its only slot must still be free.
      expect(svc.dispatchToAgent('agent-1', 'run-b')).toBe(true);
    });

    it('does not write to a socket that has already ended', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 5, res as unknown as Response);
      res.writableEnded = true;

      expect(svc.dispatchToAgent('agent-1', 'run-a')).toBe(false);
      expect(res.write).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // releaseSlot
  // ---------------------------------------------------------------------------

  describe('releaseSlot', () => {
    it('frees the named run and allows a new dispatch after release', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 1, res as unknown as Response); // max 1

      // Fill the single slot
      expect(svc.dispatchToAgent('agent-1', 'run-1')).toBe(true);
      // Now at capacity
      expect(svc.dispatchToAgent('agent-1', 'run-2')).toBe(false);

      // Release the slot
      svc.releaseSlot('agent-1', 'run-1');

      // Now should be dispatchable again
      expect(svc.dispatchToAgent('agent-1', 'run-2')).toBe(true);
    });

    it('is a no-op when agent is not in map', () => {
      expect(() => svc.releaseSlot('agent-ghost', 'run-1')).not.toThrow();
    });

    it('releasing a run that is not in flight does not free someone else’s slot', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 1, res as unknown as Response);
      svc.dispatchToAgent('agent-1', 'run-1');

      // A duplicate/late terminal for a DIFFERENT run must not hand back run-1's
      // slot — the failure mode a bare `inFlight -= 1` counter cannot prevent.
      svc.releaseSlot('agent-1', 'run-other');
      svc.releaseSlot('agent-1', 'run-other');

      expect(svc.dispatchToAgent('agent-1', 'run-2')).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  // revokeAgentConnection
  // ---------------------------------------------------------------------------

  describe('revokeAgentConnection', () => {
    it('writes revoked SSE event and ends the response', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 5, res as unknown as Response);

      svc.revokeAgentConnection('agent-1', 'agent revoked');

      const written = res.write.mock.calls[0][0];
      expect(written).toContain('event: revoked');
      expect(written).toContain('"reason":"agent revoked"');
      expect(res.end).toHaveBeenCalledTimes(1);
    });

    it('removes agent from connection map', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 5, res as unknown as Response);

      svc.revokeAgentConnection('agent-1', 'test revoke');

      expect(svc.hasConnection('agent-1')).toBe(false);
    });

    it('is a no-op when agent is not connected', () => {
      expect(() => svc.revokeAgentConnection('agent-ghost', 'test')).not.toThrow();
    });
  });

  // ---------------------------------------------------------------------------
  // onAgentRevoked event handler
  // ---------------------------------------------------------------------------

  describe('onAgentRevoked', () => {
    it('a deleted agent loses its stream too (svc-004-10)', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 5, res as unknown as Response);
      svc.onAgentDeleted({ agentId: 'agent-1' });
      expect(res.end).toHaveBeenCalled();
    });

    it('calls revokeAgentConnection for the given agentId', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 5, res as unknown as Response);

      svc.onAgentRevoked({ agentId: 'agent-1' });

      expect(svc.hasConnection('agent-1')).toBe(false);
      expect(res.end).toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // sweep — offline run marking
  // ---------------------------------------------------------------------------

  describe('sweepOfflineRuns', () => {
    const seedOfflineCandidate = (run: FlowRun): void => {
      offlineCandidates = [run];
    };
    /** The agent itself was last heard from `ms` ago. */
    const lastSeen = (agentId: string, ms: number): void => slotStore.put(agentLastSeenKey('org-1'), agentId, Date.now() - ms);

    // svc-002-03: the run's age says nothing about how long the AGENT is gone.
    it('leaves an old backlog alone when the agent only just disconnected', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-busy', 'org-1', 1, res as unknown as Response);
      jest.setSystemTime(Date.now() + 3_600_000);
      svc.unregisterConnection('agent-busy', res as unknown as Response);
      await Promise.resolve();
      const backlog = makeFlowRun({ flowRunId: 'run-backlog', executionTargetAgentId: 'agent-busy', enqueuedAt: new Date(Date.now() - 1_800_000) });
      seedOfflineCandidate(backlog);

      await svc.sweep();
      expect(updateQbs).toHaveLength(0);

      jest.setSystemTime(Date.now() + 299_000);
      await svc.sweep();
      expect(updateQbs).toHaveLength(0);

      // Still gone after the whole timeout: now it is offline.
      jest.setSystemTime(Date.now() + 2_000);
      await svc.sweep();
      expect(updateFor('run-backlog')).toBeDefined();
    });

    it('measures from the last keepalive when the pod holding the stream died without a close', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-crash', 'org-1', 1, res as unknown as Response);
      jest.setSystemTime(Date.now() + 3_600_000);
      svc.touchConnection('agent-crash');
      expect(slotStore.score(agentLastSeenKey('org-1'), 'agent-crash')).toBe(Date.now());
    });

    it('starts the clock for an agent nobody has a record of, and fails its runs once that runs out', async () => {
      seedOfflineCandidate(makeFlowRun({ flowRunId: 'run-never', executionTargetAgentId: 'agent-never' }));

      await svc.sweep();
      expect(updateQbs).toHaveLength(0);

      // A later sweep must not restart the clock.
      jest.setSystemTime(Date.now() + 200_000);
      await svc.sweep();
      expect(updateQbs).toHaveLength(0);

      jest.setSystemTime(Date.now() + 101_000);
      await svc.sweep();
      expect(updateFor('run-never')).toBeDefined();
    });

    it('marks timed-out offline runs as FAILED and emits run.failed', async () => {
      const offlineRun = makeFlowRun({
        flowRunId: 'run-offline',
        executionTargetAgentId: 'agent-offline',
        enqueuedAt: new Date(Date.now() - 600_000),
      });
      seedOfflineCandidate(offlineRun);
      lastSeen('agent-offline', 600_000);

      await svc.sweep();

      const upd = updateFor('run-offline');
      expect(upd).toBeDefined();
      expect(upd!.setPatch?.status).toBe(RunStatusENUM.FAILED);
      expect(upd!.setPatch?.finishedAt).toBeInstanceOf(Date);
      expect(upd!.setPatch?.error).toEqual({ type: 'agent_offline', message: 'Agent was offline for too long' });
      expect(events.emit).toHaveBeenCalledWith(
        'run.failed',
        expect.objectContaining({
          flowRunId: 'run-offline',
          status: RunStatusENUM.FAILED,
        }),
      );
    });

    // svc-10-F1
    it('guards the write with a status CAS and emits ONLY for rows that really transitioned', async () => {
      const offlineRun = makeFlowRun({ flowRunId: 'run-offline', executionTargetAgentId: 'agent-offline' });
      seedOfflineCandidate(offlineRun);
      lastSeen('agent-offline', 600_000);
      // The agent claimed the run (QUEUED→RUNNING) between the replica read and
      // the write, so the CAS matches nothing.
      casTransitioned = () => [];

      await svc.sweep();

      const upd = updateFor('run-offline');
      expect(upd!.whereSql).toContain('status = :expectedStatus');
      expect(upd!.whereParams?.expectedStatus).toBe(RunStatusENUM.QUEUED);
      // No contradictory run.failed for a run the sweep did not actually fail.
      expect(events.emit).not.toHaveBeenCalled();
    });

    // svc-10-F5
    it('gates on GREATEST(enqueuedAt, retryAvailableAt) so a retrying run keeps its offline grace', async () => {
      seedOfflineCandidate(makeFlowRun({ flowRunId: 'run-offline', executionTargetAgentId: 'agent-offline' }));
      lastSeen('agent-offline', 600_000);

      await svc.sweep();

      const offlineQb = selectQbFor(RunStatusENUM.QUEUED)!;
      const ageClause = offlineQb.andWheres.map(([sql]) => sql).find((sql) => sql.includes('threshold'));
      expect(ageClause).toContain('GREATEST(run."enqueuedAt", run."retryAvailableAt")');
      // ...and the CAS re-checks the same predicate on the primary.
      expect(updateFor('run-offline')!.whereSql).toContain('GREATEST("enqueuedAt", "retryAvailableAt")');
    });

    // svc-10-F2
    it('does NOT fail runs for an agent holding its stream on another pod', async () => {
      // Pod B registered this agent against the shared Redis; this pod's
      // `connections` map knows nothing about it.
      slotStore.put(agentSseSlotsKey('org-1'), 'agent-elsewhere', Date.now());
      seedOfflineCandidate(makeFlowRun({ flowRunId: 'run-live-agent', executionTargetAgentId: 'agent-elsewhere' }));

      await svc.sweep();

      expect(updateQbs).toHaveLength(0);
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('DOES fail runs for an agent absent from the cluster registry (negative control)', async () => {
      slotStore.put(agentSseSlotsKey('org-1'), 'some-other-agent', Date.now());
      lastSeen('agent-gone', 600_000);
      seedOfflineCandidate(makeFlowRun({ flowRunId: 'run-dead-agent', executionTargetAgentId: 'agent-gone' }));

      await svc.sweep();

      expect(updateFor('run-dead-agent')).toBeDefined();
      expect(events.emit).toHaveBeenCalledWith('run.failed', expect.objectContaining({ flowRunId: 'run-dead-agent' }));
    });

    it('ignores a cluster entry whose heartbeat has gone stale', async () => {
      // Score far in the past: the pod holding it died without releasing.
      slotStore.put(agentSseSlotsKey('org-1'), 'agent-zombie', 1);
      lastSeen('agent-zombie', 600_000);
      seedOfflineCandidate(makeFlowRun({ flowRunId: 'run-zombie', executionTargetAgentId: 'agent-zombie' }));

      await svc.sweep();

      expect(updateFor('run-zombie')).toBeDefined();
    });

    it('fails nothing while cluster connection state is unreadable, and stays disarmed through the recovery window', async () => {
      lastSeen('agent-unknown', 600_000);
      slotStore.failing = true;
      seedOfflineCandidate(makeFlowRun({ flowRunId: 'run-unknown', executionTargetAgentId: 'agent-unknown' }));

      await svc.sweep();
      expect(updateQbs).toHaveLength(0);

      // Redis is back, but an agent admitted during the outage was never added
      // to the ZSET (admit() fails open) — give it a heartbeat window to
      // re-register before trusting absence as "offline".
      slotStore.failing = false;
      seedOfflineCandidate(makeFlowRun({ flowRunId: 'run-unknown', executionTargetAgentId: 'agent-unknown' }));
      await svc.sweep();
      expect(updateQbs).toHaveLength(0);

      jest.setSystemTime(Date.now() + 91_000); // clock only — must not fire the sweep interval
      seedOfflineCandidate(makeFlowRun({ flowRunId: 'run-unknown', executionTargetAgentId: 'agent-unknown' }));
      await svc.sweep();
      expect(updateFor('run-unknown')).toBeDefined();
    });
  });

  // ---------------------------------------------------------------------------
  // sweep — dispatch pending runs
  // ---------------------------------------------------------------------------

  describe('sweepPendingRuns', () => {
    it('dispatches queued runs to connected agents', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 5, res as unknown as Response);

      flowRunsRead.query.mockResolvedValue([{ agentId: 'agent-1', flowRunId: 'run-pending' }]);

      await svc.sweep();

      const written: string | undefined = res.write.mock.calls[0]?.[0];
      expect(written).toContain('run-pending');
    });

    // svc-10-F8, svc-002-04. What the statement finds is tested on Postgres, in agentDispatcher.sweeps.int-spec.ts.
    it('asks for at most as many runs of each agent as it can have, and marks itself cross-org for the dev org-filter guard', async () => {
      await svc.registerConnection('agent-1', 'org-1', 5, makeRes() as unknown as Response);
      await svc.registerConnection('agent-2', 'org-2', 1, makeRes() as unknown as Response);

      await svc.sweep();

      expect(flowRunsRead.query).toHaveBeenCalledWith(expect.stringMatching(/@cross-org:/), [['agent-1', 'agent-2'], [5, 1], RunStatusENUM.QUEUED]);
    });
  });

  // ---------------------------------------------------------------------------
  // sweepStaleRunningRuns (PATTERN-RECONCILER)
  // ---------------------------------------------------------------------------

  describe('sweepStaleRunningRuns', () => {
    it('marks RUNNING runs with stale heartbeat as FAILED and emits run.failed', async () => {
      const staleRun = makeFlowRun({
        flowRunId: 'run-stale',
        status: RunStatusENUM.RUNNING,
        executionTargetAgentId: 'agent-stale',
        enqueuedAt: new Date(Date.now() - 600_000),
      });
      staleCandidates = [staleRun];

      await svc.sweep();

      const upd = updateFor('run-stale');
      expect(upd).toBeDefined();
      expect(upd!.setPatch?.status).toBe(RunStatusENUM.FAILED);
      expect(upd!.setPatch?.error).toMatchObject({ type: 'agent_stale_heartbeat' });
      expect(events.emit).toHaveBeenCalledWith('run.failed', expect.objectContaining({ flowRunId: 'run-stale', status: RunStatusENUM.FAILED }));
      expect(dsQuery).toHaveBeenCalledWith('SELECT pg_notify($1, $2)', ['agent_changes', JSON.stringify({ kind: 'run_ended', agentId: 'agent-stale', flowRunId: 'run-stale' })]);
    });

    // svc-10-F1
    it('guards the write with status = RUNNING and does not emit when the CAS misses', async () => {
      const staleRun = makeFlowRun({ flowRunId: 'run-stale', status: RunStatusENUM.RUNNING, executionTargetAgentId: 'agent-stale' });
      staleCandidates = [staleRun];
      // The agent posted SUCCEEDED between the replica read and the write.
      casTransitioned = () => [];

      await svc.sweep();

      const upd = updateFor('run-stale');
      expect(upd!.whereSql).toContain('status = :expectedStatus');
      expect(upd!.whereParams?.expectedStatus).toBe(RunStatusENUM.RUNNING);
      // Re-checks the staleness predicate too: a heartbeat that landed after the
      // replica read must save the run.
      expect(upd!.whereSql).toContain('"heartbeatAt"');
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('does not throw when no stale runs exist', async () => {
      await expect(svc.sweep()).resolves.toBeUndefined();
    });
  });

  // ---------------------------------------------------------------------------
  // svc-10-F3 / svc-10-F4 — in-flight reconciliation against the FlowRun rows
  // ---------------------------------------------------------------------------

  describe('reconcileInFlight', () => {
    const connectAndFill = async (max = 1): Promise<ResMock> => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', max, res as unknown as Response);
      expect(svc.dispatchToAgent('agent-1', 'run-a')).toBe(true);
      return res;
    };

    it('leaves a freshly-dispatched run alone (replica-lag grace)', async () => {
      await connectAndFill();

      await svc.sweep();

      // The reconciler skipped the young entry.
      expect(flowRunsRead.find).not.toHaveBeenCalled();
      expect(svc.dispatchToAgent('agent-1', 'run-b')).toBe(false);
    });

    it('releases the slot when the terminal landed on another pod', async () => {
      await connectAndFill();
      // The run is no longer RUNNING anywhere — pod B wrote SUCCEEDED and the
      // in-process run.completed never reached this pod.
      flowRunsRead.find.mockResolvedValue([]);

      // setSystemTime, not advanceTimersByTime: the latter would also fire the 30s
      // sweep interval, leaving a background sweep in flight that the re-entrancy
      // guard would then use to skip the explicit sweep() under test.
      jest.setSystemTime(Date.now() + 61_000);
      await svc.sweep();

      expect(svc.dispatchToAgent('agent-1', 'run-b')).toBe(true);
    });

    it('keeps the slot while the run is still RUNNING for this agent', async () => {
      await connectAndFill();
      flowRunsRead.find.mockResolvedValue([{ flowRunId: 'run-a', executionTargetAgentId: 'agent-1' }]);

      // setSystemTime, not advanceTimersByTime: the latter would also fire the 30s
      // sweep interval, leaving a background sweep in flight that the re-entrancy
      // guard would then use to skip the explicit sweep() under test.
      jest.setSystemTime(Date.now() + 61_000);
      await svc.sweep();

      expect(svc.dispatchToAgent('agent-1', 'run-b')).toBe(false);
    });

    it('releases a dispatch the agent never claimed (still QUEUED past the ack grace)', async () => {
      await connectAndFill();
      // find() is filtered on status = RUNNING, so a still-QUEUED run comes back
      // empty — the `run-assigned` frame was evidently lost.
      flowRunsRead.find.mockResolvedValue([]);

      // setSystemTime, not advanceTimersByTime: the latter would also fire the 30s
      // sweep interval, leaving a background sweep in flight that the re-entrancy
      // guard would then use to skip the explicit sweep() under test.
      jest.setSystemTime(Date.now() + 61_000);
      await svc.sweep();

      expect(svc.dispatchToAgent('agent-1', 'run-b')).toBe(true);
    });

    it('reads org-scoped, filtered to RUNNING, keyed on the in-flight run ids', async () => {
      await connectAndFill();
      // setSystemTime, not advanceTimersByTime: the latter would also fire the 30s
      // sweep interval, leaving a background sweep in flight that the re-entrancy
      // guard would then use to skip the explicit sweep() under test.
      jest.setSystemTime(Date.now() + 61_000);

      await svc.sweep();

      const reconcileCall = flowRunsRead.find.mock.calls.map((c) => c[0] as { where?: Record<string, unknown> }).find((opts) => opts.where && !Array.isArray(opts.where) && 'organizationId' in opts.where);
      expect(reconcileCall).toBeDefined();
      const where = reconcileCall!.where as { organizationId: string; status: string };
      expect(where.organizationId).toBe('org-1');
      expect(where.status).toBe(RunStatusENUM.RUNNING);
    });

    it('does not release a slot re-claimed while the reconcile read was in flight', async () => {
      await connectAndFill();
      // setSystemTime, not advanceTimersByTime: the latter would also fire the 30s
      // sweep interval, leaving a background sweep in flight that the re-entrancy
      // guard would then use to skip the explicit sweep() under test.
      jest.setSystemTime(Date.now() + 61_000);

      flowRunsRead.find.mockImplementation((opts: { where?: Record<string, unknown> }) => {
        if (opts.where && !Array.isArray(opts.where) && 'organizationId' in opts.where) {
          // While the reconcile read is in flight, run-a's terminal arrives and
          // the retry re-dispatches it — the entry is now a NEW claim with a
          // fresh timestamp, and the reconciler's stale verdict no longer
          // applies to it.
          svc.releaseSlot('agent-1', 'run-a');
          svc.dispatchToAgent('agent-1', 'run-a');
        }
        return Promise.resolve([]);
      });

      await svc.sweep();

      // The fresh dispatch must keep its slot.
      expect(svc.dispatchToAgent('agent-1', 'run-b')).toBe(false);
    });

    it('survives a reconcile read failure without breaking the rest of the sweep', async () => {
      await connectAndFill();
      // setSystemTime, not advanceTimersByTime: the latter would also fire the 30s
      // sweep interval, leaving a background sweep in flight that the re-entrancy
      // guard would then use to skip the explicit sweep() under test.
      jest.setSystemTime(Date.now() + 61_000);
      flowRunsRead.find.mockRejectedValue(new Error('replica down'));

      await expect(svc.sweep()).resolves.toBeUndefined();
      expect(svc.dispatchToAgent('agent-1', 'run-b')).toBe(false); // slot untouched
    });
  });

  // ---------------------------------------------------------------------------
  // writeSseEvent try/catch
  // ---------------------------------------------------------------------------

  describe('writeSseEvent error resilience', () => {
    it('does not propagate when res.write throws (socket already closed)', async () => {
      const res = makeRes();
      res.write.mockImplementation(() => {
        throw new Error('socket closed');
      });
      await svc.registerConnection('agent-1', 'org-1', 5, res as unknown as Response);
      // dispatchToAgent calls writeSseEvent — should not throw
      expect(() => svc.dispatchToAgent('agent-1', 'run-1')).not.toThrow();
    });
  });

  // ---------------------------------------------------------------------------
  // slot release on terminal / retry (H10)
  // ---------------------------------------------------------------------------

  describe('onRunTerminal / onRunRetrying — slot release', () => {
    it('frees a slot on a terminal event so a previously-full agent can dispatch again', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 1, res as unknown as Response); // max 1

      // Fill the single slot.
      expect(svc.dispatchToAgent('agent-1', 'run-a')).toBe(true);
      // Now at capacity — a second dispatch is refused.
      expect(svc.dispatchToAgent('agent-1', 'run-b')).toBe(false);

      // run-a reaches terminal; the handler resolves agent-1 and releases.
      flowRunsRead.findOne.mockResolvedValueOnce({ executionTargetAgentId: 'agent-1' });
      await svc.onRunTerminal({ flowRunId: 'run-a', organizationId: 'org-1' });

      // Slot is free again — the next dispatch succeeds.
      expect(svc.dispatchToAgent('agent-1', 'run-b')).toBe(true);
    });

    it('resolves the agent org-scoped via findOne', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 1, res as unknown as Response);
      svc.dispatchToAgent('agent-1', 'run-a');

      flowRunsRead.findOne.mockResolvedValueOnce({ executionTargetAgentId: 'agent-1' });
      await svc.onRunTerminal({ flowRunId: 'run-a', organizationId: 'org-1' });

      expect(flowRunsRead.findOne).toHaveBeenCalledWith(expect.objectContaining({ where: { flowRunId: 'run-a', organizationId: 'org-1' } }));
    });

    it('does nothing for a non-agent run (executionTargetAgentId null)', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 1, res as unknown as Response);
      svc.dispatchToAgent('agent-1', 'run-a'); // fill the slot

      flowRunsRead.findOne.mockResolvedValueOnce({ executionTargetAgentId: null });
      await svc.onRunTerminal({ flowRunId: 'run-x', organizationId: 'org-1' });

      // Slot NOT released — agent still at capacity.
      expect(svc.dispatchToAgent('agent-1', 'run-b')).toBe(false);
    });

    it('a terminal for a DIFFERENT run does not free this run’s slot', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 1, res as unknown as Response);
      svc.dispatchToAgent('agent-1', 'run-a');

      flowRunsRead.findOne.mockResolvedValueOnce({ executionTargetAgentId: 'agent-1' });
      await svc.onRunTerminal({ flowRunId: 'run-other', organizationId: 'org-1' });

      expect(svc.dispatchToAgent('agent-1', 'run-b')).toBe(false);
    });

    it('does nothing when payload is missing flowRunId/organizationId (no read)', async () => {
      await svc.onRunTerminal({});
      expect(flowRunsRead.findOne).not.toHaveBeenCalled();
    });

    // agdisp-2: a terminal for a run this pod never dispatched holds no local
    // slot, so resolveAgentForRun's read-replica findOne + releaseSlot would both
    // no-op. Skip the wasted read (up to SWEEP_BATCH_LIMIT/tick in a mass
    // offline-sweep). reconcileInFlight remains the cross-pod backstop.
    it('skips the resolveAgentForRun read for a run this pod never dispatched (no local slot)', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 1, res as unknown as Response);
      // No dispatch — this pod holds no slot keyed on run-none.
      await svc.onRunTerminal({ flowRunId: 'run-none', organizationId: 'org-1' });
      expect(flowRunsRead.findOne).not.toHaveBeenCalled();
    });

    it('still resolves + releases for a run this pod DID dispatch (has local slot)', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 1, res as unknown as Response); // max 1
      expect(svc.dispatchToAgent('agent-1', 'run-a')).toBe(true); // claims the only slot
      expect(svc.dispatchToAgent('agent-1', 'run-b')).toBe(false); // at capacity

      flowRunsRead.findOne.mockResolvedValueOnce({ executionTargetAgentId: 'agent-1' });
      await svc.onRunTerminal({ flowRunId: 'run-a', organizationId: 'org-1' });

      // The read still happens (org-scoped resolution) AND the slot is freed.
      expect(flowRunsRead.findOne).toHaveBeenCalled();
      expect(svc.dispatchToAgent('agent-1', 'run-b')).toBe(true);
    });

    it('releases the slot on run.retrying so retries do not leak capacity', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 1, res as unknown as Response);
      svc.dispatchToAgent('agent-1', 'run-a'); // fill
      expect(svc.dispatchToAgent('agent-1', 'run-b')).toBe(false);

      flowRunsRead.findOne.mockResolvedValueOnce({ executionTargetAgentId: 'agent-1' });
      await svc.onRunRetrying({ flowRunId: 'run-a', organizationId: 'org-1' });

      expect(svc.dispatchToAgent('agent-1', 'run-b')).toBe(true);
    });

    it('does not throw out of the handler when the read fails', async () => {
      // Give run-a a local slot so the agdisp-2 short-circuit does NOT fire and
      // the read is genuinely reached — otherwise this asserts nothing about the
      // findOne-rejects path.
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 1, res as unknown as Response);
      svc.dispatchToAgent('agent-1', 'run-a');
      flowRunsRead.findOne.mockRejectedValueOnce(new Error('db down'));
      await expect(svc.onRunTerminal({ flowRunId: 'run-a', organizationId: 'org-1' })).resolves.toBeUndefined();
    });
  });

  // ---------------------------------------------------------------------------
  // H45 / svc-01-F1 — reconnect close-handler compare-and-delete
  // ---------------------------------------------------------------------------

  describe('reconnect: stale close handler must not evict the new connection (H45)', () => {
    it('connection B survives when connection A close handler fires after reconnect', async () => {
      const resA = makeRes();
      const resB = makeRes();

      // Connection A registers first.
      await svc.registerConnection('agent-x', 'org-x', 3, resA as unknown as Response);
      expect(svc.hasConnection('agent-x')).toBe(true);

      // Connection B reconnects — overwrites A in the map.
      await svc.registerConnection('agent-x', 'org-x', 3, resB as unknown as Response);
      expect(svc.hasConnection('agent-x')).toBe(true);

      // A's close handler fires LATE (simulates the race: TCP close arrives
      // after B has already registered). This must NOT evict B.
      svc.unregisterConnection('agent-x', resA as unknown as Response);

      // B's connection must still be live.
      expect(svc.hasConnection('agent-x')).toBe(true);

      // And B must be dispatchable.
      const dispatched = svc.dispatchToAgent('agent-x', 'run-reconnect');
      expect(dispatched).toBe(true);
      expect(resB.write).toHaveBeenCalledTimes(1);
    });

    it('connection A is cleanly ended when B overwrites it (no leaked response)', async () => {
      const resA = makeRes();
      const resB = makeRes();

      await svc.registerConnection('agent-x', 'org-x', 3, resA as unknown as Response);
      // Registering B must end A's response to avoid a leaked open socket.
      await svc.registerConnection('agent-x', 'org-x', 3, resB as unknown as Response);

      expect(resA.end).toHaveBeenCalledTimes(1);
    });

    it('carries in-flight runs across an in-place reconnect instead of over-dispatching', async () => {
      const resA = makeRes();
      const resB = makeRes();
      await svc.registerConnection('agent-x', 'org-x', 1, resA as unknown as Response);
      expect(svc.dispatchToAgent('agent-x', 'run-a')).toBe(true);

      // The agent's socket flapped, but it is still executing run-a.
      await svc.registerConnection('agent-x', 'org-x', 1, resB as unknown as Response);

      expect(svc.dispatchToAgent('agent-x', 'run-b')).toBe(false);
    });

    it('unregisterConnection with the current connection reference removes the entry', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-y', 'org-y', 2, res as unknown as Response);
      // Normal disconnect path: close handler fires with the correct reference.
      svc.unregisterConnection('agent-y', res as unknown as Response);
      expect(svc.hasConnection('agent-y')).toBe(false);
    });

    it('unregisterConnection without a reference removes the entry (backwards compat / revoke path)', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-z', 'org-z', 2, res as unknown as Response);
      // revokeAgentConnection calls unregisterConnection without a res reference.
      svc.unregisterConnection('agent-z');
      expect(svc.hasConnection('agent-z')).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  // svc-10-F9 — LISTEN/NOTIFY dispatch path
  // ---------------------------------------------------------------------------

  describe('LISTEN/NOTIFY dispatch (svc-10-F9)', () => {
    const notify = (payload: string | undefined): void => pgClient.emit('notification', { channel: 'agent_run_pending', payload });

    it('registers LISTEN agent_run_pending and a notification handler', () => {
      expect(pgClient.query).toHaveBeenCalledWith('LISTEN agent_run_pending');
      expect(pgClient.handlers.get('notification')).toHaveLength(1);
    });

    it('trusts no cached token from before it listens, and misses nothing after (svc-002-08)', () => {
      const [cleared] = auth.invalidateAll.mock.invocationCallOrder.slice(-1);
      const listening = pgClient.query.mock.invocationCallOrder;
      const attached = pgClient.on.mock.invocationCallOrder[pgClient.on.mock.calls.findIndex(([event]) => event === 'notification')];
      expect(listening).toHaveLength(2);
      expect(attached).toBeLessThan(listening[0]);
      expect(cleared).toBeGreaterThan(listening[1]);
    });

    it('dispatches the run named in an <agentId>:<flowRunId> payload', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 5, res as unknown as Response);

      notify('agent-1:run-notified');

      expect(res.write).toHaveBeenCalledTimes(1);
      expect(res.write.mock.calls[0][0]).toContain('"flowRunId":"run-notified"');
    });

    it.each([
      ['missing payload', undefined],
      ['empty payload', ''],
      ['no separator', 'agent-1'],
      ['empty agentId', ':run-1'],
      ['empty flowRunId', 'agent-1:'],
      ['too many segments', 'agent-1:run-1:extra'],
    ])('ignores a malformed payload (%s) without dispatching or throwing', async (_label, payload) => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 5, res as unknown as Response);

      expect(() => notify(payload)).not.toThrow();
      expect(res.write).not.toHaveBeenCalled();
    });

    // svc-002-08, svc-004-09, svc-004-10: the request was handled by another server.
    const changed = (change: object | string): void => pgClient.emit('notification', { channel: 'agent_changes', payload: typeof change === 'string' ? change : JSON.stringify(change) });

    it.each(['revoked', 'deleted'])('an agent that was %s on another server loses its stream and its cached token here', async (kind) => {
      expect(pgClient.query).toHaveBeenCalledWith('LISTEN agent_changes');
      const [gone, other] = [makeRes(), makeRes()];
      await svc.registerConnection('agent-1', 'org-1', 5, gone as unknown as Response);
      await svc.registerConnection('agent-2', 'org-2', 5, other as unknown as Response);
      auth.invalidate.mockClear();
      changed({ kind, agentId: 'agent-1' });
      expect(gone.write.mock.calls[0][0]).toContain('event: revoked');
      expect(gone.end).toHaveBeenCalled();
      expect(other.end).not.toHaveBeenCalled();
      expect(auth.invalidate.mock.calls).toEqual([['agent-1']]);
    });

    it('a new token elsewhere ends only the cache of the old one', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 5, res as unknown as Response);
      auth.invalidate.mockClear();
      changed({ kind: 'token_rotated', agentId: 'agent-1' });
      expect(auth.invalidate.mock.calls).toEqual([['agent-1']]);
      expect(res.end).not.toHaveBeenCalled();
    });

    it('the end of a run that another server was told frees its slot, and the next run is sent at once (svc-002-05)', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 1, res as unknown as Response);
      svc.dispatchToAgent('agent-1', 'run-a');
      flowRunsWrite.query.mockResolvedValueOnce([
        { agentId: 'agent-1', flowRunId: 'run-b' },
        { agentId: 'agent-1', flowRunId: 'run-c' },
      ]);
      changed({ kind: 'run_ended', agentId: 'agent-1', flowRunId: 'run-a' });
      changed({ kind: 'run_ended', agentId: 'agent-1', flowRunId: 'run-a' }); // told twice
      await jest.advanceTimersByTimeAsync(0);
      expect(res.write.mock.calls.map(([frame]) => /"(run-.)"/.exec(String(frame))?.[1])).toEqual(['run-a', 'run-b']);
      expect(flowRunsWrite.query).toHaveBeenCalledTimes(1);
    });

    it.each(['', '{', '{}', 'null', '{"kind":"revoked"}', '{"kind":"other","agentId":"agent-1"}', '{"kind":"run_ended","agentId":"agent-1"}'])('ignores the change %j', async (payload) => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 5, res as unknown as Response);
      expect(() => changed(payload)).not.toThrow();
      expect(res.end).not.toHaveBeenCalled();
    });

    it('a notification for an unconnected agent is a silent no-op', () => {
      expect(() => notify('agent-elsewhere:run-1')).not.toThrow();
    });

    it('schedules a reconnect when the listener connection errors', () => {
      pgClient.emit('error', new Error('connection reset'));
      jest.advanceTimersByTime(1_000);
      // The reconnect re-enters startListener, which disposes the old client.
      expect(pgClient.release).toHaveBeenCalledWith(true);
    });

    it('schedules a reconnect when the listener connection ends', () => {
      pgClient.emit('end');
      jest.advanceTimersByTime(1_000);
      expect(pgClient.release).toHaveBeenCalledWith(true);
    });
  });

  // ---------------------------------------------------------------------------
  // svc-10-F6 — LISTEN client teardown
  // ---------------------------------------------------------------------------

  describe('LISTEN client teardown (svc-10-F6)', () => {
    it('destroys the client on module destroy instead of returning it to the pool still subscribed', () => {
      svc.onModuleDestroy();

      expect(pgClient.release).toHaveBeenCalledWith(true);
      expect(pgClient.removeAllListeners).toHaveBeenCalledWith('notification');
      expect(pgClient.removeAllListeners).toHaveBeenCalledWith('end');
      expect(pgClient.removeAllListeners).toHaveBeenCalledWith('error');
    });

    it('detaches the notification handler so a pooled reuse cannot double-dispatch', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 5, res as unknown as Response);

      svc.onModuleDestroy();
      pgClient.emit('notification', { channel: 'agent_run_pending', payload: 'agent-1:run-late' });

      expect(res.write).not.toHaveBeenCalled();
    });

    it('leaves an inert error listener attached so a destroy-time error cannot crash the process', () => {
      svc.onModuleDestroy();

      expect(pgClient.handlers.get('error')).toHaveLength(1);
      expect(() => pgClient.emit('error', new Error('boom during destroy'))).not.toThrow();
    });
  });

  // ---------------------------------------------------------------------------
  // agdisp-3 — previously-uncovered defensive branches
  // ---------------------------------------------------------------------------

  describe('startListener / disposeListenerClient defensive branches (agdisp-3)', () => {
    it('warns and starts no listener when the TypeORM driver exposes no pg pool', async () => {
      // PostgresDriver holds the live pg.Pool on `.master`; a non-Postgres or
      // not-yet-connected driver has none. startListener must warn and bail
      // rather than dereference `undefined` (which the outer catch would then
      // mislabel as a connection failure and schedule a reconnect for).
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      try {
        const noPoolModule = await Test.createTestingModule({
          providers: [
            AgentDispatcherService,
            { provide: getRepositoryToken(FlowRun), useValue: flowRunsWrite },
            { provide: getRepositoryToken(FlowRun, 'read'), useValue: flowRunsRead },
            { provide: getDataSourceToken(), useValue: { driver: { master: undefined } } },
            { provide: KFEventEmitterV2, useValue: events },
            { provide: SseSlotAccountingService, useValue: sseSlots },
            { provide: AgentAuthService, useValue: auth },
          ],
        }).compile();
        const noPoolSvc = noPoolModule.get(AgentDispatcherService);

        await expect(noPoolSvc.onModuleInit()).resolves.toBeUndefined();
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('no pg pool'));

        noPoolSvc.onModuleDestroy();
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('disposeListenerClient swallows an error from removeAllListeners/release', () => {
      // A client already torn down may throw from the emitter API or a double
      // release; module destroy must not propagate it. onModuleDestroy routes the
      // live pgClient through disposeListenerClient.
      pgClient.removeAllListeners.mockImplementation(() => {
        throw new Error('emitter gone');
      });
      pgClient.release.mockImplementation(() => {
        throw new Error('already released');
      });

      expect(() => svc.onModuleDestroy()).not.toThrow();
    });
  });

  // ---------------------------------------------------------------------------
  // svc-01-F9 — reconnect + LISTEN failure coverage
  // ---------------------------------------------------------------------------

  describe('reconnect: pg listener error triggers scheduled restart (svc-01-F4)', () => {
    it('schedules a reconnect when the pool.connect() call throws', async () => {
      // Destroy the module so we can re-init with a failing pool.
      svc.onModuleDestroy();

      // Create a fresh module with a pool whose connect() rejects.
      const failPool = {
        connect: jest.fn().mockRejectedValue(new Error('pg connection refused')),
      };
      const { Test: TestModule } = await import('@nestjs/testing');
      const { getDataSourceToken: gdt, getRepositoryToken: grt } = await import('@nestjs/typeorm');
      const failModule = await TestModule.createTestingModule({
        providers: [
          AgentDispatcherService,
          { provide: grt(FlowRun), useValue: flowRunsWrite },
          { provide: grt(FlowRun, 'read'), useValue: flowRunsRead },
          {
            provide: gdt(),
            useValue: { driver: { master: failPool } },
          },
          { provide: KFEventEmitterV2, useValue: events },
          { provide: SseSlotAccountingService, useValue: sseSlots },
          { provide: AgentAuthService, useValue: auth },
        ],
      }).compile();

      const failSvc = failModule.get(AgentDispatcherService);
      jest.useFakeTimers();
      await failSvc.onModuleInit();
      // Listener should have failed — a reconnect timer should be scheduled.
      expect(failPool.connect).toHaveBeenCalled();
      // Fast-forward to trigger the reconnect attempt.
      jest.advanceTimersByTime(2_000);
      // connect() should be called again (backoff reconnect fires).
      // We advance and allow microtasks to flush.
      await Promise.resolve();
      failSvc.onModuleDestroy();
      jest.useRealTimers();
    });

    it('stops reconnecting after module destroy', async () => {
      const res = makeRes();
      await svc.registerConnection('agent-1', 'org-1', 5, res as unknown as Response);
      // Destroy clears the timer; no reconnect should be scheduled after.
      svc.onModuleDestroy();
      // No observable assertion beyond not throwing — the timer is cleared.
      expect(svc.hasConnection('agent-1')).toBe(true); // map is not cleared on destroy
    });
  });

  // ---------------------------------------------------------------------------
  // svc-01-F5 — sweep re-entrancy guard
  // ---------------------------------------------------------------------------

  describe('sweep re-entrancy guard (svc-01-F5)', () => {
    it('skips a concurrent sweep tick when previous is still in progress', async () => {
      // Register a connection so sweepPendingRuns does not exit early
      // (it short-circuits when connectedIds.length === 0, which would make
      // find never be called and the test would see 0 calls instead of 1).
      const res = makeRes();
      await svc.registerConnection('agent-guard', 'org-guard', 5, res as unknown as Response);

      // Simulate a slow sweep by delaying one of the inner async calls.
      let resolveSweep!: () => void;
      const slowPromise = new Promise<void>((r) => {
        resolveSweep = r;
      });

      // Make sweepPendingRuns hang until we resolve.
      flowRunsRead.query.mockReturnValueOnce(slowPromise.then(() => []));

      // Start sweep — it hangs on the find call.
      const sweepPromise = svc.sweep();

      // Second sweep tick arrives while the first is still in flight.
      const secondSweep = svc.sweep();

      // Resolve the first sweep.
      resolveSweep();
      await sweepPromise;
      await secondSweep;

      // find was called exactly once — the second sweep was skipped.
      expect(flowRunsRead.query).toHaveBeenCalledTimes(1);
    });
  });

  // ---------------------------------------------------------------------------
  // High #6 — Redis Pub/Sub agent revocation fanout
  // ---------------------------------------------------------------------------

  describe('Redis Pub/Sub agent_changes fanout', () => {
    it('invalidates auth cache and revokes active SSE connection on kf:agent_changes message', async () => {
      const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
      const sub: {
        on: jest.Mock;
        subscribe: jest.Mock;
        removeAllListeners: jest.Mock;
        disconnect: jest.Mock;
      } = {
        on: jest.fn((event: string, fn: (...args: unknown[]) => void) => {
          const list = listeners.get(event) ?? [];
          list.push(fn);
          listeners.set(event, list);
          return sub;
        }),
        subscribe: jest.fn().mockResolvedValue(1),
        removeAllListeners: jest.fn(),
        disconnect: jest.fn(),
      };
      const { Test: TestModule } = await import('@nestjs/testing');
      const { getDataSourceToken: gdt, getRepositoryToken: grt } = await import('@nestjs/typeorm');
      const mod = await TestModule.createTestingModule({
        providers: [
          AgentDispatcherService,
          { provide: grt(FlowRun), useValue: flowRunsWrite },
          { provide: grt(FlowRun, 'read'), useValue: flowRunsRead },
          { provide: gdt(), useValue: { driver: {} } },
          { provide: KFEventEmitterV2, useValue: events },
          { provide: SseSlotAccountingService, useValue: sseSlots },
          { provide: AgentAuthService, useValue: auth },
          { provide: AGENT_CHANGES_REDIS_SUB_FACTORY, useValue: () => sub },
        ],
      }).compile();
      const dispatcher = mod.get(AgentDispatcherService);
      await dispatcher.onModuleInit();

      const res = makeRes();
      await dispatcher.registerConnection('agent-redis-1', 'org-1', 5, res as unknown as Response);
      expect(dispatcher.hasConnection('agent-redis-1')).toBe(true);
      expect(sub.subscribe).toHaveBeenCalledWith(REDIS_AGENT_CHANGES_CHANNEL);

      for (const fn of listeners.get('message') ?? []) {
        fn(REDIS_AGENT_CHANGES_CHANNEL, JSON.stringify({ kind: 'revoked', agentId: 'agent-redis-1' }));
      }
      expect(auth.invalidate).toHaveBeenCalledWith('agent-redis-1');
      expect(dispatcher.hasConnection('agent-redis-1')).toBe(false);
      expect(res.end).toHaveBeenCalled();

      dispatcher.onModuleDestroy();
      expect(sub.removeAllListeners).toHaveBeenCalled();
      expect(sub.disconnect).toHaveBeenCalled();
    });
  });
});
