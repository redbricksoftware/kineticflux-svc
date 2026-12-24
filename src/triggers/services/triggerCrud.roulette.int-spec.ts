/**
 * Real-Postgres integration coverage for the roulette fixes in TriggerCrudService
 * that a mocked repository CANNOT prove:
 *
 *  - 2-1 (SecretRef rows join the caller's transaction): the only way to show
 *    "the rows are GONE after a rollback" is to let Postgres actually roll them
 *    back. A mocked repo records that an `em` was passed; only a real database
 *    shows that passing it is what makes the rollback reach the rows.
 *
 *  - 2-2 (post-commit emission): paired with the above — a rolled-back graph
 *    save must leave NO consumer holding a trigger.created for a row that never
 *    committed. Asserted through the real TriggerSyncService, which is how
 *    FlowService.update reaches this code.
 *
 *  - 2-4 (DELETE → POST): per-vertex uniqueness is a DB object, and the schema's
 *    `ux_triggers_flow_vertex_live` is PARTIAL (`WHERE "deletedDate" IS NULL`).
 *    Whether a soft-deleted row still reserves its vertex is decided by
 *    Postgres, not by TypeScript — and the `Trigger` entity's `@Unique`
 *    decorator claims a TOTAL constraint no database actually has, so reading
 *    the entity would give the wrong answer.
 *
 *  - 2-8 (unique-violation → 409): pins the mapping against the REAL pg driver
 *    error shape. This is not theoretical — the first cut of the mapper keyed
 *    on the entity's constraint NAME and silently failed here, because the
 *    driver reports the real index (`ux_triggers_flow_vertex_live`).
 *
 * Connects to the configured, already-migrated `kineticflux_svc_test` DB.
 * Mirrors flow.service.roulette.int-spec.ts.
 */
import type { TriggerPollScheduler } from './triggerPollScheduler.service.js';
import { config as loadEnv } from 'dotenv';
loadEnv();

import { randomUUID } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule, getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { COMPONENT_NODE_TYPE, Flow, FlowVersion, Organization, SecretRef, Trigger, TriggerKindENUM, User, type FlowGraph } from '@kineticflux/shared-dto';
import { ENTITIES } from '../../app.module.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { firstStatements, LOCKS_THE_VAULT, startVaultPod, type VaultPod } from '../../../test/helpers/vaultPod.js';
import { FlowService } from '../../flows/services/flow.service.js';
import type { ArtifactValidationService } from '../../artifacts/services/artifact-validation.service.js';
import type { FlowGraphValidator } from '../../flows/services/flowGraph.validator.js';
import { FlowVersionService } from '../../flows/services/flowVersion.service.js';
import type { StaticNeedValidationService } from '../../tiers/services/static-need-validation.service.js';
import { TriggerCrudService } from './triggerCrud.service.js';
import { TriggerSyncService } from './triggerSync.service.js';

let moduleRef: TestingModule;
let ds: DataSource;
let orgRepo: Repository<Organization>;
let userRepo: Repository<User>;
let flowRepo: Repository<Flow>;
let versionRepo: Repository<FlowVersion>;
let triggerRepo: Repository<Trigger>;
let secretRefRepo: Repository<SecretRef>;

let orgId: string;
let userId: string;
let flowId: string;

let events: { sendMessage: jest.Mock; emit: jest.Mock };
let crud: TriggerCrudService;
let sync: TriggerSyncService;

/** The service that the application has, on this database and the Vault of the tier. */
let pod: VaultPod;
let realSecretRefService: SecretRefService;

const webhookGraph = (vertexIds: string[]): FlowGraph => ({
  nodes: vertexIds.map((id) => ({ id, type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'generic.webhook_trigger' } })),
  edges: [],
  viewport: { x: 0, y: 0, zoom: 1 },
});

/** Every trigger row for the test flow, INCLUDING soft-deleted tombstones. */
async function allTriggerRows(): Promise<Trigger[]> {
  return triggerRepo.find({ where: { organizationId: orgId, flowId }, withDeleted: true, order: { vertexId: 'ASC' } });
}

beforeAll(async () => {
  moduleRef = await Test.createTestingModule({
    imports: [
      TypeOrmModule.forRoot({
        type: 'postgres',
        host: process.env.DB_HOST ?? 'localhost',
        port: Number(process.env.DB_PORT ?? 5432),
        username: process.env.DB_USER ?? 'postgres',
        password: process.env.DB_PASSWORD ?? 'postgres',
        database: process.env.DB_NAME ?? 'kineticflux_svc_test',
        entities: ENTITIES,
        // No migrationsRun: the schema this suite depends on
        // (ux_triggers_flow_vertex_live) is in the squashed baseline, so the
        // configured, already-migrated kineticflux_svc_test carries it.
        synchronize: false,
        logging: false,
      }),
      TypeOrmModule.forFeature([Organization, User, Flow, FlowVersion, Trigger, SecretRef]),
    ],
  }).compile();

  ds = moduleRef.get(DataSource);
  pod = await startVaultPod();
  realSecretRefService = pod.secrets;
  orgRepo = moduleRef.get(getRepositoryToken(Organization));
  userRepo = moduleRef.get(getRepositoryToken(User));
  flowRepo = moduleRef.get(getRepositoryToken(Flow));
  versionRepo = moduleRef.get(getRepositoryToken(FlowVersion));
  triggerRepo = moduleRef.get(getRepositoryToken(Trigger));
  secretRefRepo = moduleRef.get(getRepositoryToken(SecretRef));

  const suffix = randomUUID().slice(0, 8);
  const org = await orgRepo.save(orgRepo.create({ name: `roulette-trigcrud-${suffix}`, slug: `roulette-trigcrud-${suffix}` }));
  orgId = org.organizationId;
  const user = await userRepo.save(userRepo.create({ emailOrUserName: `roulette-trigcrud-${suffix}@example.com`, name: 'Roulette TrigCrud' }));
  userId = user.userId;
  const flow = await flowRepo.save(flowRepo.create({ organizationId: orgId, name: 'roulette-trigcrud-flow' }));
  flowId = flow.flowId;
  const v1 = await versionRepo.save(versionRepo.create({ organizationId: orgId, flowId, versionNumber: 1, data: webhookGraph([]), createdByUserId: userId }));
  await flowRepo.update({ flowId }, { publishedVersionId: v1.flowVersionId, draftVersionId: v1.flowVersionId });
}, 180_000);

beforeEach(() => {
  events = { sendMessage: jest.fn().mockResolvedValue(undefined), emit: jest.fn().mockReturnValue(true) };
  crud = new TriggerCrudService(
    triggerRepo,
    triggerRepo, // the 'read' replica points at the same DB in this tier
    flowRepo,
    realSecretRefService,
    events as unknown as KFEventEmitterV2,
    ds,
    {} as unknown as TriggerPollScheduler,
    orgRepo,
  );
  sync = new TriggerSyncService(triggerRepo, crud, events as unknown as KFEventEmitterV2);
});

afterEach(async () => {
  // Triggers FK secret_refs ON DELETE RESTRICT, so drop the trigger rows first.
  await ds.query(`DELETE FROM "triggers" WHERE "organizationId" = $1`, [orgId]);
  await ds.query(`DELETE FROM "secret_refs" WHERE "organizationId" = $1`, [orgId]);
});

afterAll(async () => {
  if (ds?.isInitialized) {
    await ds.query(`DELETE FROM "triggers" WHERE "organizationId" = $1`, [orgId]).catch(() => undefined);
    await ds.query(`DELETE FROM "secret_refs" WHERE "organizationId" = $1`, [orgId]).catch(() => undefined);
    await ds.query(`DELETE FROM "flows" WHERE "organizationId" = $1`, [orgId]).catch(() => undefined);
    await ds.query(`DELETE FROM "users" WHERE "userId" = $1`, [userId]).catch(() => undefined);
    await ds.query(`DELETE FROM "organizations" WHERE "organizationId" = $1`, [orgId]).catch(() => undefined);
  }
  await pod?.close();
  await moduleRef?.close();
});

// ─── 2-1 + 2-2: a rollback leaves NO SecretRef row and NO emitted event ──────

describe('createForVertex — rollback leaves nothing behind (roulette 2-1/2-2, real Postgres)', () => {
  it('rolls back the Trigger row AND its SecretRef rows when the enclosing transaction throws', async () => {
    const secretsBefore = await secretRefRepo.count({ where: { organizationId: orgId } });

    await expect(
      realSecretRefService.transactionWithNewSecrets(orgId, {}, userId, async (em, secrets) => {
        await crud.createForVertex(em, secrets, orgId, flowId, 'v-rollback', userId);
        throw new Error('later step in the graph save failed');
      }),
    ).rejects.toThrow('later step in the graph save failed');

    // The regression: without the `em`, these SecretRef rows were committed on
    // their own connection and outlived the rollback, pointing at live Vault
    // material with no owning trigger.
    expect(await secretRefRepo.count({ where: { organizationId: orgId } })).toBe(secretsBefore);
    expect(await allTriggerRows()).toHaveLength(0);
  });

  it('emits NOTHING when the enclosing transaction rolls back', async () => {
    await expect(
      realSecretRefService.transactionWithNewSecrets(orgId, {}, userId, async (em, secrets) => {
        await crud.createForVertex(em, secrets, orgId, flowId, 'v-rollback-evt', userId);
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    expect(events.sendMessage).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalled();
  });

  it('through TriggerSyncService (the FlowService.update path): a failed graph save leaves no trigger, no secret, no event', async () => {
    const secretsBefore = await secretRefRepo.count({ where: { organizationId: orgId } });

    await expect(
      realSecretRefService.transactionWithNewSecrets(orgId, {}, userId, async (em, secrets) => {
        await sync.rebuildForFlow(em, secrets, orgId, flowId, webhookGraph(['wh-a', 'wh-b']), userId);
        // Stands in for anything that can fail later in FlowService.update's
        // transaction (the response reload, a bad schedule vertex, …).
        throw new Error('graph save failed after trigger sync');
      }),
    ).rejects.toThrow('graph save failed after trigger sync');

    expect(await allTriggerRows()).toHaveLength(0);
    expect(await secretRefRepo.count({ where: { organizationId: orgId } })).toBe(secretsBefore);
    expect(events.sendMessage).not.toHaveBeenCalled();
  });

  it('NEGATIVE CONTROL — the same sync on a COMMITTED transaction does persist rows and secrets', async () => {
    // Without this, the three rollback assertions above would pass just as well
    // against a createForVertex that silently wrote nothing at all.
    const reconcile = await realSecretRefService.transactionWithNewSecrets(orgId, {}, userId, (em, secrets) => sync.rebuildForFlow(em, secrets, orgId, flowId, webhookGraph(['wh-c']), userId));

    expect(await allTriggerRows()).toHaveLength(1);
    expect(await secretRefRepo.count({ where: { organizationId: orgId } })).toBe(2); // signing + polling
    // The event exists — it is simply the CALLER's to flush, post-commit.
    expect(reconcile.events).toEqual([expect.objectContaining({ name: 'trigger.created' })]);
    expect(events.sendMessage).not.toHaveBeenCalled();
  });
});

describe('every transaction that makes secrets locks the vault before anything else (svc-928-02, real Postgres)', () => {
  it('create, rotate, a supplied secret, and the sync of a graph', async () => {
    let triggerId = '';
    const made = await firstStatements(pod, async () => {
      ({ triggerId } = await crud.create(orgId, flowId, { vertexId: 'v-order', kind: TriggerKindENUM.WEBHOOK }, userId));
    });
    expect(made).toEqual([LOCKS_THE_VAULT]);
    // The others are the deletions of the secrets before, which need no vault.
    const rotated = await firstStatements(pod, () => crud.update(orgId, flowId, triggerId, { rotateSecret: true, rotatePollingSecret: true }, userId));
    expect(rotated[0]).toEqual(LOCKS_THE_VAULT);
    await triggerRepo.update({ triggerId, organizationId: orgId }, { config: { signatureStrategy: 'HMAC_SHA256', secretProvenance: 'VENDOR_MINTED' } });
    const supplied = await firstStatements(pod, () => crud.setSigningSecret(orgId, flowId, triggerId, 'of the vendor', userId));
    expect(supplied[0]).toEqual(LOCKS_THE_VAULT);
    // It finds out that it needs secrets, and begins again.
    const synced = await firstStatements(pod, () => realSecretRefService.transactionWithNewSecrets(orgId, {}, userId, (em, secrets) => sync.rebuildForFlow(em, secrets, orgId, flowId, webhookGraph(['v-order', 'v-new']), userId)));
    expect(synced).toEqual([LOCKS_THE_VAULT, LOCKS_THE_VAULT]);
  });
});

describe('FlowService on real secrets (svc-928-02, svc-919-08, real Postgres)', () => {
  it('create, duplicate, update, publish and revert lock the vault before anything else, and name the secrets after the flow', async () => {
    const validator = { validateStructure: () => [], validateCompleteness: () => Promise.resolve([]), validate: () => Promise.resolve([]), sanitizeForTemplate: (d: unknown) => d, findWarnings: () => [] } as unknown as FlowGraphValidator;
    const artifacts = { validateForSave: () => Promise.resolve({ errors: [], warnings: [] }) } as unknown as ArtifactValidationService;
    const staticNeeds = { validateForPublish: () => Promise.resolve([]) } as unknown as StaticNeedValidationService;
    const flows = new FlowService(flowRepo, versionRepo, ds, validator, events as unknown as KFEventEmitterV2, new FlowVersionService(versionRepo, versionRepo), artifacts, sync, staticNeeds, realSecretRefService);
    const statements = async <T>(run: () => Promise<T>): Promise<T> => {
      let result!: T;
      const first = await firstStatements(pod, async () => {
        result = await run();
      });
      expect(first.length).toBeGreaterThan(0);
      expect(first).toEqual(first.map(() => LOCKS_THE_VAULT));
      return result;
    };
    const namedAfter = async (id: string) => {
      const names = (await secretRefRepo.find({ where: { organizationId: orgId } })).map((r) => r.name).filter((n) => n.includes(id));
      expect(names.length).toBeGreaterThan(0);
    };

    const flow = await statements(() => flows.create(orgId, { name: 'of the order', data: webhookGraph(['v1']) }, userId));
    await namedAfter(flow.flowId);
    const copy = await statements(() => flows.duplicate(orgId, flow.flowId, userId));
    expect(copy.flowId).not.toBe(flow.flowId);
    await namedAfter(copy.flowId);
    await statements(() => flows.update(orgId, flow.flowId, { data: webhookGraph(['v1', 'v2']) }, userId));
    await statements(() => flows.publish(orgId, flow.flowId, userId));
    const { flowVersionId } = await versionRepo.findOneByOrFail({ flowId: flow.flowId, organizationId: orgId, versionNumber: 1 });
    await statements(() => flows.revert(orgId, flow.flowId, flowVersionId, userId));
  });
});

describe('update (real Postgres)', () => {
  it('waits for another change of the trigger, and keeps it (svc-116-02)', async () => {
    const { triggerId } = await crud.create(orgId, flowId, { vertexId: 'v-both', kind: TriggerKindENUM.WEBHOOK }, userId);
    const where = { triggerId, organizationId: orgId };
    const other = ds.createQueryRunner();
    await other.startTransaction();
    try {
      const { config } = await triggerRepo.findOneByOrFail(where);
      await other.manager.update(Trigger, where, { config: { ...config, maxBodyBytes: 4_321 } });
      const patched = crud.update(orgId, flowId, triggerId, { config: { captureBody: false } }, userId).then(
        () => null,
        (err: unknown) => err,
      );
      const isWaiting = async () => (await ds.query<unknown[]>(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND "wait_event_type" = 'Lock' AND "query" LIKE '%"triggers"%'`)).length > 0;
      for (let i = 0; i < 250 && !(await isWaiting()); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
      expect(await isWaiting()).toBe(true);
      await other.commitTransaction();
      expect(await patched).toBeNull();
      expect((await triggerRepo.findOneByOrFail(where)).config).toMatchObject({ maxBodyBytes: 4_321, captureBody: false });
    } finally {
      if (other.isTransactionActive) await other.rollbackTransaction();
      await other.release();
    }
  });
});

// ─── 2-4: DELETE → POST on the same vertex ───────────────────────────────────

describe('softDelete — the vertex is released for a fresh trigger (roulette 2-4, real Postgres)', () => {
  it('DELETE then POST on the same vertex succeeds and yields a NEW triggerId', async () => {
    const first = await crud.create(orgId, flowId, { vertexId: 'v-recreate', kind: TriggerKindENUM.WEBHOOK }, userId);

    await crud.softDelete(orgId, flowId, first.triggerId, userId);

    // Before the partial unique index this threw TRIGGER_VERTEX_TAKEN forever,
    // with no API to undo it.
    const second = await crud.create(orgId, flowId, { vertexId: 'v-recreate', kind: TriggerKindENUM.WEBHOOK }, userId);

    expect(second.triggerId).not.toBe(first.triggerId);
    // A deleted webhook URL (which embeds the triggerId) must stay dead.
    expect(second.signingSecret).not.toBe(first.signingSecret);
  });

  it('the tombstone and the new live row coexist on the same (flowId, vertexId)', async () => {
    const first = await crud.create(orgId, flowId, { vertexId: 'v-coexist', kind: TriggerKindENUM.WEBHOOK }, userId);
    await crud.softDelete(orgId, flowId, first.triggerId, userId);
    await crud.create(orgId, flowId, { vertexId: 'v-coexist', kind: TriggerKindENUM.WEBHOOK }, userId);

    // Proves the index is genuinely PARTIAL — a total unique constraint could
    // not hold both of these rows.
    const withTombstone = await allTriggerRows();
    expect(withTombstone).toHaveLength(2);
    expect(withTombstone.filter((r) => r.standardFields.deletedDate != null)).toHaveLength(1);
  });

  it('a deleted trigger disappears from list() and findOne()', async () => {
    const created = await crud.create(orgId, flowId, { vertexId: 'v-gone', kind: TriggerKindENUM.WEBHOOK }, userId);

    expect(await crud.list(orgId, flowId)).toHaveLength(1);

    await crud.softDelete(orgId, flowId, created.triggerId, userId);

    // It used to still be returned by both, and PATCH enabled=true could
    // resurrect it AFTER trigger.deleted had been announced.
    expect(await crud.list(orgId, flowId)).toHaveLength(0);
    await expect(crud.findOne(orgId, flowId, created.triggerId)).rejects.toThrow(/not found/i);
    await expect(crud.findByVertex(orgId, flowId, 'v-gone')).rejects.toThrow(/No trigger for vertex/);
  });

  it('a deleted trigger cannot be resurrected through update()', async () => {
    const created = await crud.create(orgId, flowId, { vertexId: 'v-nozombie', kind: TriggerKindENUM.WEBHOOK }, userId);
    await crud.softDelete(orgId, flowId, created.triggerId, userId);

    await expect(crud.update(orgId, flowId, created.triggerId, { enabled: true }, userId)).rejects.toThrow(/not found/i);
  });

  it('TriggerSyncService re-materializes the vertex on the next graph save (no 23505 taking the save down)', async () => {
    const created = await crud.create(orgId, flowId, { vertexId: 'v-resync', kind: TriggerKindENUM.WEBHOOK }, userId);
    await crud.softDelete(orgId, flowId, created.triggerId, userId);

    // The vertex is still on the canvas, so the reconcile treats it as a vertex
    // with no trigger row and provisions a fresh one — the failure mode a TOTAL
    // unique constraint would have produced here is a 23505 aborting the whole
    // graph save.
    const reconcile = await realSecretRefService.transactionWithNewSecrets(orgId, {}, userId, (em, secrets) => sync.rebuildForFlow(em, secrets, orgId, flowId, webhookGraph(['v-resync']), userId));

    expect(reconcile.secrets).toHaveLength(1);
    const live = await triggerRepo.find({ where: { organizationId: orgId, flowId } });
    expect(live).toHaveLength(1);
    expect(live[0].triggerId).not.toBe(created.triggerId);
  });
});

// ─── a change of the row between the read and the write ──────────────────────

describe('a change that comes in between is kept (svc-116-02, real Postgres)', () => {
  /** `change` happens after the request has read the row, and before it begins to write. */
  const crudWith = (change: () => Promise<unknown>): TriggerCrudService => {
    const repository = Object.assign(Object.create(triggerRepo) as Repository<Trigger>, {
      findOne: async (options: Parameters<typeof triggerRepo.findOne>[0]) => {
        const row = await triggerRepo.findOne(options);
        await change();
        return row;
      },
    });
    return new TriggerCrudService(repository, triggerRepo, flowRepo, realSecretRefService, events as unknown as KFEventEmitterV2, ds, {} as unknown as TriggerPollScheduler, orgRepo);
  };
  const live = (triggerId: string) => triggerRepo.findOneOrFail({ where: { triggerId, organizationId: orgId }, withDeleted: true });

  it('a PATCH of the name, against a new secret and other event types', async () => {
    const { triggerId } = await crud.create(orgId, flowId, { vertexId: 'v-between', kind: TriggerKindENUM.WEBHOOK }, userId);
    let rotated: string | null = null;
    await crudWith(async () => {
      rotated = (await crud.update(orgId, flowId, triggerId, { rotateSecret: true, config: { eventTypes: ['paid'] } }, userId)).signingSecretRefId;
    }).update(orgId, flowId, triggerId, { name: 'renamed', config: { maxBodyBytes: 1000 } }, userId);
    expect(await live(triggerId)).toMatchObject({ name: 'renamed', signingSecretRefId: rotated, config: { eventTypes: ['paid'], maxBodyBytes: 1000 } });
  });

  it('two rotations at once leave one secret, and none that belongs to no trigger', async () => {
    const { triggerId } = await crud.create(orgId, flowId, { vertexId: 'v-rotate2', kind: TriggerKindENUM.WEBHOOK }, userId);
    await crudWith(() => crud.update(orgId, flowId, triggerId, { rotateSecret: true }, userId)).update(orgId, flowId, triggerId, { rotateSecret: true }, userId);
    const row = await live(triggerId);
    const refs = await secretRefRepo.find({ where: { organizationId: orgId } });
    expect(refs.map((ref) => ref.secretRefId).sort()).toEqual([row.signingSecretRefId, row.pollingSecretRefId].sort());
  });

  it('a secret of the vendor, against a new name', async () => {
    const { triggerId } = await crud.create(orgId, flowId, { vertexId: 'v-vendor', kind: TriggerKindENUM.WEBHOOK }, userId);
    await triggerRepo.update({ triggerId, organizationId: orgId }, { config: { signatureStrategy: 'HMAC_SHA256', secretProvenance: 'VENDOR_MINTED' } });
    await crudWith(() => triggerRepo.update({ triggerId, organizationId: orgId }, { name: 'meanwhile', config: { signatureStrategy: 'HMAC_SHA256', secretProvenance: 'VENDOR_MINTED', eventTypes: ['paid'] } })).setSigningSecret(
      orgId,
      flowId,
      triggerId,
      'of the vendor',
      userId,
    );
    expect(await live(triggerId)).toMatchObject({ name: 'meanwhile', config: { eventTypes: ['paid'] } });
  });

  it('a deletion leaves the rest of the row alone, and a PATCH after it finds nothing', async () => {
    const { triggerId } = await crud.create(orgId, flowId, { vertexId: 'v-del', kind: TriggerKindENUM.WEBHOOK }, userId);
    const patch = crudWith(() => crudWith(() => triggerRepo.update({ triggerId, organizationId: orgId }, { name: 'meanwhile' })).softDelete(orgId, flowId, triggerId, userId)).update(orgId, flowId, triggerId, { enabled: true }, userId);
    await expect(patch).rejects.toThrow(/not found/i);
    expect(await live(triggerId)).toMatchObject({ name: 'meanwhile', enabled: false });
  });

  it('a save of the flow keeps the time that the poller sets meanwhile', async () => {
    const graph = (overlapPolicy: string): FlowGraph => ({
      ...webhookGraph([]),
      nodes: [{ id: 'v-poll', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'generic.schedule_trigger', mode: 'cron', cron: '0 9 * * *', timezone: 'UTC', overlapPolicy } }],
    });
    const save = (overlapPolicy: string, afterRead?: () => Promise<unknown>) =>
      realSecretRefService.transactionWithNewSecrets(orgId, {}, userId, (em, secrets) => {
        const find = em.find.bind(em);
        jest.spyOn(em, 'find').mockImplementation(async (...args: Parameters<typeof em.find>) => {
          const rows = await find(...args);
          await afterRead?.();
          return rows;
        });
        return sync.rebuildForFlow(em, secrets, orgId, flowId, graph(overlapPolicy), userId);
      });
    await save('SKIP');
    const [{ triggerId }] = await allTriggerRows();
    const next = new Date('2030-01-01T09:00:00Z');
    let polled: Promise<unknown> | undefined;
    await save('ALLOW', () => {
      polled = triggerRepo.update({ triggerId, organizationId: orgId }, { nextFireAt: next });
      // Time for it to be written, unless it has to wait for the save.
      return new Promise((resolve) => setTimeout(resolve, 300));
    });
    await polled;
    expect(await live(triggerId)).toMatchObject({ nextFireAt: next, config: { overlapPolicy: 'ALLOW' } });
  });
});

// ─── 2-8: a real 23505 becomes a 409, not a 500 ──────────────────────────────

describe('duplicate vertex — a REAL unique violation surfaces as 409 (roulette 2-8, real Postgres)', () => {
  it('maps the pg driver 23505 on the per-vertex index to TRIGGER_VERTEX_TAKEN', async () => {
    await crud.create(orgId, flowId, { vertexId: 'v-race', kind: TriggerKindENUM.WEBHOOK }, userId);

    // Bypasses the precheck to reach the INSERT exactly as the loser of a race
    // does — the window the precheck can never close on its own.
    await expect(realSecretRefService.transactionWithNewSecrets(orgId, {}, userId, (em, secrets) => crud.createForVertex(em, secrets, orgId, flowId, 'v-race', userId))).rejects.toBeInstanceOf(ConflictException);
  });

  it('the precheck itself still answers 409 for the ordinary (non-raced) duplicate', async () => {
    await crud.create(orgId, flowId, { vertexId: 'v-dup', kind: TriggerKindENUM.WEBHOOK }, userId);

    await expect(crud.create(orgId, flowId, { vertexId: 'v-dup', kind: TriggerKindENUM.WEBHOOK }, userId)).rejects.toMatchObject({ response: { code: 'TRIGGER_VERTEX_TAKEN' } });
  });
});

// ─── 2-3: the SCHEDULE create commits its scalar patch atomically ────────────

describe('SCHEDULE create — the scalar patch commits with the row (roulette 2-3, real Postgres)', () => {
  it('an enabled:false schedule is committed disabled, in one transaction', async () => {
    const created = await crud.create(
      orgId,
      flowId,
      {
        vertexId: 'v-sched',
        kind: TriggerKindENUM.SCHEDULE,
        name: 'Nightly',
        enabled: false,
        scheduleConfig: { mode: 'cron', cron: '0 9 * * *', timezone: 'UTC', overlapPolicy: 'SKIP' },
      } as never,
      userId,
    );

    // The poller claims on `enabled = true` + a due nextFireAt, so the old
    // commit-then-patch sequence left a disabled-by-request schedule briefly
    // firable.
    const row = await triggerRepo.findOneOrFail({ where: { triggerId: created.triggerId, organizationId: orgId } });
    expect(row.enabled).toBe(false);
    expect(row.name).toBe('Nightly');
    expect(row.nextFireAt).not.toBeNull();
  });
});
