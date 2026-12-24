import { BadRequestException } from '@nestjs/common';
import { Trigger, TriggerKindENUM, type FlowGraph, type ScheduleTriggerConfig } from '@kineticflux/shared-dto';
import { EntityManager, Repository } from 'typeorm';
import { TriggerCrudService } from './triggerCrud.service.js';
import { TriggerSyncService } from './triggerSync.service.js';
import type { NewSecrets } from '../../secretRefs/services/secretRef.service.js';
import { fakeNewSecrets } from '../../../test/helpers/newSecrets.js';

const ORG_A = '11111111-1111-1111-1111-111111111111';
const FLOW_ID = '33333333-3333-3333-3333-333333333333';
const ACTOR_ID = '44444444-4444-4444-4444-444444444444';

function makeScheduleGraph(nodes: Array<{ id: string; data: Record<string, unknown> }>): FlowGraph {
  return {
    nodes: nodes.map((n) => ({
      id: n.id,
      type: 'component',
      position: { x: 0, y: 0 },
      data: { componentId: 'generic.schedule_trigger', ...n.data },
    })),
    edges: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  };
}

function makeScheduleRow(vertexId: string, config: Partial<ScheduleTriggerConfig>, nextFireAt: Date): Trigger {
  return {
    triggerId: 'tr-' + vertexId,
    organizationId: ORG_A,
    flowId: FLOW_ID,
    vertexId,
    kind: TriggerKindENUM.SCHEDULE,
    name: null,
    enabled: true,
    config: config as unknown as Record<string, unknown>,
    signingSecretRefId: null,
    pollingSecretRefId: null,
    nextFireAt,
  } as unknown as Trigger;
}

interface CrudMock {
  compileAndSeedSchedule: jest.Mock<{ config: ScheduleTriggerConfig; nextFireAt: Date }, [Record<string, unknown>, number]>;
  createScheduleForVertex: jest.Mock<Promise<{ row: Trigger; events: { via: 'send' | 'emit'; name: string; payload: unknown }[] }>, [EntityManager, string, string, string, string, ScheduleTriggerConfig, Date]>;
  secretsForVertex: jest.Mock;
  createForVertex: jest.Mock;
}

interface EmMock {
  find: jest.Mock<Promise<Trigger[]>, unknown[]>;
  save: jest.Mock<Promise<Trigger>, [unknown, Trigger]>;
  getRepository: jest.Mock;
}

const secrets: NewSecrets = fakeNewSecrets(() => Promise.reject(new Error('createForVertex is a mock here')));

describe('TriggerSyncService — schedule trigger', () => {
  let sync: TriggerSyncService;
  let crud: CrudMock;
  let emMock: EmMock;
  let em: EntityManager;
  let existingRows: Trigger[];
  let savedRows: Trigger[];
  let eventsMock: { sendMessage: jest.Mock };

  // Fixed dates for deterministic comparison
  const FIRE_AT_9AM = new Date('2030-01-02T09:00:00.000Z');
  const FIRE_AT_10AM = new Date('2030-01-02T10:00:00.000Z');
  const OLD_FIRE_AT = new Date('2030-01-01T09:00:00.000Z');

  const CONFIG_9AM: ScheduleTriggerConfig = {
    mode: 'structured',
    spec: { frequency: 'daily', atTime: '09:00' },
    cron: '0 9 * * *',
    timezone: 'UTC',
    overlapPolicy: 'SKIP',
  } as unknown as ScheduleTriggerConfig;

  const CONFIG_10AM: ScheduleTriggerConfig = {
    mode: 'structured',
    spec: { frequency: 'daily', atTime: '10:00' },
    cron: '0 10 * * *',
    timezone: 'UTC',
    overlapPolicy: 'SKIP',
  } as unknown as ScheduleTriggerConfig;

  beforeEach(() => {
    existingRows = [];
    savedRows = [];

    crud = {
      compileAndSeedSchedule: jest.fn((_raw: Record<string, unknown>, _floor: number) => {
        // Default: return 9am config; individual tests override as needed
        return { config: CONFIG_9AM, nextFireAt: FIRE_AT_9AM };
      }),
      createScheduleForVertex: jest.fn((_em, _org, _flow, vertexId, _actor, config, nextFireAt) => {
        const row = makeScheduleRow(vertexId, config, nextFireAt);
        existingRows.push(row);
        return Promise.resolve({
          row,
          events: [{ via: 'send' as const, name: 'trigger.created', payload: { triggerId: row.triggerId, organizationId: ORG_A, flowId: FLOW_ID, actorUserId: ACTOR_ID } }],
        });
      }),
      secretsForVertex: jest.fn().mockReturnValue({}),
      createForVertex: jest.fn().mockResolvedValue({ row: {}, signingSecret: null, pollingSecret: null, events: [] }),
    };

    emMock = {
      find: jest.fn((_cls: unknown, _opts: unknown) => Promise.resolve(existingRows.slice())),
      save: jest.fn((_cls: unknown, row: Trigger) => {
        savedRows.push(row);
        const idx = existingRows.findIndex((r) => r.vertexId === row.vertexId);
        if (idx >= 0) existingRows[idx] = row;
        return Promise.resolve(row);
      }),
      getRepository: jest.fn((_cls: unknown) => ({
        findOne: jest.fn().mockResolvedValue({
          organizationId: ORG_A,
          runsMinScheduleIntervalSeconds: 900,
        }),
      })),
    };
    em = emMock as unknown as EntityManager;

    eventsMock = { sendMessage: jest.fn().mockResolvedValue(undefined) };
    sync = new TriggerSyncService({} as unknown as Repository<Trigger>, crud as unknown as TriggerCrudService, eventsMock as unknown as import('../../shared/events/kfEventEmitterV2.service.js').KFEventEmitterV2);
  });

  // ── Case 1: Create new schedule row ───────────────────────────────────────

  it('case 1: creates a SCHEDULE trigger row with compiled cron + future nextFireAt', async () => {
    const graph = makeScheduleGraph([{ id: 'sched1', data: { frequency: 'daily', atTime: '09:00', timezone: 'UTC', overlapPolicy: 'SKIP' } }]);

    await sync.rebuildForFlow(em, secrets, ORG_A, FLOW_ID, graph, ACTOR_ID);

    // compileAndSeedSchedule was called with the NESTED rawConfig shape
    expect(crud.compileAndSeedSchedule).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'structured',
        spec: expect.objectContaining({ frequency: 'daily', atTime: '09:00' }) as unknown,
        timezone: 'UTC',
        overlapPolicy: 'SKIP',
      }) as unknown,
      900,
    );

    // createScheduleForVertex was called with compiled config
    expect(crud.createScheduleForVertex).toHaveBeenCalledWith(em, ORG_A, FLOW_ID, 'sched1', ACTOR_ID, CONFIG_9AM, FIRE_AT_9AM);

    // The created row has kind=SCHEDULE, cron='0 9 * * *', and a future nextFireAt
    const createdRow = existingRows.find((r) => r.vertexId === 'sched1');
    expect(createdRow).toBeDefined();
    expect(createdRow!.kind).toBe(TriggerKindENUM.SCHEDULE);
    expect((createdRow!.config as unknown as ScheduleTriggerConfig).cron).toBe('0 9 * * *');
    expect(createdRow!.nextFireAt).toEqual(FIRE_AT_9AM);
    expect(createdRow!.nextFireAt!.getTime()).toBeGreaterThan(Date.now() - 1000); // future-ish (test date is 2030)
  });

  // ── Case 2: Reconcile — changed cron ──────────────────────────────────────

  it('case 2: reconcile — updates config and recomputes nextFireAt when cron changes', async () => {
    // Pre-existing row with 9am cron and old nextFireAt
    existingRows.push(makeScheduleRow('sched1', { cron: '0 9 * * *', timezone: 'UTC' }, OLD_FIRE_AT));

    // Graph now has atTime: '10:00' → compile returns 10am config
    crud.compileAndSeedSchedule.mockReturnValueOnce({ config: CONFIG_10AM, nextFireAt: FIRE_AT_10AM });

    const graph = makeScheduleGraph([{ id: 'sched1', data: { frequency: 'daily', atTime: '10:00', timezone: 'UTC', overlapPolicy: 'SKIP' } }]);

    await sync.rebuildForFlow(em, secrets, ORG_A, FLOW_ID, graph, ACTOR_ID);

    // Row should be updated (em.save called), not createScheduleForVertex
    expect(crud.createScheduleForVertex).not.toHaveBeenCalled();

    const saved = savedRows.find((r) => r.vertexId === 'sched1');
    expect(saved).toBeDefined();
    expect((saved!.config as unknown as ScheduleTriggerConfig).cron).toBe('0 10 * * *');
    // nextFireAt must be recomputed (10am, differs from OLD_FIRE_AT)
    expect(saved!.nextFireAt).toEqual(FIRE_AT_10AM);
    expect(saved!.nextFireAt).not.toEqual(OLD_FIRE_AT);
  });

  // ── Case 3: Reconcile — unchanged config ──────────────────────────────────

  it('case 3: reconcile — preserves nextFireAt when cron + timezone are unchanged', async () => {
    const preservedFireAt = new Date('2030-01-05T09:00:00.000Z');
    // Pre-existing row with 9am cron and a future nextFireAt we want to keep
    existingRows.push(makeScheduleRow('sched1', { cron: '0 9 * * *', timezone: 'UTC' }, preservedFireAt));

    // compile returns the same cron + timezone as existing
    crud.compileAndSeedSchedule.mockReturnValueOnce({ config: CONFIG_9AM, nextFireAt: FIRE_AT_9AM });

    const graph = makeScheduleGraph([{ id: 'sched1', data: { frequency: 'daily', atTime: '09:00', timezone: 'UTC', overlapPolicy: 'SKIP' } }]);

    await sync.rebuildForFlow(em, secrets, ORG_A, FLOW_ID, graph, ACTOR_ID);

    // em.save may or may not be called (config update allowed), but nextFireAt must be preserved
    const savedCall = savedRows.find((r) => r.vertexId === 'sched1');
    if (savedCall) {
      // If save was called (e.g. config object reference changed), nextFireAt must still be the preserved value
      expect(savedCall.nextFireAt).toEqual(preservedFireAt);
      expect(savedCall.nextFireAt).not.toEqual(FIRE_AT_9AM);
    }
    // Either way, createScheduleForVertex should NOT have been called
    expect(crud.createScheduleForVertex).not.toHaveBeenCalled();
  });

  it('case 3b: the first publish of the flow begins with the next time, not with those that have passed (svc-115-07)', async () => {
    existingRows.push(makeScheduleRow('sched1', { cron: '0 9 * * *', timezone: 'UTC' }, new Date('2020-01-05T09:00:00.000Z')));
    crud.compileAndSeedSchedule.mockReturnValueOnce({ config: CONFIG_9AM, nextFireAt: FIRE_AT_9AM });
    await sync.rebuildForFlow(em, secrets, ORG_A, FLOW_ID, makeScheduleGraph([{ id: 'sched1', data: { frequency: 'daily', atTime: '09:00', timezone: 'UTC' } }]), ACTOR_ID, { isFirstPublish: true });
    expect(savedRows.find((r) => r.vertexId === 'sched1')?.nextFireAt).toEqual(FIRE_AT_9AM);
  });

  // ── Case 4: Orphan teardown ────────────────────────────────────────────────

  it('case 4: soft-deletes a schedule row when its vertex is removed from the graph', async () => {
    // Pre-existing row for a schedule vertex
    existingRows.push(makeScheduleRow('sched-orphan', { cron: '0 9 * * *', timezone: 'UTC' }, FIRE_AT_9AM));

    // Graph no longer contains that vertex
    await sync.rebuildForFlow(em, secrets, ORG_A, FLOW_ID, makeScheduleGraph([]), ACTOR_ID);

    const saved = savedRows.find((r) => r.vertexId === 'sched-orphan');
    expect(saved).toBeDefined();
    expect(saved!.enabled).toBe(false);
  });

  // ── Case 5: Malformed config — skipped, no throw ──────────────────────────

  it('case 5: skips malformed schedule config — does not throw, leaves existing row intact', async () => {
    const originalFireAt = new Date('2030-01-01T09:00:00.000Z');
    const originalConfig = { cron: '0 9 * * *', timezone: 'UTC' } as Partial<ScheduleTriggerConfig>;
    existingRows.push(makeScheduleRow('sched1', originalConfig, originalFireAt));

    // compileAndSeedSchedule throws for this bad config
    crud.compileAndSeedSchedule.mockImplementationOnce(() => {
      throw new BadRequestException({ code: 'SCHEDULE_CONFIG_INVALID', message: 'Invalid spec' });
    });

    const graph = makeScheduleGraph([{ id: 'sched1', data: { frequency: 'BAD_FREQ', atTime: 'not-a-time', timezone: 'UTC' } }]);

    // Must NOT throw — graph save proceeds
    await expect(sync.rebuildForFlow(em, secrets, ORG_A, FLOW_ID, graph, ACTOR_ID)).resolves.not.toThrow();

    // createScheduleForVertex must NOT be called (no bad row created)
    expect(crud.createScheduleForVertex).not.toHaveBeenCalled();

    // Existing row's config must be left intact (no save with bad config)
    const existingRow = existingRows.find((r) => r.vertexId === 'sched1');
    expect(existingRow).toBeDefined();
    expect((existingRow!.config as unknown as Partial<ScheduleTriggerConfig>).cron).toBe('0 9 * * *');
  });

  it.each([
    ['an impossible time', { frequency: 'daily', atTime: '99:99', timezone: 'UTC' }],
    ['an unknown zone', { frequency: 'daily', atTime: '09:00', timezone: 'Mars/Olympus' }],
    ['a broken cron expression', { mode: 'cron', cron: '99 99 * * *', timezone: 'UTC' }],
  ])('names a schedule with %s, so that publishing can refuse it (svc-924-05)', async (_name, data) => {
    existingRows.push(makeScheduleRow('sched1', CONFIG_9AM, OLD_FIRE_AT));
    crud.compileAndSeedSchedule.mockImplementation((raw, floor) => TriggerCrudService.prototype.compileAndSeedSchedule.call(null, raw, floor));
    const { invalidSchedules } = await sync.rebuildForFlow(em, secrets, ORG_A, FLOW_ID, makeScheduleGraph([{ id: 'sched1', data }]), ACTOR_ID);
    expect(invalidSchedules).toEqual([expect.objectContaining({ vertexId: 'sched1', message: expect.any(String) as string })]);
    expect(savedRows).toEqual([]);
  });

  it('names the time zone that does not exist, not an error of the parser (web-910-10)', async () => {
    crud.compileAndSeedSchedule.mockImplementation((raw, floor) => TriggerCrudService.prototype.compileAndSeedSchedule.call(null, raw, floor));
    const data = { frequency: 'daily', atTime: '09:00', timezone: 'Mars/Olympus' };
    const { invalidSchedules } = await sync.rebuildForFlow(em, secrets, ORG_A, FLOW_ID, makeScheduleGraph([{ id: 'sched1', data }]), ACTOR_ID);
    expect(invalidSchedules).toEqual([{ vertexId: 'sched1', message: "'Mars/Olympus' is not a time zone. Use a name such as America/New_York or UTC.", zone: 'Mars/Olympus' }]);
  });

  it('names them before the graph is saved, and changes nothing (D116)', async () => {
    crud.compileAndSeedSchedule.mockImplementation((raw, floor) => TriggerCrudService.prototype.compileAndSeedSchedule.call(null, raw, floor));
    const graph = makeScheduleGraph([
      { id: 'bad', data: { frequency: 'daily', atTime: '99:99', timezone: 'UTC' } },
      { id: 'good', data: { frequency: 'daily', atTime: '09:00', timezone: 'UTC' } },
    ]);
    expect(await sync.findInvalidSchedules(em, ORG_A, graph)).toEqual([{ vertexId: 'bad', message: expect.any(String) as string }]);
    expect([savedRows, crud.createScheduleForVertex.mock.calls]).toEqual([[], []]);
  });

  it('does not take a failure of the database for a bad schedule', async () => {
    existingRows.push(makeScheduleRow('sched1', CONFIG_9AM, OLD_FIRE_AT));
    emMock.save.mockRejectedValueOnce(new Error('connection lost'));
    const graph = makeScheduleGraph([{ id: 'sched1', data: { frequency: 'daily', atTime: '09:00', timezone: 'UTC' } }]);
    await expect(sync.rebuildForFlow(em, secrets, ORG_A, FLOW_ID, graph, ACTOR_ID)).rejects.toThrow('connection lost');
  });

  // ── Flat→nested normalization guard ──────────────────────────────────────

  it('normalizes flat node.data to nested spec before calling compileAndSeedSchedule', async () => {
    const graph = makeScheduleGraph([
      {
        id: 'sched1',
        data: {
          frequency: 'weekly',
          interval: 1,
          atTime: '08:30',
          daysOfWeek: ['MON', 'WED'],
          timezone: 'America/New_York',
          overlapPolicy: 'ALLOW',
        },
      },
    ]);

    await sync.rebuildForFlow(em, secrets, ORG_A, FLOW_ID, graph, ACTOR_ID);

    expect(crud.compileAndSeedSchedule).toHaveBeenCalledWith(
      {
        mode: 'structured',
        spec: {
          frequency: 'weekly',
          interval: 1,
          atTime: '08:30',
          daysOfWeek: ['MON', 'WED'],
          dayOfMonth: undefined,
        },
        timezone: 'America/New_York',
        overlapPolicy: 'ALLOW',
        priorityTier: undefined,
      },
      900,
    );
  });

  it('passes mode=cron + cron expression through correctly', async () => {
    const graph = makeScheduleGraph([
      {
        id: 'sched-cron',
        data: { mode: 'cron', cron: '*/15 * * * *', timezone: 'UTC', overlapPolicy: 'SKIP' },
      },
    ]);

    await sync.rebuildForFlow(em, secrets, ORG_A, FLOW_ID, graph, ACTOR_ID);

    expect(crud.compileAndSeedSchedule).toHaveBeenCalledWith(
      {
        mode: 'cron',
        cron: '*/15 * * * *',
        timezone: 'UTC',
        overlapPolicy: 'SKIP',
        priorityTier: undefined,
      },
      900,
    );
  });
});
