import type { TriggerPollScheduler } from './triggerPollScheduler.service.js';
import { BadRequestException } from '@nestjs/common';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { DEFAULT_SCHEDULE_TRIGGER_CONFIG, Flow, Organization, Trigger, TriggerKindENUM, type ScheduleTriggerConfig } from '@kineticflux/shared-dto';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { TriggerCrudService } from './triggerCrud.service.js';
import { fakeTransactionWithNewSecrets } from '../../../test/helpers/newSecrets.js';

const ORG_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const FLOW_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const TRIGGER_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const VERTEX_ID = 'v-schedule-1';
const ACTOR_ID = 'dddddddd-dddd-dddd-dddd-dddddddddddd';

const VALID_SCHEDULE_CONFIG = {
  mode: 'structured' as const,
  spec: { frequency: 'daily' as const, atTime: '09:00' },
  timezone: 'UTC',
  overlapPolicy: 'SKIP' as const,
};

function makeScheduleRow(overrides: Partial<Trigger> = {}): Trigger {
  return {
    triggerId: TRIGGER_ID,
    organizationId: ORG_ID,
    flowId: FLOW_ID,
    vertexId: VERTEX_ID,
    kind: TriggerKindENUM.SCHEDULE,
    name: null,
    enabled: true,
    config: { ...DEFAULT_SCHEDULE_TRIGGER_CONFIG } as unknown as Record<string, unknown>,
    signingSecretRefId: null,
    pollingSecretRefId: null,
    nextFireAt: new Date(),
    ...overrides,
  } as unknown as Trigger;
}

type RepoMock<T extends object> = {
  findOne: jest.Mock<Promise<T | null>, unknown[]>;
  find: jest.Mock<Promise<T[]>, unknown[]>;
  save: jest.Mock<Promise<T>, unknown[]>;
};
type EmMock = { findOne: jest.Mock; update: jest.Mock; save: jest.Mock<Promise<Trigger>, unknown[]> };
type SecretRefsMock = {
  transactionWithNewSecrets: jest.Mock;
  create: jest.Mock<Promise<{ secretRefId: string }>, unknown[]>;
  softDelete: jest.Mock<Promise<{ hardDeleted: boolean }>, unknown[]>;
};
type EventsMock = { sendMessage: jest.Mock<Promise<void>, unknown[]> };
type DataSourceMock = { transaction: jest.Mock };

describe('TriggerCrudService — SCHEDULE create', () => {
  let service: TriggerCrudService;
  let triggers: RepoMock<Trigger>;
  let triggersRead: RepoMock<Trigger>;
  let flowsRead: RepoMock<Flow>;
  let orgRead: RepoMock<Organization>;
  let secretRefsService: SecretRefsMock;
  let events: EventsMock;
  let dataSource: DataSourceMock;
  let em: EmMock;

  beforeEach(() => {
    em = {
      findOne: jest.fn((_cls: unknown, options: unknown) => triggers.findOne(options)),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      save: jest.fn<Promise<Trigger>, unknown[]>((_cls: unknown, data: unknown) => {
        const base = makeScheduleRow();
        return Promise.resolve({ ...base, ...(data as Partial<Trigger>) });
      }),
    };

    triggers = {
      findOne: jest.fn<Promise<Trigger | null>, unknown[]>().mockResolvedValue(null),
      find: jest.fn<Promise<Trigger[]>, unknown[]>().mockResolvedValue([]),
      save: jest.fn<Promise<Trigger>, unknown[]>((row: unknown) => Promise.resolve(row as Trigger)),
    };

    triggersRead = {
      findOne: jest.fn<Promise<Trigger | null>, unknown[]>().mockResolvedValue(null),
      find: jest.fn<Promise<Trigger[]>, unknown[]>().mockResolvedValue([]),
      save: jest.fn<Promise<Trigger>, unknown[]>(),
    };

    flowsRead = {
      findOne: jest.fn<Promise<Flow | null>, unknown[]>().mockResolvedValue({ flowId: FLOW_ID, organizationId: ORG_ID } as Flow),
      find: jest.fn<Promise<Flow[]>, unknown[]>().mockResolvedValue([]),
      save: jest.fn<Promise<Flow>, unknown[]>(),
    };

    orgRead = {
      findOne: jest.fn<Promise<Organization | null>, unknown[]>().mockResolvedValue({
        organizationId: ORG_ID,
        runsMinScheduleIntervalSeconds: 900,
      } as unknown as Organization),
      find: jest.fn<Promise<Organization[]>, unknown[]>().mockResolvedValue([]),
      save: jest.fn<Promise<Organization>, unknown[]>(),
    };

    secretRefsService = {
      transactionWithNewSecrets: fakeTransactionWithNewSecrets(
        (work) => work(em),
        () => Promise.resolve({ secretRefId: 'new-ref-1' }),
      ),
      create: jest.fn<Promise<{ secretRefId: string }>, unknown[]>().mockResolvedValue({ secretRefId: 'new-ref-1' }),
      softDelete: jest.fn<Promise<{ hardDeleted: boolean }>, unknown[]>().mockResolvedValue({ hardDeleted: false }),
    };

    events = { sendMessage: jest.fn<Promise<void>, unknown[]>().mockResolvedValue(undefined) };

    dataSource = {
      transaction: jest.fn((cb: (em: EntityManager) => Promise<unknown>) => cb(em as unknown as EntityManager)),
    };

    service = new TriggerCrudService(
      triggers as unknown as Repository<Trigger>,
      triggersRead as unknown as Repository<Trigger>,
      flowsRead as unknown as Repository<Flow>,
      secretRefsService as unknown as SecretRefService,
      events as unknown as KFEventEmitterV2,
      dataSource as unknown as DataSource,
      {} as unknown as TriggerPollScheduler,
      orgRead as unknown as Repository<Organization>,
    );
  });

  describe('create() — happy path', () => {
    it('compiles cron "0 9 * * *" from a structured daily spec', async () => {
      await service.create(ORG_ID, FLOW_ID, { vertexId: VERTEX_ID, kind: TriggerKindENUM.SCHEDULE, scheduleConfig: VALID_SCHEDULE_CONFIG }, ACTOR_ID);

      const savedConfig = em.save.mock.calls[0]?.[1] as { config: ScheduleTriggerConfig };
      expect(savedConfig.config.cron).toBe('0 9 * * *');
    });

    it('seeds nextFireAt in the future', async () => {
      const before = new Date();
      await service.create(ORG_ID, FLOW_ID, { vertexId: VERTEX_ID, kind: TriggerKindENUM.SCHEDULE, scheduleConfig: VALID_SCHEDULE_CONFIG }, ACTOR_ID);

      const savedData = em.save.mock.calls[0]?.[1] as { nextFireAt: Date };
      expect(savedData.nextFireAt).toBeDefined();
      expect(savedData.nextFireAt.getTime()).toBeGreaterThan(before.getTime());
    });

    it('stores the schedule config on the row', async () => {
      await service.create(ORG_ID, FLOW_ID, { vertexId: VERTEX_ID, kind: TriggerKindENUM.SCHEDULE, scheduleConfig: VALID_SCHEDULE_CONFIG }, ACTOR_ID);

      const savedData = em.save.mock.calls[0]?.[1] as { config: ScheduleTriggerConfig };
      expect(savedData.config).toMatchObject({ mode: 'structured', timezone: 'UTC', overlapPolicy: 'SKIP' });
    });

    it('creates NO signing or polling secrets', async () => {
      await service.create(ORG_ID, FLOW_ID, { vertexId: VERTEX_ID, kind: TriggerKindENUM.SCHEDULE, scheduleConfig: VALID_SCHEDULE_CONFIG }, ACTOR_ID);

      expect(secretRefsService.create).not.toHaveBeenCalled();

      const savedData = em.save.mock.calls[0]?.[1] as { signingSecretRefId: string | null; pollingSecretRefId: string | null };
      expect(savedData.signingSecretRefId).toBeNull();
      expect(savedData.pollingSecretRefId).toBeNull();
    });

    it('returns signingSecret=null and pollingSecret=null in response', async () => {
      const result = await service.create(ORG_ID, FLOW_ID, { vertexId: VERTEX_ID, kind: TriggerKindENUM.SCHEDULE, scheduleConfig: VALID_SCHEDULE_CONFIG }, ACTOR_ID);

      expect(result.signingSecret).toBeNull();
      expect(result.pollingSecret).toBeNull();
    });

    it('emits trigger.created with correct payload', async () => {
      await service.create(ORG_ID, FLOW_ID, { vertexId: VERTEX_ID, kind: TriggerKindENUM.SCHEDULE, scheduleConfig: VALID_SCHEDULE_CONFIG }, ACTOR_ID);

      expect(events.sendMessage).toHaveBeenCalledWith('trigger.created', expect.objectContaining({ organizationId: ORG_ID, flowId: FLOW_ID, actorUserId: ACTOR_ID }));
    });
  });

  // ─── roulette 2-3: the SCHEDULE branch is atomic, like the webhook branch ──
  //
  // This branch used to commit the row (enabled, with a seeded nextFireAt) and
  // THEN patch name/enabled with a separate non-transactional save. The W3 fix
  // had been applied to the webhook branch only.

  describe('create() — SCHEDULE branch atomicity (W3)', () => {
    const dtoWith = (extra: Record<string, unknown>) => ({ vertexId: VERTEX_ID, kind: TriggerKindENUM.SCHEDULE, scheduleConfig: VALID_SCHEDULE_CONFIG, ...extra }) as never;

    it('applies the name/enabled patch INSIDE the transaction — never a second save on the plain repo', async () => {
      await service.create(ORG_ID, FLOW_ID, dtoWith({ name: 'Nightly', enabled: false }), ACTOR_ID);

      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
      // The regression this pins: `this.triggers.save(row)` outside the txn left
      // an `enabled: false` create briefly LIVE with a seeded nextFireAt, and
      // SchedulePoller claims on `enabled = true` — so a schedule the caller
      // asked to create disabled could fire in that window.
      expect(triggers.save).not.toHaveBeenCalled();
      const lastSaved = em.save.mock.calls[em.save.mock.calls.length - 1]?.[1] as Trigger;
      expect(lastSaved.name).toBe('Nightly');
      expect(lastSaved.enabled).toBe(false);
    });

    it('an enabled:false create is never observable as enabled — both writes are in the one transaction', async () => {
      await service.create(ORG_ID, FLOW_ID, dtoWith({ enabled: false }), ACTOR_ID);

      const savedInsideTx = em.save.mock.calls.map((c) => c[1] as Trigger);
      expect(savedInsideTx.length).toBeGreaterThanOrEqual(2);
      expect(savedInsideTx[savedInsideTx.length - 1].enabled).toBe(false);
      expect(triggers.save).not.toHaveBeenCalled();
    });

    it('skips the extra save entirely when neither name nor enabled was supplied', async () => {
      await service.create(ORG_ID, FLOW_ID, dtoWith({}), ACTOR_ID);

      expect(em.save).toHaveBeenCalledTimes(1);
      expect(triggers.save).not.toHaveBeenCalled();
    });

    it('reflects the patched scalars in the response body', async () => {
      const result = await service.create(ORG_ID, FLOW_ID, dtoWith({ name: 'Nightly', enabled: false }), ACTOR_ID);

      expect(result.name).toBe('Nightly');
      expect(result.enabled).toBe(false);
    });

    // ── 2-2: post-commit emission on this branch too ─────────────────────

    it('emits trigger.created only AFTER the transaction resolves', async () => {
      let emittedInsideTx = false;
      dataSource.transaction.mockImplementation(async (cb: (em: EntityManager) => Promise<unknown>) => {
        const out = await cb(em as unknown as EntityManager);
        emittedInsideTx = events.sendMessage.mock.calls.length > 0;
        return out;
      });

      await service.create(ORG_ID, FLOW_ID, dtoWith({ name: 'Nightly' }), ACTOR_ID);

      expect(emittedInsideTx).toBe(false);
      expect(events.sendMessage).toHaveBeenCalledWith('trigger.created', expect.anything());
    });

    it('emits NOTHING when the transaction rolls back', async () => {
      dataSource.transaction.mockRejectedValueOnce(new Error('rolled back'));

      await expect(service.create(ORG_ID, FLOW_ID, dtoWith({}), ACTOR_ID)).rejects.toThrow('rolled back');
      expect(events.sendMessage).not.toHaveBeenCalled();
    });

    // ── 2-8: the precheck reads the writer here too ──────────────────────

    it('runs the duplicate precheck against the WRITER, not the read replica', async () => {
      await service.create(ORG_ID, FLOW_ID, dtoWith({}), ACTOR_ID);

      expect(triggers.findOne).toHaveBeenCalledWith({ where: { organizationId: ORG_ID, flowId: FLOW_ID, vertexId: VERTEX_ID } });
      expect(triggersRead.findOne).not.toHaveBeenCalled();
    });
  });

  describe('create() — validation failures', () => {
    it('rejects a */5-minute schedule when org floor is 900s with SCHEDULE_INTERVAL_BELOW_FLOOR', async () => {
      orgRead.findOne.mockResolvedValue({
        organizationId: ORG_ID,
        runsMinScheduleIntervalSeconds: 900,
      } as unknown as Organization);

      await expect(
        service.create(
          ORG_ID,
          FLOW_ID,
          {
            vertexId: VERTEX_ID,
            kind: TriggerKindENUM.SCHEDULE,
            scheduleConfig: { mode: 'cron', cron: '*/5 * * * *', timezone: 'UTC', overlapPolicy: 'SKIP' },
          },
          ACTOR_ID,
        ),
      ).rejects.toMatchObject({ response: { code: 'SCHEDULE_INTERVAL_BELOW_FLOOR' } });
    });

    it('rejects kind=SCHEDULE with neither spec nor cron with SCHEDULE_CONFIG_INVALID', async () => {
      await expect(
        service.create(
          ORG_ID,
          FLOW_ID,
          {
            vertexId: VERTEX_ID,
            kind: TriggerKindENUM.SCHEDULE,
            scheduleConfig: { mode: 'structured', timezone: 'UTC', overlapPolicy: 'SKIP' } as never,
          },
          ACTOR_ID,
        ),
      ).rejects.toMatchObject({ response: { code: 'SCHEDULE_CONFIG_INVALID' } });
    });

    it('rejects kind=SCHEDULE with mode=cron but no cron string with SCHEDULE_CONFIG_INVALID', async () => {
      await expect(
        service.create(
          ORG_ID,
          FLOW_ID,
          {
            vertexId: VERTEX_ID,
            kind: TriggerKindENUM.SCHEDULE,
            scheduleConfig: { mode: 'cron', timezone: 'UTC', overlapPolicy: 'SKIP' } as never,
          },
          ACTOR_ID,
        ),
      ).rejects.toMatchObject({ response: { code: 'SCHEDULE_CONFIG_INVALID' } });
    });
  });

  describe('compileAndSeedSchedule() — unit', () => {
    it('compiles structured daily spec to cron 0 9 * * *', () => {
      const { config, nextFireAt } = service.compileAndSeedSchedule(VALID_SCHEDULE_CONFIG, 60);
      expect(config.cron).toBe('0 9 * * *');
      expect(nextFireAt.getTime()).toBeGreaterThan(Date.now());
    });

    it('accepts raw cron in cron mode', () => {
      const { config } = service.compileAndSeedSchedule({ mode: 'cron', cron: '0 0 * * 1', timezone: 'UTC', overlapPolicy: 'SKIP' }, 60);
      expect(config.cron).toBe('0 0 * * 1');
    });

    it('throws SCHEDULE_CONFIG_INVALID when mode=structured and no spec', () => {
      expect(() => service.compileAndSeedSchedule({ mode: 'structured', timezone: 'UTC', overlapPolicy: 'SKIP' }, 60)).toThrow(BadRequestException);
    });

    it('throws SCHEDULE_INTERVAL_BELOW_FLOOR for a 5-minute cron against a 900s floor', () => {
      expect(() => service.compileAndSeedSchedule({ mode: 'cron', cron: '*/5 * * * *', timezone: 'UTC', overlapPolicy: 'SKIP' }, 900)).toThrow(BadRequestException);
    });
  });

  describe('update() — SCHEDULE guards (E2 P1)', () => {
    const SCHEDULE_CONFIG_ON_ROW = {
      mode: 'structured' as const,
      spec: { frequency: 'daily' as const, atTime: '09:00' },
      timezone: 'America/New_York',
      overlapPolicy: 'SKIP' as const,
      cron: '0 9 * * *',
    };

    it('ignores a webhook-shaped dto.config patch on a SCHEDULE trigger (no config corruption)', async () => {
      triggers.findOne.mockResolvedValue(makeScheduleRow({ config: { ...SCHEDULE_CONFIG_ON_ROW } as unknown as Record<string, unknown> }));

      // A FLOW_EDIT user POSTs a webhook config blob at a SCHEDULE trigger.
      await service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { config: { signatureStrategy: 'NONE' } } as never, ACTOR_ID);

      // svc-35-F1: trigger save now goes through em.save() inside the transaction,
      // not triggers.save(). Check em.save (arg index 1 = the trigger row object).
      expect(triggers.save).not.toHaveBeenCalled();
      const savedRow = em.save.mock.calls[0]?.[1] as Trigger;
      const savedConfig = savedRow.config;
      // The schedule config is untouched — cron/timezone survive, no webhook keys leaked in.
      expect(savedConfig).toMatchObject({ mode: 'structured', timezone: 'America/New_York', cron: '0 9 * * *' });
      expect(savedConfig.signatureStrategy).toBeUndefined();
    });

    it('rejects rotateSecret on a SCHEDULE trigger (no orphaned secret minted)', async () => {
      triggers.findOne.mockResolvedValue(makeScheduleRow({ config: { ...SCHEDULE_CONFIG_ON_ROW } as unknown as Record<string, unknown> }));

      await expect(service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { rotateSecret: true }, ACTOR_ID)).rejects.toMatchObject({ response: { error: 'cannot_rotate_schedule_trigger' } });
      expect(secretRefsService.create).not.toHaveBeenCalled();
      expect(triggers.save).not.toHaveBeenCalled();
    });

    it('rejects rotatePollingSecret on a SCHEDULE trigger (no orphaned secret minted)', async () => {
      triggers.findOne.mockResolvedValue(makeScheduleRow({ config: { ...SCHEDULE_CONFIG_ON_ROW } as unknown as Record<string, unknown> }));

      await expect(service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { rotatePollingSecret: true }, ACTOR_ID)).rejects.toMatchObject({ response: { error: 'cannot_rotate_schedule_trigger' } });
      expect(secretRefsService.create).not.toHaveBeenCalled();
    });
  });

  describe('createScheduleForVertex() — unit', () => {
    it('saves a SCHEDULE row with no secrets and emits trigger.created', async () => {
      const config: ScheduleTriggerConfig = { ...DEFAULT_SCHEDULE_TRIGGER_CONFIG };
      const nextFireAt = new Date(Date.now() + 3600_000);

      const { row, events: pending } = await service.createScheduleForVertex(em as unknown as EntityManager, ORG_ID, FLOW_ID, VERTEX_ID, ACTOR_ID, config, nextFireAt);

      expect(em.save).toHaveBeenCalled();
      const savedData = em.save.mock.calls[0]?.[1] as Partial<Trigger>;
      expect(savedData.kind).toBe(TriggerKindENUM.SCHEDULE);
      expect(savedData.signingSecretRefId).toBeNull();
      expect(savedData.pollingSecretRefId).toBeNull();
      expect(savedData.nextFireAt).toBe(nextFireAt);

      // Roulette 2-2: RETURNED for the caller to flush after ITS commit, never
      // emitted here — this runs inside the caller's transaction.
      expect(pending).toEqual([{ via: 'send', name: 'trigger.created', payload: expect.objectContaining({ triggerId: row.triggerId, organizationId: ORG_ID }) as unknown }]);
      expect(events.sendMessage).not.toHaveBeenCalled();
    });
  });
});
