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
    capturedRawResult = [{ trigger_triggerId: TRIGGER_ID }];

    const result = await service.pickDueScheduleTriggers();

    expect(result).toEqual([{ triggerId: TRIGGER_ID }]);
  });

  it('returns empty array when no due triggers exist', async () => {
    capturedRawResult = [];

    const result = await service.pickDueScheduleTriggers();

    expect(result).toEqual([]);
  });
});

describe('SchedulePollerService poller registration', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => { jest.clearAllTimers(); jest.useRealTimers(); });

  it('registers a repeating interval on init and clears it on destroy', () => {
    const addInterval = jest.fn();
    const deleteInterval = jest.fn();
    const scheduler = { addInterval, deleteInterval } as unknown as SchedulerRegistry;
    const svc = new SchedulePollerService(
      {} as unknown as Repository<Trigger>,
      {} as unknown as DataSource,
      {} as unknown as RunsEnqueueService,
      scheduler,
    );

    svc.onModuleInit();
    expect(addInterval).toHaveBeenCalledWith('schedule-poller', expect.anything());

    svc.onModuleDestroy();
    expect(deleteInterval).toHaveBeenCalledWith('schedule-poller');
  });

  it('fires runOnce on the configured interval (default 10s)', () => {
    const scheduler = { addInterval: jest.fn(), deleteInterval: jest.fn() } as unknown as SchedulerRegistry;
    const svc = new SchedulePollerService(
      {} as unknown as Repository<Trigger>,
      {} as unknown as DataSource,
      {} as unknown as RunsEnqueueService,
      scheduler,
    );
    const runOnce = jest.spyOn(svc, 'runOnce').mockResolvedValue(undefined);
    svc.onModuleInit();
    expect(runOnce).not.toHaveBeenCalled();
    jest.advanceTimersByTime(10_000);
    expect(runOnce).toHaveBeenCalledTimes(1);
    svc.onModuleDestroy();
  });
});
