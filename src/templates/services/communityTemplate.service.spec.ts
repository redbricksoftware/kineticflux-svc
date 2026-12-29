import { jest as jestEsm } from '@jest/globals';
import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { DataSource, In, QueryFailedError, Relation, Repository } from 'typeorm';
import type { Category, ComponentManifestDTO, Flow, FlowNode, FlowVersion, Organization, PublishCommunityTemplateDTO, StandardFields, Template, TemplateRating, User } from '@kineticflux/shared-dto';
import { ComponentCategoryENUM, ComponentKindENUM, InputTypeENUM, TemplateAttributionENUM, TemplateReviewStatusENUM, TemplateScopeENUM, TemplateStatusENUM } from '@kineticflux/shared-dto';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { CommunityTemplateService as CommunityTemplateServiceType } from './communityTemplate.service.js';
import type { TemplateCaller } from './template.service.js';
import { TEMPLATE_ARCHIVED, TEMPLATE_COMMUNITY_PUBLISHED } from '../events/template.events.js';

// ─── ESM mock setup ─────────────────────────────────────────────────────────
// applyBlanking is a fully defensive pure function that never throws for real
// (see templateBlanking.spec.ts) — mock it so the fail-closed unit test can
// force a throw and assert publish() aborts BEFORE any save/event (spec §4.1).
// loadOrgFlowGraph / rethrowIfNameCollision are left UNMOCKED — they run for
// real against the mocked flowRead/flowVersionRead/templateWrite repos below,
// mirroring how template.service.spec.ts exercises TemplateService's
// equivalent private helpers.
const applyBlanking = jest.fn((nodes: unknown) => nodes);
jestEsm.unstable_mockModule('./templateBlanking.js', () => ({ applyBlanking }));

const { CommunityTemplateService } = await import('./communityTemplate.service.js');

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const ORG_A = 'org-aaaa-0000-0000-000000000001';
const USER_ID = 'user-0000-0000-0000-000000000001';
const TPL_ID = 'tpl-0000-0000-0000-000000000001';
const FLOW_ID = 'flow-0000-0000-0000-000000000001';

function makeTemplate(overrides: Partial<Template> = {}): Template {
  return {
    templateId: TPL_ID,
    scope: TemplateScopeENUM.COMMUNITY,
    organizationId: ORG_A,
    name: 'Community Template',
    description: null,
    icon: null,
    gradient: null,
    nodes: [],
    edges: [],
    createdBy: USER_ID,
    updatedBy: null,
    status: TemplateStatusENUM.ACTIVE,
    categories: [],
    organization: null,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
    lockVersion: 1,
    aiSummary: null,
    aiUsageNotes: null,
    publishedByUserId: USER_ID,
    attribution: TemplateAttributionENUM.ANONYMOUS,
    reviewStatus: TemplateReviewStatusENUM.LIVE,
    scanVerdict: null,
    sourceFlowId: FLOW_ID,
    installCount: 0,
    reportCount: 0,
    reviewNote: null,
    pendingNodes: null,
    pendingEdges: null,
    pendingScanVerdict: null,
    pendingMetadata: null,
    pendingReviewStatus: null,
    approvedAt: null,
    ...overrides,
  };
}

function makeFlow(overrides: Partial<Flow> = {}): Flow {
  return {
    flowId: FLOW_ID,
    organizationId: ORG_A,
    name: 'Source Flow',
    data: { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
    publishedVersionId: 'fv-1',
    draftVersionId: 'fv-1',
    isActive: true,
    basedOnTemplateId: null,
    basedOnTemplate: null,
    standardFields: {} as unknown as StandardFields,
    organization: null as unknown as Relation<Organization>,
    ...overrides,
  } as Flow;
}

function makeFlowVersion(data: FlowVersion['data'] = { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } }): FlowVersion {
  return {
    flowVersionId: 'fv-1',
    flowId: FLOW_ID,
    organizationId: ORG_A,
    versionNumber: 1,
    data,
    flowInterface: null,
    publishedAt: null,
    createdByUserId: USER_ID,
    flow: null,
    organization: null as unknown as Relation<Organization>,
    createdByUser: null as unknown as Relation<User>,
    standardFields: {} as unknown as StandardFields,
  };
}

function makeDTO(overrides: Partial<PublishCommunityTemplateDTO> = {}): PublishCommunityTemplateDTO {
  return {
    sourceFlowId: FLOW_ID,
    name: 'My Community Template',
    attribution: TemplateAttributionENUM.ANONYMOUS,
    blankedFields: [],
    categoryIds: [],
    ...overrides,
  };
}

function makeCategory(id: string): Category {
  return {
    categoryId: id,
    name: `Category ${id}`,
    icon: 'tag',
    color: 'BLUE',
    description: null,
    createdBy: null,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
  };
}

function makeCaller(overrides: Partial<TemplateCaller> = {}): TemplateCaller {
  return {
    userId: USER_ID,
    actingUserId: USER_ID,
    hasPlatformPermission: jest.fn().mockReturnValue(false),
    hasOrgRole: jest.fn().mockReturnValue(false),
    mayEditFlowsOf: () => true,
    membershipOrgIds: [ORG_A],
    ...overrides,
  };
}

/**
 * Chainable QueryBuilder mock for listCommunity/getDetail. Mirrors the shape
 * exercised: comment/leftJoin/leftJoinAndSelect/addSelect/setParameter/where/
 * andWhere/orderBy/addOrderBy/take all return `this`; getRawAndEntities resolves
 * to the configured { entities, raw } pair. `andWhere` carries the keyset cursor
 * boundary predicate (listCommunity, 2026-08-13-communitytem-1-2).
 */
function makeCommunityQb(entities: Template[] = [], raw: Array<Record<string, unknown>> = []) {
  const qb: Record<string, jest.Mock> = {
    comment: jest.fn(),
    leftJoin: jest.fn(),
    leftJoinAndSelect: jest.fn(),
    addSelect: jest.fn(),
    setParameter: jest.fn(),
    where: jest.fn(),
    andWhere: jest.fn(),
    orderBy: jest.fn(),
    addOrderBy: jest.fn(),
    take: jest.fn(),
    getRawAndEntities: jest.fn().mockResolvedValue({ entities, raw }),
  };
  for (const key of Object.keys(qb)) {
    if (key !== 'getRawAndEntities') qb[key].mockReturnValue(qb);
  }
  return qb;
}

/**
 * Fake EntityManager for `dataSource.transaction(cb)` — backs publishUpdate's
 * version-predicated `em.createQueryBuilder().update().set().where().execute()`
 * (2026-08-13-communitytem-1-1) plus the optional
 * `.relation('categories').of(id).addAndRemove(add, remove)` join-table sync.
 * A single chainable object backs both `.update()` and `.relation()`. Set
 * `affected: 0` to simulate the losing side of a concurrent-update race.
 */
interface FakeTxEm {
  em: { createQueryBuilder: jest.Mock };
  captured: { setValues?: Record<string, unknown>; whereParams?: Record<string, unknown>; addAndRemove?: unknown[]; returning?: unknown };
}
/**
 * Default updatedAt the fake versioned UPDATE's RETURNING clause hands back —
 * distinct from makeTemplate()'s createdAt/updatedAt ('2026-01-01') so an F4 test
 * can prove publishUpdate returns the DB-persisted updatedAt, not the pre-update
 * in-memory snapshot.
 */
const DEFAULT_COMMIT_UPDATED_AT = new Date('2026-06-15T10:00:00.000Z');
function makeTxEm(opts: { affected?: number; executeError?: Error; returnedUpdatedAt?: Date } = {}): FakeTxEm {
  const captured: FakeTxEm['captured'] = {};
  const qb: Record<string, jest.Mock> = {
    update: jest.fn(),
    set: jest.fn().mockImplementation((v: Record<string, unknown>) => {
      captured.setValues = v;
      return qb;
    }),
    where: jest.fn().mockImplementation((_sql: unknown, params: Record<string, unknown>) => {
      captured.whereParams = params;
      return qb;
    }),
    // F4: publishUpdate reads updatedAt + lockVersion back via RETURNING.
    returning: jest.fn().mockImplementation((cols: unknown) => {
      captured.returning = cols;
      return qb;
    }),
    execute: jest.fn().mockImplementation(() => {
      if (opts.executeError) return Promise.reject(opts.executeError);
      const affected = opts.affected ?? 1;
      // Model Postgres `UPDATE ... RETURNING`: raw is the row array. The versioned
      // UPDATE stamps updatedAt=CURRENT_TIMESTAMP and bumps lockVersion by 1; a
      // 0-affected write (lost race) returns no rows.
      const claimed = typeof captured.whereParams?.claimed === 'number' ? captured.whereParams.claimed : 0;
      const raw = affected === 0 ? [] : [{ updatedAt: opts.returnedUpdatedAt ?? DEFAULT_COMMIT_UPDATED_AT, lockVersion: claimed + 1 }];
      return Promise.resolve({ affected, raw });
    }),
    relation: jest.fn(),
    of: jest.fn(),
    addAndRemove: jest.fn().mockImplementation((...args: unknown[]) => {
      captured.addAndRemove = args;
      return Promise.resolve(undefined);
    }),
  };
  for (const key of ['update', 'relation', 'of']) qb[key].mockReturnValue(qb);
  return { em: { createQueryBuilder: jest.fn().mockReturnValue(qb) }, captured };
}

/**
 * Chainable UPDATE-QueryBuilder mock for `templateWrite.createQueryBuilder()` —
 * backs archive()'s column-scoped `update(Template).set({status}).where(sql,params)`
 * (F1). Captures the SET values + WHERE params; `affected` defaults to 1 (row
 * still present), set 0 to simulate a hard-delete between findOne and the UPDATE.
 */
function makeWriteUpdateQb(opts: { affected?: number } = {}) {
  const captured: { setValues?: Record<string, unknown>; whereParams?: Record<string, unknown> } = {};
  const qb: Record<string, jest.Mock> = {
    update: jest.fn(),
    set: jest.fn().mockImplementation((v: Record<string, unknown>) => {
      captured.setValues = v;
      return qb;
    }),
    where: jest.fn().mockImplementation((_sql: unknown, params: Record<string, unknown>) => {
      captured.whereParams = params;
      return qb;
    }),
    execute: jest.fn().mockResolvedValue({ affected: opts.affected ?? 1, raw: [] }),
    // Whether the publisher has another template with the name of an update.
    withDeleted: jest.fn(() => qb),
    getExists: jest.fn().mockResolvedValue(false),
  };
  qb.update.mockReturnValue(qb);
  return { qb, captured };
}

/** Chainable QueryBuilder mock for `loadThumbsUpCounts` (grouped bulk count over template_ratings). */
function makeRatingCountQb(rows: Array<{ templateId: string; count: string }> = []) {
  const qb: Record<string, jest.Mock> = {
    select: jest.fn(),
    addSelect: jest.fn(),
    where: jest.fn(),
    groupBy: jest.fn(),
    getRawMany: jest.fn().mockResolvedValue(rows),
  };
  for (const key of Object.keys(qb)) {
    if (key !== 'getRawMany') qb[key].mockReturnValue(qb);
  }
  return qb;
}

// ─── Test suite ───────────────────────────────────────────────────────────────

interface MockTemplateWrite {
  findOne: jest.Mock;
  save: jest.Mock;
  createQueryBuilder: jest.Mock;
}
interface MockTemplateRead {
  find: jest.Mock;
  createQueryBuilder: jest.Mock;
}
interface MockFlowRead {
  findOne: jest.Mock;
}
interface MockFlowVersionRead {
  findOne: jest.Mock;
}
interface MockCategoryRead {
  findBy: jest.Mock;
}
interface MockRatingRead {
  createQueryBuilder: jest.Mock;
}
interface MockDataSource {
  transaction: jest.Mock;
}
interface MockEvents {
  sendMessage: jest.Mock;
}

describe('CommunityTemplateService', () => {
  let service: InstanceType<typeof CommunityTemplateServiceType>;
  let templateWrite: MockTemplateWrite;
  let templateRead: MockTemplateRead;
  let flowRead: MockFlowRead;
  let flowVersionRead: MockFlowVersionRead;
  let categoryRead: MockCategoryRead;
  let ratingRead: MockRatingRead;
  let dataSource: MockDataSource;
  let events: MockEvents;

  beforeEach(() => {
    applyBlanking.mockReset();
    applyBlanking.mockImplementation((nodes: unknown) => nodes);

    templateWrite = { findOne: jest.fn(), save: jest.fn(), createQueryBuilder: jest.fn() };
    // Default archive() column-scoped UPDATE affects 1 row (the loaded row is
    // still present). Tests that need to capture the SET/WHERE override this.
    templateWrite.createQueryBuilder.mockReturnValue(makeWriteUpdateQb().qb);
    templateRead = { find: jest.fn(), createQueryBuilder: jest.fn() };
    flowRead = { findOne: jest.fn().mockResolvedValue(makeFlow()) };
    flowVersionRead = { findOne: jest.fn().mockResolvedValue(makeFlowVersion()) };
    categoryRead = { findBy: jest.fn().mockResolvedValue([]) };
    ratingRead = { createQueryBuilder: jest.fn().mockReturnValue(makeRatingCountQb([])) };
    // Default: the version-predicated UPDATE affects 1 row (the caller won the
    // race). Tests that exercise a lost race override with mockImplementationOnce.
    dataSource = { transaction: jest.fn().mockImplementation((cb: (em: unknown) => Promise<unknown>) => cb(makeTxEm().em)) };
    events = { sendMessage: jest.fn().mockResolvedValue(undefined) };

    service = new CommunityTemplateService(
      templateWrite as unknown as Repository<Template>,
      templateRead as unknown as Repository<Template>,
      flowRead as unknown as Repository<Flow>,
      flowVersionRead as unknown as Repository<FlowVersion>,
      categoryRead as unknown as Repository<Category>,
      ratingRead as unknown as Repository<TemplateRating>,
      dataSource as unknown as DataSource,
      events as unknown as KFEventEmitterV2,
    );
  });

  // Without it neither the moderator nor whoever installs the template sees the step.
  it.each([
    ['none', undefined],
    ['half of one', { x: 1 }],
    ['one that is no number', { x: 1, y: '2' }],
  ])('publishes nothing when a step has no usable position: %s', async (_what, position) => {
    const placed = { id: 'n1', type: 'component', position: { x: 0, y: 0 }, data: {} };
    flowVersionRead.findOne.mockResolvedValue(makeFlowVersion({ nodes: [placed, { ...placed, id: 'n2', position }] as never, edges: [], viewport: { x: 0, y: 0, zoom: 1 } }));
    const refused = { status: 422, response: { code: 'TEMPLATE_STEP_WITHOUT_POSITION', nodeIds: ['n2'] } };
    await expect(service.publish(ORG_A, USER_ID, makeDTO(), true)).rejects.toMatchObject(refused);
    templateWrite.findOne.mockResolvedValue(makeTemplate({ reviewStatus: TemplateReviewStatusENUM.LIVE, pendingReviewStatus: null }));
    await expect(service.publishUpdate(ORG_A, USER_ID, TPL_ID, makeDTO(), true)).rejects.toMatchObject(refused);
    expect(templateWrite.save).not.toHaveBeenCalled();
    expect(events.sendMessage).not.toHaveBeenCalled();
  });

  // ─── publish() ───────────────────────────────────────────────────────────

  describe('publish()', () => {
    it('happy path: blanks nodes, saves a SCANNING COMMUNITY row, emits template.community_published {mode: INITIAL}', async () => {
      const sourceNodes = [{ id: 'n1', type: 'component', position: { x: 0, y: 0 }, data: {} }];
      flowVersionRead.findOne.mockResolvedValue(makeFlowVersion({ nodes: sourceNodes, edges: [{ id: 'e1' }] as never, viewport: { x: 0, y: 0, zoom: 1 } }));
      applyBlanking.mockReturnValue([{ id: 'n1-blanked' }]);
      templateWrite.save.mockImplementation((entity: Partial<Template>) => Promise.resolve({ ...entity, templateId: TPL_ID }));

      const dto = makeDTO({ blankedFields: [{ nodeId: 'n1', fieldName: 'secret' }] });
      const result = await service.publish(ORG_A, USER_ID, dto, true);

      expect(applyBlanking).toHaveBeenCalledWith(sourceNodes, dto.blankedFields, expect.any(Map));
      expect(templateWrite.save).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: TemplateScopeENUM.COMMUNITY,
          organizationId: ORG_A,
          name: dto.name,
          publishedByUserId: USER_ID,
          attribution: dto.attribution,
          reviewStatus: TemplateReviewStatusENUM.SCANNING,
          sourceFlowId: dto.sourceFlowId,
          nodes: [{ id: 'n1-blanked' }],
          edges: [{ id: 'e1' }],
        }),
      );
      expect(events.sendMessage).toHaveBeenCalledWith(TEMPLATE_COMMUNITY_PUBLISHED, {
        actorUserId: USER_ID,
        templateId: TPL_ID,
        organizationId: ORG_A,
        mode: 'INITIAL',
      });
      expect(result.templateId).toBe(TPL_ID);
    });

    it('blanking throws → publish rejects, NO save, NO event (fail-closed, spec §4.1)', async () => {
      applyBlanking.mockImplementation(() => {
        throw new Error('blanking exploded');
      });

      await expect(service.publish(ORG_A, USER_ID, makeDTO(), true)).rejects.toThrow('blanking exploded');
      expect(templateWrite.save).not.toHaveBeenCalled();
      expect(events.sendMessage).not.toHaveBeenCalled();
    });

    it('unknown sourceFlowId → NotFoundException', async () => {
      flowRead.findOne.mockResolvedValue(null);

      await expect(service.publish(ORG_A, USER_ID, makeDTO(), true)).rejects.toBeInstanceOf(NotFoundException);
      expect(templateWrite.save).not.toHaveBeenCalled();
      expect(events.sendMessage).not.toHaveBeenCalled();
    });

    it('name collision (unique-violation from save) → ConflictException', async () => {
      const err = Object.assign(new QueryFailedError('', [], new Error()), {
        message: `duplicate key value violates unique constraint "uq_template_name_per_scope"`,
      });
      templateWrite.save.mockRejectedValue(err);

      await expect(service.publish(ORG_A, USER_ID, makeDTO(), true)).rejects.toBeInstanceOf(ConflictException);
      expect(events.sendMessage).not.toHaveBeenCalled();
    });
  });

  // ─── publishUpdate() ─────────────────────────────────────────────────────

  describe('publishUpdate()', () => {
    it('loads the row scoped by templateId + organizationId + scope=COMMUNITY', async () => {
      templateWrite.findOne.mockResolvedValue(makeTemplate({ reviewStatus: TemplateReviewStatusENUM.LIVE, pendingReviewStatus: null }));
      templateWrite.save.mockImplementation((entity: Template) => Promise.resolve(entity));

      await service.publishUpdate(ORG_A, USER_ID, TPL_ID, makeDTO(), true);

      expect(templateWrite.findOne).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { templateId: TPL_ID, organizationId: ORG_A, scope: TemplateScopeENUM.COMMUNITY },
        }),
      );
    });

    /**
     * SVC-SEC-242: this test previously asserted `result.name === 'Updated
     * Name'` — i.e. it LOCKED IN the vulnerability, that a publisher's new
     * cross-org catalog text went live immediately, ahead of the async scan.
     * It now asserts the opposite: the live text is untouched and the proposal
     * is staged, exactly like the graph beside it.
     */
    it('LIVE row: stages blanked pendingNodes/pendingEdges AND pendingMetadata, pendingReviewStatus=SCANNING; live metadata UNTOUCHED pre-scan; emits {mode: UPDATE}', async () => {
      const live = makeTemplate({ reviewStatus: TemplateReviewStatusENUM.LIVE, pendingReviewStatus: null, name: 'Old Name', description: 'old desc', icon: 'old-icon', gradient: '1' });
      templateWrite.findOne.mockResolvedValue(live);
      const sourceNodes = [{ id: 'n2', type: 'component', position: { x: 0, y: 0 }, data: {} }];
      flowVersionRead.findOne.mockResolvedValue(makeFlowVersion({ nodes: sourceNodes, edges: [{ id: 'e1' }] as never, viewport: { x: 0, y: 0, zoom: 1 } }));
      applyBlanking.mockReturnValue([{ id: 'n2-blanked' }]);
      templateWrite.save.mockImplementation((entity: Template) => Promise.resolve(entity));

      const dto = makeDTO({ name: 'Updated Name', description: 'new desc', icon: 'new-icon', gradient: '2' });
      const result = await service.publishUpdate(ORG_A, USER_ID, TPL_ID, dto, true);

      expect(result.pendingNodes).toEqual([{ id: 'n2-blanked' }]);
      expect(result.pendingEdges).toEqual([{ id: 'e1' }]);
      expect(result.pendingReviewStatus).toBe(TemplateReviewStatusENUM.SCANNING);
      expect(result.pendingScanVerdict).toBeNull();

      // The proposal is STAGED, not published.
      expect(result.pendingMetadata).toEqual({
        name: 'Updated Name',
        description: 'new desc',
        icon: 'new-icon',
        gradient: '2',
        attribution: dto.attribution,
      });

      // The cross-org catalog still shows the previously-approved text.
      expect(result.name).toBe('Old Name');
      expect(result.description).toBe('old desc');
      expect(result.icon).toBe('old-icon');
      expect(result.gradient).toBe('1');

      // Old primary graph/status untouched while the pending update is SCANNING.
      expect(result.reviewStatus).toBe(TemplateReviewStatusENUM.LIVE);
      expect(result.nodes).toEqual(live.nodes);
      expect(events.sendMessage).toHaveBeenCalledWith(TEMPLATE_COMMUNITY_PUBLISHED, {
        actorUserId: USER_ID,
        templateId: TPL_ID,
        organizationId: ORG_A,
        mode: 'UPDATE',
      });
    });

    it('blanking throws → publishUpdate rejects, NO save, NO event, row left untouched (fail-closed, spec §4.1)', async () => {
      const live = makeTemplate({ reviewStatus: TemplateReviewStatusENUM.LIVE, pendingReviewStatus: null, name: 'Untouched Name' });
      templateWrite.findOne.mockResolvedValue(live);
      applyBlanking.mockImplementation(() => {
        throw new Error('blanking exploded');
      });

      await expect(service.publishUpdate(ORG_A, USER_ID, TPL_ID, makeDTO(), true)).rejects.toThrow('blanking exploded');

      expect(templateWrite.save).not.toHaveBeenCalled();
      expect(events.sendMessage).not.toHaveBeenCalled();
      // Mutation only starts after blanking succeeds — the loaded row itself
      // (same object reference the mock returned) must be left unmutated.
      expect(live.name).toBe('Untouched Name');
      expect(live.pendingReviewStatus).toBeNull();
      expect(live.pendingNodes).toBeNull();
    });

    it('categoryIds omitted → preserves existing categories (does not wipe them)', async () => {
      const existingCategory = makeCategory('cat-existing');
      const live = makeTemplate({ reviewStatus: TemplateReviewStatusENUM.LIVE, pendingReviewStatus: null, categories: [existingCategory] });
      templateWrite.findOne.mockResolvedValue(live);
      templateWrite.save.mockImplementation((entity: Template) => Promise.resolve(entity));

      const dto = makeDTO({ categoryIds: undefined });
      const result = await service.publishUpdate(ORG_A, USER_ID, TPL_ID, dto, true);

      expect(categoryRead.findBy).not.toHaveBeenCalled();
      expect(result.categories).toEqual([existingCategory]);
    });

    it('categoryIds provided → replaces existing categories', async () => {
      const existingCategory = makeCategory('cat-existing');
      const newCategory = makeCategory('cat-new');
      const live = makeTemplate({ reviewStatus: TemplateReviewStatusENUM.LIVE, pendingReviewStatus: null, categories: [existingCategory] });
      templateWrite.findOne.mockResolvedValue(live);
      categoryRead.findBy.mockResolvedValue([newCategory]);
      templateWrite.save.mockImplementation((entity: Template) => Promise.resolve(entity));

      const dto = makeDTO({ categoryIds: ['cat-new'] });
      const result = await service.publishUpdate(ORG_A, USER_ID, TPL_ID, dto, true);

      expect(categoryRead.findBy).toHaveBeenCalledWith({ categoryId: In(['cat-new']) });
      expect(result.categories).toEqual([newCategory]);
    });

    it('F5: syncs the template_categories join via addAndRemove with the correct add/remove DELTA (added ∖ prev, prev ∖ next), leaving unchanged ones alone', async () => {
      // prev = {keep, remove}; next = {keep, add}. The version-predicated UPDATE
      // does not maintain the join table, so the delta must be applied explicitly:
      // toAdd = next ∖ prev = {add}; toRemove = prev ∖ next = {remove}; keep stays.
      const catKeep = makeCategory('cat-keep');
      const catRemove = makeCategory('cat-remove');
      const catAdd = makeCategory('cat-add');
      const live = makeTemplate({ reviewStatus: TemplateReviewStatusENUM.LIVE, pendingReviewStatus: null, categories: [catKeep, catRemove] });
      templateWrite.findOne.mockResolvedValue(live);
      categoryRead.findBy.mockResolvedValue([catKeep, catAdd]);
      const tx = makeTxEm({ affected: 1 });
      dataSource.transaction.mockImplementationOnce((cb: (em: unknown) => Promise<unknown>) => cb(tx.em));

      await service.publishUpdate(ORG_A, USER_ID, TPL_ID, makeDTO({ categoryIds: ['cat-keep', 'cat-add'] }), true);

      // addAndRemove(toAdd, toRemove) — exactly the delta, not the whole next set.
      expect(tx.captured.addAndRemove).toEqual([[catAdd], [catRemove]]);
    });

    it('F5: unchanged category set → no addAndRemove call (empty delta short-circuits)', async () => {
      const catKeep = makeCategory('cat-keep');
      const live = makeTemplate({ reviewStatus: TemplateReviewStatusENUM.LIVE, pendingReviewStatus: null, categories: [catKeep] });
      templateWrite.findOne.mockResolvedValue(live);
      categoryRead.findBy.mockResolvedValue([catKeep]);
      const tx = makeTxEm({ affected: 1 });
      dataSource.transaction.mockImplementationOnce((cb: (em: unknown) => Promise<unknown>) => cb(tx.em));

      await service.publishUpdate(ORG_A, USER_ID, TPL_ID, makeDTO({ categoryIds: ['cat-keep'] }), true);

      expect(tx.captured.addAndRemove).toBeUndefined();
    });

    it('REJECTED row: replaces primary nodes/edges, reviewStatus=SCANNING, reviewNote=null; emits {mode: INITIAL}', async () => {
      const rejected = makeTemplate({ reviewStatus: TemplateReviewStatusENUM.REJECTED, pendingReviewStatus: null, reviewNote: 'contained a secret-shaped string' });
      templateWrite.findOne.mockResolvedValue(rejected);
      const sourceNodes = [{ id: 'n3', type: 'component', position: { x: 0, y: 0 }, data: {} }];
      flowVersionRead.findOne.mockResolvedValue(makeFlowVersion({ nodes: sourceNodes, edges: [] as never, viewport: { x: 0, y: 0, zoom: 1 } }));
      applyBlanking.mockReturnValue([{ id: 'n3-blanked' }]);
      templateWrite.save.mockImplementation((entity: Template) => Promise.resolve(entity));

      const result = await service.publishUpdate(ORG_A, USER_ID, TPL_ID, makeDTO(), true);

      expect(result.nodes).toEqual([{ id: 'n3-blanked' }]);
      expect(result.reviewStatus).toBe(TemplateReviewStatusENUM.SCANNING);
      expect(result.reviewNote).toBeNull();
      expect(result.pendingReviewStatus).toBeNull();
      expect(events.sendMessage).toHaveBeenCalledWith(TEMPLATE_COMMUNITY_PUBLISHED, {
        actorUserId: USER_ID,
        templateId: TPL_ID,
        organizationId: ORG_A,
        mode: 'INITIAL',
      });
    });

    it('ARCHIVED (unpublished) row → ConflictException (must be republished, not updated)', async () => {
      templateWrite.findOne.mockResolvedValue(makeTemplate({ status: TemplateStatusENUM.ARCHIVED, reviewStatus: TemplateReviewStatusENUM.LIVE, pendingReviewStatus: null }));

      await expect(service.publishUpdate(ORG_A, USER_ID, TPL_ID, makeDTO(), true)).rejects.toBeInstanceOf(ConflictException);
      expect(templateWrite.save).not.toHaveBeenCalled();
      expect(events.sendMessage).not.toHaveBeenCalled();
    });

    it('row already SCANNING → ConflictException', async () => {
      templateWrite.findOne.mockResolvedValue(makeTemplate({ reviewStatus: TemplateReviewStatusENUM.SCANNING, pendingReviewStatus: null }));

      await expect(service.publishUpdate(ORG_A, USER_ID, TPL_ID, makeDTO(), true)).rejects.toBeInstanceOf(ConflictException);
      expect(templateWrite.save).not.toHaveBeenCalled();
      expect(events.sendMessage).not.toHaveBeenCalled();
    });

    it('pendingReviewStatus already set (update in flight) → ConflictException', async () => {
      templateWrite.findOne.mockResolvedValue(makeTemplate({ reviewStatus: TemplateReviewStatusENUM.LIVE, pendingReviewStatus: TemplateReviewStatusENUM.SCANNING }));

      await expect(service.publishUpdate(ORG_A, USER_ID, TPL_ID, makeDTO(), true)).rejects.toBeInstanceOf(ConflictException);
      expect(templateWrite.save).not.toHaveBeenCalled();
      expect(events.sendMessage).not.toHaveBeenCalled();
    });

    it('primary reviewStatus PENDING_REVIEW (neither LIVE nor REJECTED) → ConflictException', async () => {
      templateWrite.findOne.mockResolvedValue(makeTemplate({ reviewStatus: TemplateReviewStatusENUM.PENDING_REVIEW, pendingReviewStatus: null }));

      await expect(service.publishUpdate(ORG_A, USER_ID, TPL_ID, makeDTO(), true)).rejects.toBeInstanceOf(ConflictException);
      expect(templateWrite.save).not.toHaveBeenCalled();
    });

    it('template not found in this org / not COMMUNITY → NotFoundException', async () => {
      templateWrite.findOne.mockResolvedValue(null);

      await expect(service.publishUpdate(ORG_A, USER_ID, TPL_ID, makeDTO(), true)).rejects.toBeInstanceOf(NotFoundException);
      expect(templateWrite.save).not.toHaveBeenCalled();
    });

    // ─── version guard / TOCTOU (2026-08-13-communitytem-1-1) ────────────────

    it('commits the update via a version-predicated UPDATE — WHERE carries the just-read lockVersion, SET stages the pending columns (not a bare save)', async () => {
      const live = makeTemplate({ reviewStatus: TemplateReviewStatusENUM.LIVE, pendingReviewStatus: null, lockVersion: 7 });
      templateWrite.findOne.mockResolvedValue(live);
      applyBlanking.mockReturnValue([{ id: 'staged' }]);
      const tx = makeTxEm({ affected: 1 });
      dataSource.transaction.mockImplementationOnce((cb: (em: unknown) => Promise<unknown>) => cb(tx.em));

      const result = await service.publishUpdate(ORG_A, USER_ID, TPL_ID, makeDTO({ name: 'V2' }), true);

      // The optimistic-lock predicate CAS's on the row version we read (the fix).
      expect(tx.captured.whereParams).toMatchObject({ templateId: TPL_ID, claimed: 7 });
      // The versioned UPDATE actually stages the pending update.
      expect(tx.captured.setValues).toMatchObject({
        pendingReviewStatus: TemplateReviewStatusENUM.SCANNING,
        pendingNodes: [{ id: 'staged' }],
        updatedBy: USER_ID,
      });
      // Returned entity reflects the DB @VersionColumn bump; no non-versioned save path.
      expect(result.lockVersion).toBe(8);
      expect(templateWrite.save).not.toHaveBeenCalled();
      expect(events.sendMessage).toHaveBeenCalledTimes(1);
    });

    it('concurrent LIVE-row updates: the loser (UPDATE affected 0) 409s and emits NO second event — exactly one update proceeds, both CAS on the same read version', async () => {
      // Two requests each load their own row snapshot, both at version 3.
      const liveA = makeTemplate({ reviewStatus: TemplateReviewStatusENUM.LIVE, pendingReviewStatus: null, lockVersion: 3 });
      const liveB = makeTemplate({ reviewStatus: TemplateReviewStatusENUM.LIVE, pendingReviewStatus: null, lockVersion: 3 });
      templateWrite.findOne.mockResolvedValueOnce(liveA).mockResolvedValueOnce(liveB);
      const winner = makeTxEm({ affected: 1 });
      const loser = makeTxEm({ affected: 0 });
      dataSource.transaction.mockImplementationOnce((cb: (em: unknown) => Promise<unknown>) => cb(winner.em)).mockImplementationOnce((cb: (em: unknown) => Promise<unknown>) => cb(loser.em));

      const settled = await Promise.allSettled([service.publishUpdate(ORG_A, USER_ID, TPL_ID, makeDTO(), true), service.publishUpdate(ORG_A, USER_ID, TPL_ID, makeDTO(), true)]);

      expect(settled.map((s) => s.status).sort()).toEqual(['fulfilled', 'rejected']);
      const rejected = settled.find((s) => s.status === 'rejected') as PromiseRejectedResult;
      expect(rejected.reason).toBeInstanceOf(ConflictException);
      // Both attempts predicated the write on the SAME version they read — that
      // predicate is what serializes them; the DB rejects the second (affected 0).
      expect(winner.captured.whereParams).toMatchObject({ claimed: 3 });
      expect(loser.captured.whereParams).toMatchObject({ claimed: 3 });
      // The scan pipeline fires exactly once (the double-fire the finding names).
      expect(events.sendMessage).toHaveBeenCalledTimes(1);
      expect(events.sendMessage).toHaveBeenCalledWith(TEMPLATE_COMMUNITY_PUBLISHED, { actorUserId: USER_ID, templateId: TPL_ID, organizationId: ORG_A, mode: 'UPDATE' });
    });

    it('F4: returns the DB-persisted updatedAt + lockVersion (from RETURNING), NOT the pre-update in-memory snapshot', async () => {
      // The loaded row carries the pre-update audit values ('2026-01-01'); the
      // versioned UPDATE stamps a fresh updatedAt + bumps lockVersion. publishUpdate
      // must surface the persisted values (read-your-writes), not the stale snapshot.
      const live = makeTemplate({ reviewStatus: TemplateReviewStatusENUM.LIVE, pendingReviewStatus: null, lockVersion: 4, updatedAt: new Date('2026-01-01') });
      templateWrite.findOne.mockResolvedValue(live);
      const freshUpdatedAt = new Date('2026-07-07T12:34:56.000Z');
      const tx = makeTxEm({ affected: 1, returnedUpdatedAt: freshUpdatedAt });
      dataSource.transaction.mockImplementationOnce((cb: (em: unknown) => Promise<unknown>) => cb(tx.em));

      const result = await service.publishUpdate(ORG_A, USER_ID, TPL_ID, makeDTO({ name: 'V2' }), true);

      // The RETURNING columns were requested for exactly the audit fields.
      expect(tx.captured.returning).toEqual(['updatedAt', 'lockVersion']);
      // The returned entity reflects the persisted values, not the loaded snapshot.
      expect(result.updatedAt).toBe(freshUpdatedAt);
      expect(result.updatedAt).not.toEqual(new Date('2026-01-01'));
      expect(result.lockVersion).toBe(5); // claimed 4 → DB bump → 5
    });

    it('REJECTED-path republish rename → 409 name collision surfaces from the versioned commit (not a 500)', async () => {
      const rejected = makeTemplate({ reviewStatus: TemplateReviewStatusENUM.REJECTED, pendingReviewStatus: null });
      templateWrite.findOne.mockResolvedValue(rejected);
      const collision = Object.assign(new QueryFailedError('', [], new Error()), {
        message: `duplicate key value violates unique constraint "uq_template_name_per_scope"`,
      });
      dataSource.transaction.mockImplementationOnce((cb: (em: unknown) => Promise<unknown>) => cb(makeTxEm({ executeError: collision }).em));

      await expect(service.publishUpdate(ORG_A, USER_ID, TPL_ID, makeDTO({ name: 'Taken' }), true)).rejects.toBeInstanceOf(ConflictException);
      expect(events.sendMessage).not.toHaveBeenCalled();
    });
  });

  // ─── archive() ───────────────────────────────────────────────────────────

  describe('archive()', () => {
    it('flips status=ARCHIVED via a COLUMN-SCOPED UPDATE (never a full-entity save) and emits template.archived (F1: no lost-update clobber)', async () => {
      const live = makeTemplate({ status: TemplateStatusENUM.ACTIVE });
      templateWrite.findOne.mockResolvedValue(live);
      const { qb, captured } = makeWriteUpdateQb({ affected: 1 });
      templateWrite.createQueryBuilder.mockReturnValue(qb);

      await service.archive(ORG_A, USER_ID, TPL_ID);

      expect(templateWrite.findOne).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { templateId: TPL_ID, organizationId: ORG_A, scope: TemplateScopeENUM.COMMUNITY },
        }),
      );
      // The fix: a scoped `UPDATE ... SET status=ARCHIVED` that touches ONLY the
      // status column — a full-entity save() would re-write the jsonb graph/pending
      // columns from the findOne snapshot and clobber a concurrent scan/publishUpdate.
      expect(templateWrite.save).not.toHaveBeenCalled();
      expect(captured.setValues).toEqual({ status: TemplateStatusENUM.ARCHIVED });
      expect(captured.whereParams).toEqual({ templateId: TPL_ID, orgId: ORG_A, scope: TemplateScopeENUM.COMMUNITY });
      expect(events.sendMessage).toHaveBeenCalledWith(TEMPLATE_ARCHIVED, expect.objectContaining({ templateId: TPL_ID, organizationId: ORG_A, name: live.name, actorUserId: USER_ID }));
    });

    it('not found in this org → NotFoundException (no UPDATE, no event)', async () => {
      templateWrite.findOne.mockResolvedValue(null);
      const { qb } = makeWriteUpdateQb();
      templateWrite.createQueryBuilder.mockReturnValue(qb);

      await expect(service.archive(ORG_A, USER_ID, TPL_ID)).rejects.toBeInstanceOf(NotFoundException);
      expect(templateWrite.save).not.toHaveBeenCalled();
      expect(templateWrite.createQueryBuilder).not.toHaveBeenCalled();
      expect(events.sendMessage).not.toHaveBeenCalled();
    });

    it('row hard-deleted between findOne and the UPDATE (affected 0) → NotFoundException, no event', async () => {
      const live = makeTemplate({ status: TemplateStatusENUM.ACTIVE });
      templateWrite.findOne.mockResolvedValue(live);
      const { qb } = makeWriteUpdateQb({ affected: 0 });
      templateWrite.createQueryBuilder.mockReturnValue(qb);

      await expect(service.archive(ORG_A, USER_ID, TPL_ID)).rejects.toBeInstanceOf(NotFoundException);
      expect(events.sendMessage).not.toHaveBeenCalled();
    });

    it('already-ARCHIVED row → idempotent no-op: no UPDATE, no second template.archived event (2026-08-13-communitytem-1-3)', async () => {
      // The controller advertises the route as Idempotent; a repeat archive must
      // not re-write or re-emit (each emit writes a mutation-audit row + may fan
      // out to side-effecting consumers). Negative control is the ACTIVE-row
      // test above, which DOES update + emit.
      templateWrite.findOne.mockResolvedValue(makeTemplate({ status: TemplateStatusENUM.ARCHIVED }));

      await service.archive(ORG_A, USER_ID, TPL_ID);

      expect(templateWrite.save).not.toHaveBeenCalled();
      expect(templateWrite.createQueryBuilder).not.toHaveBeenCalled();
      expect(events.sendMessage).not.toHaveBeenCalled();
    });
  });

  // ─── listMine() ──────────────────────────────────────────────────────────

  describe('listMine()', () => {
    it('returns scope=COMMUNITY rows of this org mapped to MyCommunityTemplateRowDTO (reviewNote/pendingReviewStatus present, scanVerdict excluded)', async () => {
      const row = makeTemplate({
        reviewNote: 'needs review',
        pendingReviewStatus: TemplateReviewStatusENUM.SCANNING,
        scanVerdict: { findings: ['secret-shaped string'] } as unknown as Template['scanVerdict'],
      });
      templateRead.find.mockResolvedValue([row]);

      const result = await service.listMine(ORG_A);

      expect(templateRead.find).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { organizationId: ORG_A, scope: TemplateScopeENUM.COMMUNITY },
        }),
      );
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        templateId: row.templateId,
        name: row.name,
        reviewStatus: TemplateReviewStatusENUM.LIVE,
        reviewNote: 'needs review',
        pendingReviewStatus: TemplateReviewStatusENUM.SCANNING,
      });
      expect(result[0]).not.toHaveProperty('scanVerdict');
    });

    it('backfills thumbsUpCount with a REAL grouped COUNT over template_ratings, per templateId (not the 0 placeholder)', async () => {
      const rowA = makeTemplate({ templateId: 'tpl-aaaa-0000-0000-000000000001' });
      const rowB = makeTemplate({ templateId: 'tpl-bbbb-0000-0000-000000000002' });
      templateRead.find.mockResolvedValue([rowA, rowB]);
      const ratingQb = makeRatingCountQb([
        { templateId: rowA.templateId, count: '5' },
        { templateId: rowB.templateId, count: '0' },
      ]);
      ratingRead.createQueryBuilder.mockReturnValue(ratingQb);

      const result = await service.listMine(ORG_A);

      expect(ratingQb.where).toHaveBeenCalledWith('r."templateId" IN (:...templateIds)', { templateIds: [rowA.templateId, rowB.templateId] });
      expect(ratingQb.groupBy).toHaveBeenCalledWith('r."templateId"');
      const byId = new Map(result.map((r) => [r.templateId, r.thumbsUpCount]));
      expect(byId.get(rowA.templateId)).toBe(5);
      expect(byId.get(rowB.templateId)).toBe(0);
    });

    it('a templateId with no rating rows at all defaults to 0 (not present in the grouped result)', async () => {
      const row = makeTemplate({ templateId: 'tpl-cccc-0000-0000-000000000003' });
      templateRead.find.mockResolvedValue([row]);
      ratingRead.createQueryBuilder.mockReturnValue(makeRatingCountQb([]));

      const result = await service.listMine(ORG_A);

      expect(result[0].thumbsUpCount).toBe(0);
    });

    it('empty template list short-circuits without querying template_ratings', async () => {
      templateRead.find.mockResolvedValue([]);

      const result = await service.listMine(ORG_A);

      expect(result).toEqual([]);
      expect(ratingRead.createQueryBuilder).not.toHaveBeenCalled();
    });
  });

  // ─── listCommunity() ─────────────────────────────────────────────────────

  describe('listCommunity()', () => {
    it('403 when caller.membershipOrgIds does not include orgId (plan decision 7)', async () => {
      const caller = makeCaller({ membershipOrgIds: ['some-other-org'] });

      await expect(service.listCommunity(ORG_A, caller)).rejects.toBeInstanceOf(ForbiddenException);
      expect(templateRead.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('filters scope=COMMUNITY AND status=ACTIVE AND reviewStatus=LIVE AND deletedDate IS NULL, carries the @cross-org comment', async () => {
      const qb = makeCommunityQb([], []);
      templateRead.createQueryBuilder.mockReturnValue(qb);

      await service.listCommunity(ORG_A, makeCaller());

      const whereCalls = (qb.where.mock.calls as unknown[][]).map((args) => args[0]);
      expect(whereCalls.some((sql) => typeof sql === 'string' && sql.includes('t."scope" = \'COMMUNITY\'') && sql.includes('t."status" = \'ACTIVE\'') && sql.includes('t."reviewStatus" = \'LIVE\'') && sql.includes('t."deletedDate" IS NULL'))).toBe(true);

      const commentCalls = (qb.comment.mock.calls as unknown[][]).map((args) => args[0]);
      expect(commentCalls.some((c) => typeof c === 'string' && c.startsWith('@cross-org:'))).toBe(true);
    });

    it('returns { items, nextCursor }; nextCursor null when rows <= limit', async () => {
      const row = makeTemplate({ templateId: 'tpl-1' });
      const qb = makeCommunityQb([row], [{ orgName: null, thumbsUpCount: '0', viewerThumb: '0' }]);
      templateRead.createQueryBuilder.mockReturnValue(qb);
      templateRead.find.mockResolvedValue([]);

      const result = await service.listCommunity(ORG_A, makeCaller());

      expect(result.items).toHaveLength(1);
      expect(result.nextCursor).toBeNull();
    });

    it("loadCategoriesByTemplateId's bulk find() carries an @cross-org comment marker (Task 7 consistency nit, closed in Task 8)", async () => {
      const row = makeTemplate({ templateId: 'tpl-1' });
      const qb = makeCommunityQb([row], [{ orgName: null, thumbsUpCount: '0', viewerThumb: '0' }]);
      templateRead.createQueryBuilder.mockReturnValue(qb);
      templateRead.find.mockResolvedValue([]);

      await service.listCommunity(ORG_A, makeCaller());

      const findCalls = templateRead.find.mock.calls as unknown[][];
      const comments = findCalls.map((args) => (args[0] as { comment?: unknown }).comment);
      expect(comments.some((c) => typeof c === 'string' && c.startsWith('@cross-org:'))).toBe(true);
    });

    it('nextCursor non-null when more rows than limit (take+1 pattern)', async () => {
      const limit = 2;
      const rows = [makeTemplate({ templateId: 'tpl-1' }), makeTemplate({ templateId: 'tpl-2' }), makeTemplate({ templateId: 'tpl-3' })];
      const raw = rows.map(() => ({ orgName: null, thumbsUpCount: '0', viewerThumb: '0', createdAtRaw: '2026-03-03T04:05:06.000000Z' }));
      const qb = makeCommunityQb(rows, raw);
      templateRead.createQueryBuilder.mockReturnValue(qb);
      templateRead.find.mockResolvedValue([]);

      const result = await service.listCommunity(ORG_A, makeCaller(), limit);

      expect(qb.take).toHaveBeenCalledWith(limit + 1);
      expect(result.items).toHaveLength(limit);
      expect(result.nextCursor).not.toBeNull();
    });

    it('limit defaults to 30 and caps at 100', async () => {
      const qb = makeCommunityQb([], []);
      templateRead.createQueryBuilder.mockReturnValue(qb);

      await service.listCommunity(ORG_A, makeCaller());
      expect(qb.take).toHaveBeenCalledWith(31);

      qb.take.mockClear();
      await service.listCommunity(ORG_A, makeCaller(), 500);
      expect(qb.take).toHaveBeenCalledWith(101);
    });

    it('thumbsUpCount / viewerHasThumbsUp are wired from the ratings subquery raw columns', async () => {
      const row = makeTemplate({ templateId: 'tpl-1', attribution: TemplateAttributionENUM.ORG_NAME });
      const qb = makeCommunityQb([row], [{ orgName: 'Acme', thumbsUpCount: '5', viewerThumb: '1' }]);
      templateRead.createQueryBuilder.mockReturnValue(qb);
      templateRead.find.mockResolvedValue([]);

      const result = await service.listCommunity(ORG_A, makeCaller());

      expect(result.items[0]).toMatchObject({
        thumbsUpCount: 5,
        viewerHasThumbsUp: true,
        attributionLabel: 'Acme',
      });
    });

    it('viewerHasThumbsUp is false when the viewer-rating subquery raw column is 0', async () => {
      const row = makeTemplate({ templateId: 'tpl-1' });
      const qb = makeCommunityQb([row], [{ orgName: null, thumbsUpCount: '3', viewerThumb: '0' }]);
      templateRead.createQueryBuilder.mockReturnValue(qb);
      templateRead.find.mockResolvedValue([]);

      const result = await service.listCommunity(ORG_A, makeCaller());

      expect(result.items[0]).toMatchObject({ thumbsUpCount: 3, viewerHasThumbsUp: false });
    });

    it('anonymity invariant: rows never carry organizationId / publishedByUserId / scanVerdict / sourceFlowId', async () => {
      const row = makeTemplate({
        templateId: 'tpl-1',
        organizationId: ORG_A,
        publishedByUserId: USER_ID,
        sourceFlowId: FLOW_ID,
        scanVerdict: { findings: ['x'] } as unknown as Template['scanVerdict'],
      });
      const qb = makeCommunityQb([row], [{ orgName: null, thumbsUpCount: '0', viewerThumb: '0' }]);
      templateRead.createQueryBuilder.mockReturnValue(qb);
      templateRead.find.mockResolvedValue([]);

      const result = await service.listCommunity(ORG_A, makeCaller());

      const json = JSON.stringify(result);
      expect(json).not.toContain(ORG_A);
      expect(json).not.toContain(USER_ID);
      expect(json).not.toContain(FLOW_ID);
      expect(json).not.toContain('scanVerdict');
    });

    // ─── category hydration (2026-08-13-communitytem-1-4) ────────────────────

    it('hydrates categories from the bulk second-fetch into the mapped items (guards the to-many skip/take merge)', async () => {
      // Every other listCommunity test stubs templateRead.find → [], so the
      // second-fetch-and-merge never runs with real data. Prove a non-empty
      // category map actually reaches the output DTO.
      const row = makeTemplate({ templateId: 'tpl-1' });
      const qb = makeCommunityQb([row], [{ orgName: null, thumbsUpCount: '0', viewerThumb: '0' }]);
      templateRead.createQueryBuilder.mockReturnValue(qb);
      const cat = makeCategory('cat-hydrated');
      templateRead.find.mockResolvedValue([{ templateId: 'tpl-1', categories: [cat] }]);

      const result = await service.listCommunity(ORG_A, makeCaller());

      expect(result.items).toHaveLength(1);
      expect(result.items[0].categories).toEqual([expect.objectContaining({ categoryId: 'cat-hydrated', name: 'Category cat-hydrated' })]);
    });

    it('F2: category hydration find() restricts the ROOT select to templateId (does not re-fetch the page rows jsonb columns)', async () => {
      const row = makeTemplate({ templateId: 'tpl-1' });
      const qb = makeCommunityQb([row], [{ orgName: null, thumbsUpCount: '0', viewerThumb: '0', createdAtRaw: '2026-01-01T00:00:00.000000Z' }]);
      templateRead.createQueryBuilder.mockReturnValue(qb);
      templateRead.find.mockResolvedValue([{ templateId: 'tpl-1', categories: [] }]);

      await service.listCommunity(ORG_A, makeCaller());

      // The bulk categories fetch must NOT re-load the heavy jsonb columns already
      // present on the paginated entities — only the PK (join key) + the relation.
      expect(templateRead.find).toHaveBeenCalledWith(
        expect.objectContaining({
          relations: { categories: true },
          select: { templateId: true },
        }),
      );
    });

    // ─── keyset cursor decode / boundary / nextCursor (2026-08-13-communitytem-1-2, 1-5) ──

    it('keyset round-trip: page-1 nextCursor drives page-2 boundary WHERE on the (createdAt, templateId) tuple, preserving MICROSECOND precision (F3)', async () => {
      // The boundary row's stored createdAt carries microseconds (…06.123456Z);
      // the hydrated entity Date only has ms. The cursor must be encoded from the
      // raw µs `createdAtRaw` column, not the ms-truncated entity Date, so page 2's
      // `< cursor` cannot skip a row sharing the boundary's millisecond.
      const boundaryCreatedAtRaw = '2026-03-03T04:05:06.123456Z';
      const rows = [
        makeTemplate({ templateId: 'tpl-1', createdAt: new Date('2026-03-05') }),
        makeTemplate({ templateId: 'tpl-2', createdAt: new Date('2026-03-03T04:05:06.123Z') }),
        makeTemplate({ templateId: 'tpl-3', createdAt: new Date('2026-03-01') }),
      ];
      const raw = [
        { orgName: null, thumbsUpCount: '0', viewerThumb: '0', createdAtRaw: '2026-03-05T00:00:00.000000Z' },
        { orgName: null, thumbsUpCount: '0', viewerThumb: '0', createdAtRaw: boundaryCreatedAtRaw },
        { orgName: null, thumbsUpCount: '0', viewerThumb: '0', createdAtRaw: '2026-03-01T00:00:00.000000Z' },
      ];
      const page1Qb = makeCommunityQb(rows, raw); // 3 rows, limit 2 → hasMore, boundary = last-of-page = tpl-2
      templateRead.createQueryBuilder.mockReturnValue(page1Qb);
      templateRead.find.mockResolvedValue([]);

      const page1 = await service.listCommunity(ORG_A, makeCaller(), 2);

      expect(page1.nextCursor).not.toBeNull();
      expect(page1Qb.andWhere).not.toHaveBeenCalled(); // page 1 has no cursor boundary

      const page2Qb = makeCommunityQb([], []);
      templateRead.createQueryBuilder.mockReturnValue(page2Qb);
      await service.listCommunity(ORG_A, makeCaller(), 2, page1.nextCursor!);

      // The cursor decoded back to the FULL-precision boundary instant (µs intact,
      // cast to timestamptz) and became the WHERE — the ms-truncating old encode
      // would have dropped the '456' and could skip a same-ms/smaller-µs row.
      expect(page2Qb.andWhere).toHaveBeenCalledWith('(t."createdAt", t."templateId") < (:cursorCreatedAt::timestamptz, :cursorTemplateId)', { cursorCreatedAt: boundaryCreatedAtRaw, cursorTemplateId: 'tpl-2' });
    });

    it('malformed cursor → first page (no boundary WHERE applied, does not throw)', async () => {
      const qb = makeCommunityQb([], []);
      templateRead.createQueryBuilder.mockReturnValue(qb);

      const result = await service.listCommunity(ORG_A, makeCaller(), 30, 'not-a-valid-cursor!!!');

      expect(result.items).toEqual([]);
      expect(qb.andWhere).not.toHaveBeenCalled();
    });
  });

  // ─── getDetail() ─────────────────────────────────────────────────────────

  describe('getDetail()', () => {
    it('403 when caller.membershipOrgIds does not include orgId', async () => {
      const caller = makeCaller({ membershipOrgIds: ['some-other-org'] });

      await expect(service.getDetail(ORG_A, caller, TPL_ID)).rejects.toBeInstanceOf(ForbiddenException);
      expect(templateRead.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('LIVE community row → CommunityTemplateDetailDTO with nodes/edges, carries @cross-org comment', async () => {
      const row = makeTemplate({ templateId: TPL_ID, reviewStatus: TemplateReviewStatusENUM.LIVE, nodes: [{ id: 'n1' }] as never, edges: [{ id: 'e1' }] as never });
      const qb = makeCommunityQb([row], [{ orgName: null, thumbsUpCount: '2', viewerThumb: '0' }]);
      templateRead.createQueryBuilder.mockReturnValue(qb);

      const result = await service.getDetail(ORG_A, makeCaller(), TPL_ID);

      expect(result.templateId).toBe(TPL_ID);
      expect(result.nodes).toEqual([{ id: 'n1' }]);
      expect(result.edges).toEqual([{ id: 'e1' }]);
      expect(result.thumbsUpCount).toBe(2);

      const whereCalls = (qb.where.mock.calls as unknown[][]).map((args) => args[0]);
      expect(whereCalls.some((sql) => typeof sql === 'string' && sql.includes('t."reviewStatus" = \'LIVE\''))).toBe(true);
      const commentCalls = (qb.comment.mock.calls as unknown[][]).map((args) => args[0]);
      expect(commentCalls.some((c) => typeof c === 'string' && c.startsWith('@cross-org:'))).toBe(true);
    });

    it('no matching LIVE community row (PENDING_REVIEW/SUSPENDED/REJECTED, or missing) → NotFoundException', async () => {
      const qb = makeCommunityQb([], []);
      templateRead.createQueryBuilder.mockReturnValue(qb);

      await expect(service.getDetail(ORG_A, makeCaller(), TPL_ID)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('anonymity invariant: detail never carries organizationId / publishedByUserId / scanVerdict / sourceFlowId', async () => {
      const row = makeTemplate({
        templateId: TPL_ID,
        organizationId: ORG_A,
        publishedByUserId: USER_ID,
        sourceFlowId: FLOW_ID,
        scanVerdict: { findings: ['x'] } as unknown as Template['scanVerdict'],
      });
      const qb = makeCommunityQb([row], [{ orgName: null, thumbsUpCount: '0', viewerThumb: '0' }]);
      templateRead.createQueryBuilder.mockReturnValue(qb);

      const result = await service.getDetail(ORG_A, makeCaller(), TPL_ID);

      const json = JSON.stringify(result);
      expect(json).not.toContain(ORG_A);
      expect(json).not.toContain(USER_ID);
      expect(json).not.toContain(FLOW_ID);
      expect(json).not.toContain('scanVerdict');
    });
  });

  // ─── getDetail() serve-time blanking backstop (SVC-SEC-146) ────────────────
  // A COMMUNITY row published while the publish-time blanker was a no-op still
  // carries secrets in its stored `nodes`. The mapper serves `t.nodes` verbatim,
  // so getDetail MUST re-blank the server-authoritative fields before mapping,
  // else a historical row leaks its secrets to every org that opens the catalog.
  // (This suite constructs the service with a real manifest so the CONNECTOR_
  // INSTANCE + SECRET type gates fire — the module-level applyBlanking mock is
  // irrelevant here: getDetail uses blankSecretFieldsForServe, not applyBlanking.)

  describe('getDetail() — serve-time blanking backstop (SVC-SEC-146)', () => {
    const SECRET_COMPONENT_ID = 'test.secretcomp';
    const SECRET_REF_UUID = '018f4e2a-1b2c-7d3e-8f90-1a2b3c4d5e6f'; // content-heuristic-exempt — only the manifest TYPE catches it
    const ANTHROPIC_KEY = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789';

    function secretManifest(): ComponentManifestDTO {
      return {
        componentId: SECRET_COMPONENT_ID,
        vendor: 'test',
        name: 'secretcomp',
        displayName: 'Secret Comp',
        description: '',
        icon: '',
        category: ComponentCategoryENUM.CONNECTOR,
        kind: ComponentKindENUM.ACTION,
        version: 1,
        changelog: [],
        inputs: [
          { type: InputTypeENUM.SECRET, name: 'apiKey', displayName: 'API Key' },
          { type: InputTypeENUM.CONNECTOR_INSTANCE, name: 'conn', displayName: 'Connection', vendor: 'test' },
          { type: InputTypeENUM.STRING, name: 'channel', displayName: 'Channel' },
          { type: InputTypeENUM.STRING, name: 'notes', displayName: 'Notes' },
        ],
        outputs: [],
      };
    }

    function makeServiceWithManifest(): InstanceType<typeof CommunityTemplateServiceType> {
      return new CommunityTemplateService(
        templateWrite as unknown as Repository<Template>,
        templateRead as unknown as Repository<Template>,
        flowRead as unknown as Repository<Flow>,
        flowVersionRead as unknown as Repository<FlowVersion>,
        categoryRead as unknown as Repository<Category>,
        ratingRead as unknown as Repository<TemplateRating>,
        dataSource as unknown as DataSource,
        events as unknown as KFEventEmitterV2,
        [secretManifest()],
      );
    }

    it('BLANKS a historical LIVE row: SECRET + CONNECTOR_INSTANCE + secret-shaped plaintext stripped on serve; ordinary field kept', async () => {
      const secretNode: FlowNode = {
        id: 'n1',
        type: 'component',
        position: { x: 0, y: 0 },
        data: { componentId: SECRET_COMPONENT_ID, apiKey: SECRET_REF_UUID, conn: SECRET_REF_UUID, notes: ANTHROPIC_KEY, channel: '#ops' },
      };
      const row = makeTemplate({ templateId: TPL_ID, reviewStatus: TemplateReviewStatusENUM.LIVE, nodes: [secretNode], edges: [] });
      const qb = makeCommunityQb([row], [{ orgName: null, thumbsUpCount: '0', viewerThumb: '0' }]);
      templateRead.createQueryBuilder.mockReturnValue(qb);

      const result = await makeServiceWithManifest().getDetail(ORG_A, makeCaller(), TPL_ID);

      const data = (result.nodes[0].data ?? {}) as Record<string, unknown>;
      expect(data.apiKey).toBeUndefined(); // SECRET (bare secretRefId) — manifest TYPE gate
      expect(data.conn).toBeUndefined(); // CONNECTOR_INSTANCE — manifest TYPE gate
      expect(data.notes).toBeUndefined(); // secret-shaped plaintext — content heuristic
      expect(data.channel).toBe('#ops'); // ordinary field survives
      expect(data.componentId).toBe(SECRET_COMPONENT_ID); // reserved key untouched

      // The secret VALUES must not survive anywhere in the served payload.
      const json = JSON.stringify(result);
      expect(json).not.toContain(SECRET_REF_UUID);
      expect(json).not.toContain(ANTHROPIC_KEY);
    });
  });
});
