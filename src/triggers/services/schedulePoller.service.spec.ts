import { Flow, Trigger, TriggerKindENUM } from '@kineticflux/shared-dto';
import { DataSource, Repository } from 'typeorm';
import { SchedulerRegistry } from '@nestjs/schedule';
import { RunsEnqueueService } from '../../runs/services/runsEnqueue.service.js';
import { SchedulePollerService } from './schedulePoller.service.js';
import { posIntEnv } from '../../shared/config/posIntEnv.js';

describe('posIntEnv (env clamping for poller limits)', () => {
  it('parses a valid positive integer', () => {
    expect(posIntEnv('50', 200)).toBe(50);
  });
  it('floors a fractional value', () => {
    expect(posIntEnv('50.9', 200)).toBe(50);
  });
  it('falls back on undefined', () => {
    expect(posIntEnv(undefined, 200)).toBe(200);
  });
  it('falls back on a non-numeric value (NaN guard — the bug this closes)', () => {
    expect(posIntEnv('abc', 200)).toBe(200);
  });
  it('falls back on empty string', () => {
    expect(posIntEnv('', 200)).toBe(200);
  });
  it('falls back on zero / negative (below min)', () => {
    expect(posIntEnv('0', 200)).toBe(200);
    expect(posIntEnv('-5', 200)).toBe(200);
  });
});

/**
 * Unit tests for SchedulePollerService.pickDueScheduleTriggers — the cheap
 * UNLOCKED candidate read. Verifies the query-builder predicate shape:
 *   - Only SCHEDULE-kind, enabled triggers are selected.
 *   - The join filters `flow.deletedDate IS NULL` (soft-delete spec §5) AND
 *     `flow.publishedVersionId IS NOT NULL` (only published flows fire).
 *   - Due filter: `nextFireAt IS NOT NULL` + `nextFireAt <= now`, ordered + limited.
 *   - Returns `{ triggerId }` rows.
 *
 * The claim/fire transaction path is covered by the real-PG integration spec
 * (schedulePoller.int-spec.ts).
 */

const TRIGGER_ID = 'tr-44444444-4444-4444-4444-444444444444';

describe('SchedulePollerService.pickDueScheduleTriggers', () => {
  let service: SchedulePollerService;

  // Capture the QueryBuilder call chain so we can assert on the predicate args.
  let capturedJoinCondition: string;
  let capturedWhereKind: string;
  let capturedRawResult: object[];

  const mockQb = {
    comment: jest.fn().mockReturnThis(),
    innerJoin: jest.fn().mockImplementation((_entity: unknown, _alias: string, condition: string) => {
      capturedJoinCondition = condition;
      return mockQb;
    }),
    where: jest.fn().mockImplementation((_condition: string, params: { kind: string }) => {
      capturedWhereKind = params.kind;
      return mockQb;
    }),
    andWhere: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    getRawMany: jest.fn().mockImplementation(() => Promise.resolve(capturedRawResult)),
  };

  const triggersRead = {
    createQueryBuilder: jest.fn().mockReturnValue(mockQb),
  } as unknown as jest.Mocked<Repository<Trigger>>;

  const dataSource = {} as unknown as DataSource;
  const enqueue = {} as unknown as RunsEnqueueService;

  beforeEach(() => {
    capturedJoinCondition = '';
    capturedWhereKind = '';
    capturedRawResult = [];
    jest.clearAllMocks();
    triggersRead.createQueryBuilder = jest.fn().mockReturnValue(mockQb);
    mockQb.innerJoin.mockImplementation((_entity: unknown, _alias: string, condition: string) => {
      capturedJoinCondition = condition;
      return mockQb;
    });
    mockQb.where.mockImplementation((_condition: string, params: { kind: string }) => {
      capturedWhereKind = params.kind;
      return mockQb;
    });
    mockQb.getRawMany.mockImplementation(() => Promise.resolve(capturedRawResult));

    service = new SchedulePollerService(triggersRead, dataSource, enqueue, { addInterval: jest.fn(), deleteInterval: jest.fn() } as unknown as SchedulerRegistry);
  });

  it('marks the candidate read @cross-org so the org-filter guard exempts the tenant-scoped flows join', async () => {
    await service.pickDueScheduleTriggers();

    // The guard's CROSS_ORG_MARKER_RX matches `@cross-org:` in the .comment(...).
    expect(mockQb.comment).toHaveBeenCalledWith(expect.stringContaining('@cross-org:'));
  });

  it('joins flows with deletedDate IS NULL so soft-deleted flows are excluded', async () => {
    await service.pickDueScheduleTriggers();

    expect(capturedJoinCondition).toContain('deletedDate IS NULL');
  });

  it('joins flows with publishedVersionId IS NOT NULL so unpublished flows never fire', async () => {
    await service.pickDueScheduleTriggers();

    expect(capturedJoinCondition).toContain('publishedVersionId IS NOT NULL');
  });

  it('inner-joins the Flow entity (not outer join) so orphan triggers are excluded', async () => {
    await service.pickDueScheduleTriggers();

    expect(mockQb.innerJoin).toHaveBeenCalledWith(Flow, 'flow', expect.stringContaining('deletedDate IS NULL'));
  });

  it('filters by TriggerKindENUM.SCHEDULE', async () => {
    await service.pickDueScheduleTriggers();

    expect(capturedWhereKind).toBe(TriggerKindENUM.SCHEDULE);
  });

  it('filters enabled = true so disabled triggers are skipped', async () => {
    await service.pickDueScheduleTriggers();

    expect(mockQb.andWhere).toHaveBeenCalledWith('trigger.enabled = true');
  });

  it('filters by nextFireAt due-ness (not null + <= now) and bounds the read', async () => {
    await service.pickDueScheduleTriggers();

    expect(mockQb.andWhere).toHaveBeenCalledWith('trigger.nextFireAt IS NOT NULL');
    expect(mockQb.orderBy).toHaveBeenCalledWith('trigger.nextFireAt', 'ASC');
    expect(mockQb.limit).toHaveBeenCalled();

    // The due-time predicate binds a Date `now` parameter.
    const calls = mockQb.andWhere.mock.calls as Array<[string, { now?: unknown }?]>;
    const dueCall = calls.find((call) => call[0] === 'trigger.nextFireAt <= :now');
    expect(dueCall).toBeDefined();
    expect(dueCall?.[1]?.now).toBeInstanceOf(Date);
  });

  it('returns mapped { triggerId } rows from raw query results', async () => {
    capturedRawResult = [{ trigger_triggerId: TRIGGER_ID, trigger_organizationId: 'org-1' }];

    const result = await service.pickDueScheduleTriggers();

    expect(result).toEqual([{ triggerId: TRIGGER_ID, organizationId: 'org-1' }]);
  });

  it('returns empty array when no due triggers exist', async () => {
    capturedRawResult = [];

    const result = await service.pickDueScheduleTriggers();

    expect(result).toEqual([]);
  });
});

describe('SchedulePollerService poller registration', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  it('registers a repeating interval on init and clears it on destroy', () => {
    const addInterval = jest.fn();
    const deleteInterval = jest.fn();
    const scheduler = { addInterval, deleteInterval } as unknown as SchedulerRegistry;
    const svc = new SchedulePollerService({} as unknown as Repository<Trigger>, {} as unknown as DataSource, {} as unknown as RunsEnqueueService, scheduler);

    svc.onModuleInit();
    expect(addInterval).toHaveBeenCalledWith('schedule-poller', expect.anything());

    svc.onModuleDestroy();
    expect(deleteInterval).toHaveBeenCalledWith('schedule-poller');
  });

  it('fires runOnce on the configured interval (default 10s)', () => {
    const scheduler = { addInterval: jest.fn(), deleteInterval: jest.fn() } as unknown as SchedulerRegistry;
    const svc = new SchedulePollerService({} as unknown as Repository<Trigger>, {} as unknown as DataSource, {} as unknown as RunsEnqueueService, scheduler);
    const runOnce = jest.spyOn(svc, 'runOnce').mockResolvedValue(undefined);
    svc.onModuleInit();
    expect(runOnce).not.toHaveBeenCalled();
    jest.advanceTimersByTime(10_000);
    expect(runOnce).toHaveBeenCalledTimes(1);
    svc.onModuleDestroy();
  });
});

describe('SchedulePollerService.runOnce', () => {
  type CreditBlock = Awaited<ReturnType<RunsEnqueueService['creditBlockReason']>>;
  const NOW = new Date('2026-12-21T12:00:00Z');
  const DUE = new Date('2026-12-21T11:59:59Z');

  function build(due: Array<{ triggerId: string; organizationId: string; flowId: string }>) {
    const order: string[] = [];
    const getRawMany = jest.fn().mockResolvedValue(due.map((d) => ({ trigger_triggerId: d.triggerId, trigger_organizationId: d.organizationId, trigger_flowId: d.flowId })));
    const qb: Record<string, jest.Mock> = { getRawMany };
    for (const m of ['comment', 'innerJoin', 'where', 'andWhere', 'orderBy', 'limit', 'select', 'setLock', 'setOnLocked']) qb[m] = jest.fn().mockReturnValue(qb);

    const row = { triggerId: 't-1', organizationId: 'org-1', flowId: 'f-1', vertexId: 'v-1', nextFireAt: DUE, config: { cron: '0 0 * * *', timezone: 'UTC', overlapPolicy: 'ALLOW' } };
    qb.getOne = jest.fn().mockResolvedValue(row);
    const update = jest.fn().mockResolvedValue(undefined);
    const em = { createQueryBuilder: jest.fn().mockReturnValue(qb), update };
    const transaction = jest.fn((fn: (e: unknown) => Promise<unknown>) => {
      order.push('transaction');
      return fn(em);
    });
    const creditBlockReason = jest.fn((_org: string): Promise<CreditBlock> => {
      order.push('credit');
      return Promise.resolve(null);
    });
    const enqueue = {
      creditBlockReason,
      resolveScheduledKickoffInput: jest.fn().mockResolvedValue({ fire: true, input: {} }),
      kickoffWithinTransaction: jest.fn().mockResolvedValue({ queueDescriptor: { flowRunId: 'r-1' } }),
      enqueueRun: jest.fn().mockResolvedValue(undefined),
    };
    const scheduler = { addInterval: jest.fn(), deleteInterval: jest.fn() };
    const svc = new SchedulePollerService(
      { createQueryBuilder: jest.fn().mockReturnValue(qb) } as unknown as Repository<Trigger>,
      { transaction } as unknown as DataSource,
      enqueue as unknown as RunsEnqueueService,
      scheduler as unknown as SchedulerRegistry,
    );
    return { svc, getRawMany, transaction, enqueue, update, order };
  }

  const T1 = { triggerId: 't-1', organizationId: 'org-1', flowId: 'f-1' };

  // svc-115-01: the interval has nobody to catch a rejection, and process-guards
  // exits the process on an unhandled one.
  it('resolves when the candidate read fails, and works again on the next tick', async () => {
    const { svc, getRawMany, enqueue } = build([T1]);
    getRawMany.mockRejectedValueOnce(new Error('read replica unreachable'));

    await expect(svc.runOnce(NOW)).resolves.toBeUndefined();
    expect(enqueue.enqueueRun).not.toHaveBeenCalled();

    await svc.runOnce(NOW);
    expect(enqueue.enqueueRun).toHaveBeenCalledTimes(1);
  });

  // svc-115-02
  it('skips a tick while the previous cycle still runs', async () => {
    const { svc, getRawMany } = build([]);
    let finish!: (rows: unknown[]) => void;
    getRawMany.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));

    const first = svc.runOnce(NOW);
    await svc.runOnce(NOW);
    expect(getRawMany).toHaveBeenCalledTimes(1);

    finish([]);
    await first;
    await svc.runOnce(NOW);
    expect(getRawMany).toHaveBeenCalledTimes(2);
  });

  // svc-115-02
  it('asks for credits before it opens the claim transaction, once per organization', async () => {
    const { svc, order } = build([T1, { triggerId: 't-2', organizationId: 'org-1', flowId: 'f-1' }, { triggerId: 't-3', organizationId: 'org-2', flowId: 'f-1' }]);
    await svc.runOnce(NOW);
    expect(order).toEqual(['credit', 'transaction', 'transaction', 'credit', 'transaction']);
  });

  // svc-115-03, svc-097-03
  it('keeps the fire due while the credit check gives no answer, then fires it with its original due time', async () => {
    const { svc, enqueue, transaction, update } = build([T1]);
    enqueue.creditBlockReason.mockResolvedValueOnce('BUDGET_CHECK_UNAVAILABLE');

    await svc.runOnce(NOW);
    expect(transaction).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();

    await svc.runOnce(NOW);
    expect(enqueue.enqueueRun).toHaveBeenCalledTimes(1);
    expect((enqueue.resolveScheduledKickoffInput.mock.calls[0] as unknown[])[5]).toBe(DUE);
  });

  it('does not hold back other organizations when one gets no answer', async () => {
    const { svc, enqueue } = build([{ triggerId: 't-0', organizationId: 'org-0', flowId: 'f-1' }, T1]);
    enqueue.creditBlockReason.mockResolvedValueOnce('BUDGET_CHECK_UNAVAILABLE');
    await svc.runOnce(NOW);
    expect(enqueue.enqueueRun).toHaveBeenCalledTimes(1);
  });

  it.each(['OVER_BUDGET', 'SUBSCRIPTION_INACTIVE'] as const)('skips the fire on %s but advances the schedule', async (reason) => {
    const { svc, enqueue, update } = build([T1]);
    enqueue.creditBlockReason.mockResolvedValueOnce(reason);
    await svc.runOnce(NOW);
    expect(enqueue.kickoffWithinTransaction).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith(Trigger, { triggerId: 't-1' }, { nextFireAt: new Date('2026-12-22T00:00:00Z'), lastTriggeredAt: NOW });
  });
});
