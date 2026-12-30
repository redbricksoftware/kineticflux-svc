/**
 * Real-Postgres integration coverage for the roulette fixes in FlowService that
 * the mocked unit suite cannot fully prove:
 *
 *  - F4 (keyset pagination): the SQL itself — the `(updatedDate, flowId)` Postgres
 *    row-value comparison, the raw `f."updatedDate"` order, and the embedded
 *    standardFields select — only executes against a real database. Proves stable
 *    paging across an interleaved edit (no duplicate/skip) and a deterministic
 *    tie-break on equal updatedDate. Unit tests mock the QueryBuilder, so a typo
 *    in the keyset predicate would pass there and only surface here.
 *
 *  - F2 (post-commit event emission): the transaction ACTUALLY rolls back its
 *    writes when a step throws AFTER the writes, and NO event reaches the emitter
 *    — the mocked-transaction unit test can only approximate this.
 *
 * Connects to the configured, migrated `kineticflux_svc_test` DB (mirrors
 * runs-data-model.smoke.int-spec.ts). Collaborators FlowService doesn't need for
 * these paths are stubbed; createNewVersion is stubbed to a REAL flow_versions
 * insert so it participates in (and rolls back with) the transaction.
 */
import { config as loadEnv } from 'dotenv';
loadEnv();

import { randomUUID } from 'node:crypto';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule, getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { Flow, FlowVersion, Organization, SecretKindENUM, SecretMadeForENUM, SecretRef, User, type FlowGraph } from '@kineticflux/shared-dto';
import { ENTITIES } from '../../app.module.js';
import { FlowService } from './flow.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { FlowGraphValidator } from './flowGraph.validator.js';
import { FlowVersionService } from './flowVersion.service.js';
import { ArtifactValidationService } from '../../artifacts/services/artifact-validation.service.js';
import { StaticNeedValidationService } from '../../tiers/services/static-need-validation.service.js';
import { TriggerSyncService } from '../../triggers/services/triggerSync.service.js';
import { fakeTransactionWithNewSecrets } from '../../../test/helpers/newSecrets.js';
import type { SecretRefService } from '../../secretRefs/services/secretRef.service.js';

const EMPTY_GRAPH: FlowGraph = { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };

let moduleRef: TestingModule;
let ds: DataSource;
let orgRepo: Repository<Organization>;
let userRepo: Repository<User>;
let flowRepo: Repository<Flow>;
let versionRepo: Repository<FlowVersion>;

let orgId: string;
let userId: string;

/** Stub collaborators FlowService's listForOrg/update paths don't exercise. */
function stubValidator(): FlowGraphValidator {
  return {
    validateStructure: () => [],
    validateCompleteness: () => Promise.resolve([]),
    validate: () => Promise.resolve([]),
    sanitizeForTemplate: (d: unknown) => d,
  } as unknown as FlowGraphValidator;
}
const stubArtifact = { validateForSave: () => Promise.resolve({ errors: [], warnings: [] }) } as unknown as ArtifactValidationService;
const stubStaticNeed = { validateForPublish: () => Promise.resolve([]) } as unknown as StaticNeedValidationService;

/** createNewVersion → a REAL flow_versions insert on the transaction's em, so it commits/rolls back with the txn. */
const realFlowVersionService = {
  lastStoredSteps: jest.fn().mockResolvedValue([]),
  createNewVersion: async (em: EntityManager, o: { organizationId: string; flowId: string; createdByUserId: string; data: FlowGraph; overrideVersionNumber?: number }) => {
    const next = o.overrideVersionNumber ?? (await em.createQueryBuilder(FlowVersion, 'v').select('COALESCE(MAX(v.versionNumber), 0) + 1', 'n').where('v.flowId = :flowId', { flowId: o.flowId }).getRawOne<{ n: number }>())!.n;
    return em.save(FlowVersion, { organizationId: o.organizationId, flowId: o.flowId, versionNumber: Number(next), data: o.data, createdByUserId: o.createdByUserId });
  },
} as unknown as FlowVersionService;

function makeSut(overrides: { events?: { emit: jest.Mock; sendMessage: jest.Mock }; triggerSync?: { rebuildForFlow: jest.Mock } } = {}) {
  const events = overrides.events ?? { emit: jest.fn().mockReturnValue(true), sendMessage: jest.fn().mockResolvedValue(undefined) };
  const triggerSync = overrides.triggerSync ?? { rebuildForFlow: jest.fn().mockResolvedValue({ secrets: [], events: [] }) };
  const sut = new FlowService(flowRepo, versionRepo, ds, stubValidator(), events as unknown as KFEventEmitterV2, realFlowVersionService, stubArtifact, triggerSync as unknown as TriggerSyncService, stubStaticNeed, {
    transactionWithNewSecrets: fakeTransactionWithNewSecrets(
      (work) => ds.transaction(work),
      () => Promise.reject(new Error('no secrets here')),
    ),
  } as unknown as SecretRefService);
  return { sut, events, triggerSync };
}

/** Insert a flow + its v1 version, wire both pointers, and force updatedDate. */
async function seedFlow(name: string, updatedDate: Date): Promise<string> {
  const flow = await flowRepo.save(flowRepo.create({ organizationId: orgId, name }));
  const v1 = await versionRepo.save(versionRepo.create({ organizationId: orgId, flowId: flow.flowId, versionNumber: 1, data: EMPTY_GRAPH, createdByUserId: userId }));
  await flowRepo.update({ flowId: flow.flowId }, { publishedVersionId: v1.flowVersionId, draftVersionId: v1.flowVersionId });
  // @UpdateDateColumn is app-set on save; a raw UPDATE pins the exact instant the
  // keyset order depends on (bypasses TypeORM's auto-stamp).
  await ds.query(`UPDATE "flows" SET "updatedDate" = $1, "createdDate" = $1 WHERE "flowId" = $2`, [updatedDate, flow.flowId]);
  return flow.flowId;
}

async function bumpUpdatedDate(flowId: string, updatedDate: Date): Promise<void> {
  await ds.query(`UPDATE "flows" SET "updatedDate" = $1 WHERE "flowId" = $2`, [updatedDate, flowId]);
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
        synchronize: false,
        logging: false,
      }),
      TypeOrmModule.forFeature([Organization, User, Flow, FlowVersion]),
    ],
  }).compile();

  ds = moduleRef.get(DataSource);
  orgRepo = moduleRef.get(getRepositoryToken(Organization));
  userRepo = moduleRef.get(getRepositoryToken(User));
  flowRepo = moduleRef.get(getRepositoryToken(Flow));
  versionRepo = moduleRef.get(getRepositoryToken(FlowVersion));

  const suffix = randomUUID().slice(0, 8);
  const org = await orgRepo.save(orgRepo.create({ name: `roulette-flowsvc-${suffix}`, slug: `roulette-flowsvc-${suffix}` }));
  orgId = org.organizationId;
  const user = await userRepo.save(userRepo.create({ emailOrUserName: `roulette-flowsvc-${suffix}@example.com`, name: 'Roulette FlowSvc' }));
  userId = user.userId;
}, 120_000);

afterAll(async () => {
  if (ds?.isInitialized) {
    // flows CASCADE their flow_versions; then remove the user + org.
    await ds.query(`DELETE FROM "flows" WHERE "organizationId" = $1`, [orgId]).catch(() => undefined);
    await ds.query(`DELETE FROM "users" WHERE "userId" = $1`, [userId]).catch(() => undefined);
    await ds.query(`DELETE FROM "organizations" WHERE "organizationId" = $1`, [orgId]).catch(() => undefined);
  }
  await moduleRef?.close();
});

afterEach(async () => {
  // Each test seeds its own flows; wipe them (cascades versions) between tests.
  await ds.query(`DELETE FROM "flows" WHERE "organizationId" = $1`, [orgId]);
});

// ─── F4: keyset pagination against real SQL ──────────────────────────────────

describe('FlowService.listForOrg — keyset pagination (roulette-F4, real Postgres)', () => {
  const T = (min: number) => new Date(Date.UTC(2026, 0, 1, 0, min, 0));

  it('orders by (updatedDate DESC, flowId DESC) and pages deterministically via the cursor', async () => {
    const a = await seedFlow('A', T(30));
    const b = await seedFlow('B', T(20));
    const c = await seedFlow('C', T(10));

    const page1 = await makeSut().sut.listForOrg(orgId, 2);
    expect(page1.items.map((r) => r.flowId)).toEqual([a, b]); // newest first
    expect(page1.nextCursor).not.toBeNull();

    const page2 = await makeSut().sut.listForOrg(orgId, 2, page1.nextCursor!);
    expect(page2.items.map((r) => r.flowId)).toEqual([c]);
    expect(page2.nextCursor).toBeNull();

    // No id appears on both pages — the seek boundary is exclusive.
    expect(new Set([...page1.items, ...page2.items].map((r) => r.flowId)).size).toBe(3);
  });

  it('a row edited between pages is never duplicated onto the next page (keyset stability)', async () => {
    const a = await seedFlow('A', T(30));
    const b = await seedFlow('B', T(20));
    const c = await seedFlow('C', T(10));

    const page1 = await makeSut().sut.listForOrg(orgId, 2);
    expect(page1.items.map((r) => r.flowId)).toEqual([a, b]);

    // Interleaved edit: C (was oldest, unseen) is bumped to NEWEST. Under the old
    // offset(skip=2) paging, page 2 would skip the now-shifted top two rows and
    // re-return B — a DUPLICATE. Under keyset, page 2 seeks strictly below the
    // page-1 boundary (B's tuple), so B can never reappear.
    await bumpUpdatedDate(c, T(40));

    const page2 = await makeSut().sut.listForOrg(orgId, 2, page1.nextCursor!);
    const page2Ids = page2.items.map((r) => r.flowId);
    expect(page2Ids).not.toContain(a); // already delivered on page 1
    expect(page2Ids).not.toContain(b); // already delivered on page 1 — the offset bug
  });

  it('breaks ties on equal updatedDate deterministically (flowId DESC), with no duplicate/skip across pages', async () => {
    const same = T(15);
    // Three rows share updatedDate; flowId DESC is the total-order tiebreaker.
    const ids = [await seedFlow('t1', same), await seedFlow('t2', same), await seedFlow('t3', same)];
    const expectedOrder = [...ids].sort((x, y) => (x < y ? 1 : -1)); // flowId DESC

    const p1 = await makeSut().sut.listForOrg(orgId, 1);
    const p2 = await makeSut().sut.listForOrg(orgId, 1, p1.nextCursor!);
    const p3 = await makeSut().sut.listForOrg(orgId, 1, p2.nextCursor!);

    const seen = [...p1.items, ...p2.items, ...p3.items].map((r) => r.flowId);
    expect(seen).toEqual(expectedOrder); // deterministic tie order, every row once
    expect(new Set(seen).size).toBe(3); // no duplicate, no skip
    expect(p3.nextCursor).toBeNull();
  });

  it('skips no row that is microseconds from the end of a page (svc-058-05)', async () => {
    const ids: string[] = [];
    for (const micros of ['999', '500', '001']) {
      const flowId = await seedFlow(micros, T(15));
      await ds.query(`UPDATE "flows" SET "updatedDate" = $1::timestamptz WHERE "flowId" = $2`, [`2026-01-01T00:15:00.123${micros}Z`, flowId]);
      ids.push(flowId);
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: Awaited<ReturnType<FlowService['listForOrg']>> = await makeSut().sut.listForOrg(orgId, 1, cursor ?? undefined);
      seen.push(...page.items.map((r) => r.flowId));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual(ids);
  });

  it('gives the component ids of the draft, each once and in the order of its nodes (svc-058-06)', async () => {
    const node = (id: string, data: object, type = 'component') => ({ id, type, position: { x: 0, y: 0 }, data });
    const flowId = await seedFlow('ids', T(20));
    const nodes = [
      node('1', { componentId: 'slack.postMessage' }),
      node('2', { componentId: 'http.request' }),
      node('3', { componentId: 'slack.postMessage' }),
      node('4', { componentId: 'not.a.step' }, 'note'),
      node('5', {}),
      node('6', { componentId: '' }),
    ];
    await ds.query(`UPDATE "flow_versions" SET "data" = $1 WHERE "flowId" = $2`, [JSON.stringify({ nodes, edges: [] }), flowId]);
    const empty = await seedFlow('empty', T(10));
    const without = await flowRepo.save(flowRepo.create({ organizationId: orgId, name: 'no draft' }));

    const ids = new Map((await makeSut().sut.listForOrg(orgId)).items.map((r) => [r.flowId, r.componentIds]));
    expect(ids.get(flowId)).toEqual(['slack.postMessage', 'http.request']);
    expect(ids.get(empty)).toEqual([]);
    expect(ids.get(without.flowId)).toEqual([]);
  });
});

// ─── F2: events emit only after the transaction commits (real rollback) ──────

describe('FlowService.update — post-commit event emission (roulette-F2, real Postgres)', () => {
  it('rolls back the write AND emits nothing when a step after the writes throws', async () => {
    const flowId = await seedFlow('rollback-target', new Date());
    const before = await versionRepo.count({ where: { flowId } });
    const beforeFlow = await flowRepo.findOneOrFail({ where: { flowId } });

    // triggerSync runs AFTER createNewVersion + em.save(flow) + rebuildBindings,
    // inside the transaction — a throw there rolls those writes back.
    const throwingTriggerSync = { rebuildForFlow: jest.fn<Promise<never>, []>().mockRejectedValue(new Error('trigger boom')) };
    const { sut, events } = makeSut({ triggerSync: throwingTriggerSync });

    await expect(sut.update(orgId, flowId, { name: 'renamed too', data: EMPTY_GRAPH }, userId)).rejects.toThrow('trigger boom');

    // No event leaked (neither the draft/header domain events nor bindings).
    expect(events.emit).not.toHaveBeenCalled();
    expect(events.sendMessage).not.toHaveBeenCalled();

    // The DB rolled back: no new version row, draft pointer + name unchanged.
    expect(await versionRepo.count({ where: { flowId } })).toBe(before);
    const afterFlow = await flowRepo.findOneOrFail({ where: { flowId } });
    expect(afterFlow.draftVersionId).toBe(beforeFlow.draftVersionId);
    expect(afterFlow.name).toBe('rollback-target');
  });

  it('on success, the events fire AFTER the row is committed (visible on a fresh read)', async () => {
    const flowId = await seedFlow('commit-target', new Date());
    const { sut, events } = makeSut();

    await sut.update(orgId, flowId, { name: 'committed name', data: EMPTY_GRAPH }, userId);

    // Domain events fired post-commit…
    expect(events.emit).toHaveBeenCalledWith('flow.draft.updated', expect.objectContaining({ flowId, organizationId: orgId }));
    expect(events.sendMessage).toHaveBeenCalledWith('flow.updated', expect.objectContaining({ flowId, organizationId: orgId }));
    // …and the mutation is durably committed (a new draft version exists, name saved).
    const flow = await flowRepo.findOneOrFail({ where: { flowId } });
    expect(flow.name).toBe('committed name');
    const versionCount = await versionRepo.count({ where: { flowId } });
    expect(versionCount).toBe(2); // v1 seed + the new draft
  });
});

describe('FlowService — the webhook that is told of the end of the runs (svc-122-05, real Postgres)', () => {
  // An address in place of a name, so that no DNS is asked.
  const URL = 'https://8.8.8.8/hook';
  let otherOrgId: string;
  const secretOf = async (organizationId: string, fields: Partial<SecretRef> = {}): Promise<string> => {
    const name = `hook-${randomUUID()}`;
    return (await ds.getRepository(SecretRef).save({ organizationId, name, kind: SecretKindENUM.API_KEY, vaultPath: `orgs/${organizationId}/${name}`, ...fields })).secretRefId;
  };
  const stored = async (flowId: string) => {
    const { webhookUrl, webhookSecretRefId } = await flowRepo.findOneByOrFail({ flowId, organizationId: orgId });
    return [webhookUrl, webhookSecretRefId];
  };

  beforeAll(async () => {
    const name = `webhook-other-${randomUUID().slice(0, 8)}`;
    ({ organizationId: otherOrgId } = await orgRepo.save(orgRepo.create({ name, slug: name })));
  });
  afterAll(async () => {
    await ds.query(`DELETE FROM "flows" WHERE "organizationId" = $1`, [orgId]);
    await ds.query(`DELETE FROM "secret_refs" WHERE "organizationId" = ANY($1)`, [[orgId, otherOrgId]]);
    await ds.query(`DELETE FROM "organizations" WHERE "organizationId" = $1`, [otherOrgId]);
  });

  it('is stored with a new flow and with a change, stays when a change does not name it, and goes with null', async () => {
    const { sut, events } = makeSut();
    const secret = await secretOf(orgId);
    const { flowId } = await sut.create(orgId, { name: 'tells', webhookUrl: URL, webhookSecretRefId: secret }, userId);
    expect(await stored(flowId)).toEqual([URL, secret]);
    await sut.update(orgId, flowId, { name: 'tells still' }, userId);
    expect(await stored(flowId)).toEqual([URL, secret]);
    await sut.update(orgId, flowId, { webhookSecretRefId: null }, userId);
    expect(await stored(flowId)).toEqual([URL, null]);
    events.sendMessage.mockClear();
    await sut.update(orgId, flowId, { webhookUrl: null, data: EMPTY_GRAPH }, userId);
    expect(await stored(flowId)).toEqual([null, null]);
    expect(events.sendMessage).toHaveBeenCalledWith('flow.updated', expect.objectContaining({ flowId }));
  });

  it('is refused with a private address, and with a secret that is not for flows of this organization', async () => {
    const { sut } = makeSut();
    const flowId = await seedFlow('asks', new Date());
    const secrets = [randomUUID(), await secretOf(otherOrgId), await secretOf(orgId, { isActive: false }), await secretOf(orgId, { madeFor: SecretMadeForENUM.CONNECTION })];
    for (const [webhook, code] of [[{ webhookUrl: 'https://10.0.0.7/' }, 'CONNECTOR_HOST_NOT_ALLOWED'], ...secrets.map((webhookSecretRefId) => [{ webhookSecretRefId }, 'WEBHOOK_SECRET_NOT_USABLE'] as const)] as const) {
      await expect(sut.update(orgId, flowId, webhook, userId)).rejects.toMatchObject({ response: { code } });
      await expect(sut.create(orgId, { name: 'refused', ...webhook }, userId)).rejects.toMatchObject({ response: { code } });
    }
    expect(await stored(flowId)).toEqual([null, null]);
    expect(await flowRepo.countBy({ organizationId: orgId })).toBe(1);
  });

  it('waits for whoever is just deleting the secret', async () => {
    const flowId = await seedFlow('late', new Date());
    const secretRefId = await secretOf(orgId);
    const other = ds.createQueryRunner();
    await other.startTransaction();
    try {
      await other.query(`UPDATE "secret_refs" SET "isActive" = false WHERE "secretRefId" = $1 AND "organizationId" = $2`, [secretRefId, orgId]);
      await other.query(`SELECT 1 FROM "secret_refs" WHERE "secretRefId" = $1 AND "organizationId" = $2 FOR UPDATE`, [secretRefId, orgId]);
      const failure = makeSut()
        .sut.update(orgId, flowId, { webhookSecretRefId: secretRefId }, userId)
        .then(
          () => null,
          (err: unknown) => err,
        );
      const waits = async () => (await ds.query<unknown[]>(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND "wait_event_type" = 'Lock' AND "query" LIKE '%"secret_refs"%'`)).length > 0;
      for (let i = 0; i < 250 && !(await waits()); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
      expect(await waits()).toBe(true);
      await other.commitTransaction();
      expect(await failure).toMatchObject({ response: { code: 'WEBHOOK_SECRET_NOT_USABLE' } });
    } finally {
      if (other.isTransactionActive) await other.rollbackTransaction();
      await other.release();
    }
  });
});
