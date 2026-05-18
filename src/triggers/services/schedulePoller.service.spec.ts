import { Flow, Trigger, TriggerKindENUM } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { SchedulePollerService } from './schedulePoller.service';

/**
 * Tests for SchedulePollerService — the SCHEDULE-kind pick query.
 *
 * The full scheduling infrastructure (nextFireAt column, BullMQ repeatable
 * jobs) has not been built yet. These tests verify the shape of the
 * pickDueScheduleTriggers query builder call, specifically:
 *   - Only SCHEDULE-kind triggers are selected.
 *   - The query joins flows with `flow.deletedAt IS NULL` so soft-deleted
 *     flows never fire (spec §5).
 *   - Only enabled triggers are selected.
 */

const ORG_A = '11111111-1111-1111-1111-111111111111';
const FLOW_ID = '33333333-3333-3333-3333-333333333333';
const TRIGGER_ID = 'tr-44444444-4444-4444-4444-444444444444';

describe('SchedulePollerService', () => {
  let service: SchedulePollerService;

  // Capture the QueryBuilder call chain so we can assert on the predicate args.
  let capturedJoinCondition: string;
  let capturedWhereKind: string;
  let capturedRawResult: object[];

  const mockQb = {
    innerJoin: jest.fn().mockImplementation((_entity: unknown, _alias: string, condition: string) => {
      capturedJoinCondition = condition;
      return mockQb;
    }),
    where: jest.fn().mockImplementation((_condition: string, params: { kind: string }) => {
      capturedWhereKind = params.kind;
      return mockQb;
    }),
    andWhere: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    getRawMany: jest.fn().mockImplementation(async () => capturedRawResult),
  };

  const triggersRead = {
    createQueryBuilder: jest.fn().mockReturnValue(mockQb),
  } as unknown as jest.Mocked<Repository<Trigger>>;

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
    mockQb.getRawMany.mockImplementation(async () => capturedRawResult);

    service = new SchedulePollerService(triggersRead);
  });

  it('joins flows with deletedAt IS NULL so soft-deleted flows are excluded', async () => {
    await service.pickDueScheduleTriggers();

    expect(capturedJoinCondition).toContain('deletedAt IS NULL');
  });

  it('inner-joins the Flow entity (not outer join) so orphan triggers are excluded', async () => {
    await service.pickDueScheduleTriggers();

    expect(mockQb.innerJoin).toHaveBeenCalledWith(
      Flow,
      'flow',
      expect.stringContaining('deletedAt IS NULL'),
    );
  });

  it('filters by TriggerKindENUM.SCHEDULE', async () => {
    await service.pickDueScheduleTriggers();

    expect(capturedWhereKind).toBe(TriggerKindENUM.SCHEDULE);
  });

  it('filters enabled = true so disabled triggers are skipped', async () => {
    await service.pickDueScheduleTriggers();

    expect(mockQb.andWhere).toHaveBeenCalledWith('trigger.enabled = true');
  });

  it('returns mapped DueTriggerRow objects from raw query results', async () => {
    capturedRawResult = [
      {
        trigger_triggerId: TRIGGER_ID,
        trigger_flowId: FLOW_ID,
        trigger_organizationId: ORG_A,
      },
    ];

    const result = await service.pickDueScheduleTriggers();

    expect(result).toEqual([
      { triggerId: TRIGGER_ID, flowId: FLOW_ID, organizationId: ORG_A },
    ]);
  });

  it('returns empty array when no due triggers exist', async () => {
    capturedRawResult = [];

    const result = await service.pickDueScheduleTriggers();

    expect(result).toEqual([]);
  });
});
