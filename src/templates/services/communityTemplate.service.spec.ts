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
    hasPlatformPermission: jest.fn().mockReturnValue(false),
    hasOrgRole: jest.fn().mockReturnValue(false),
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
  captured: { setValues?: Record<string, unknown>; whereParams?: Record<string, unknown>; addAndRemove?: unknown[] };
}
function makeTxEm(opts: { affected?: number; executeError?: Error } = {}): FakeTxEm {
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
    execute: jest.fn().mockImplementation(() => (opts.executeError ? Promise.reject(opts.executeError) : Promise.resolve({ affected: opts.affected ?? 1, raw: {} }))),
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

    templateWrite = { findOne: jest.fn(), save: jest.fn() };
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

  // ─── publish() ───────────────────────────────────────────────────────────

  describe('publish()', () => {
    it('happy path: blanks nodes, saves a SCANNING COMMUNITY row, emits template.community_published {mode: INITIAL}', async () => {
      const sourceNodes = [{ id: 'n1', type: 'component', position: { x: 0, y: 0 }, data: {} }];
      flowVersionRead.findOne.mockResolvedValue(makeFlowVersion({ nodes: sourceNodes, edges: [{ id: 'e1' }] as never, viewport: { x: 0, y: 0, zoom: 1 } }));
      applyBlanking.mockReturnValue([{ id: 'n1-blanked' }]);
      templateWrite.save.mockImplementation((entity: Partial<Template>) => Promise.resolve({ ...entity, templateId: TPL_ID }));

      const dto = makeDTO({ blankedFields: [{ nodeId: 'n1', fieldName: 'secret' }] });
      const result = await service.publish(ORG_A, USER_ID, dto);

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

      await expect(service.publish(ORG_A, USER_ID, makeDTO())).rejects.toThrow('blanking exploded');
      expect(templateWrite.save).not.toHaveBeenCalled();
      expect(events.sendMessage).not.toHaveBeenCalled();
    });

    it('unknown sourceFlowId → NotFoundException', async () => {
      flowRead.findOne.mockResolvedValue(null);

      await expect(service.publish(ORG_A, USER_ID, makeDTO())).rejects.toBeInstanceOf(NotFoundException);
      expect(templateWrite.save).not.toHaveBeenCalled();
      expect(events.sendMessage).not.toHaveBeenCalled();
    });

    it('name collision (unique-violation from save) → ConflictException', async () => {
      const err = Object.assign(new QueryFailedError('', [], new Error()), {
        message: `duplicate key value violates unique constraint "uq_template_name_per_scope"`,
      });
      templateWrite.save.mockRejectedValue(err);

      await expect(service.publish(ORG_A, USER_ID, makeDTO())).rejects.toBeInstanceOf(ConflictException);
      expect(events.sendMessage).not.toHaveBeenCalled();
    });
  });

  // ─── publishUpdate() ─────────────────────────────────────────────────────

  describe('publishUpdate()', () => {
    it('loads the row scoped by templateId + organizationId + scope=COMMUNITY', async () => {
      templateWrite.findOne.mockResolvedValue(makeTemplate({ reviewStatus: TemplateReviewStatusENUM.LIVE, pendingReviewStatus: null }));
      templateWrite.save.mockImplementation((entity: Template) => Promise.resolve(entity));

      await service.publishUpdate(ORG_A, USER_ID, TPL_ID, makeDTO());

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
      const result = await service.publishUpdate(ORG_A, USER_ID, TPL_ID, dto);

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

      await expect(service.publishUpdate(ORG_A, USER_ID, TPL_ID, makeDTO())).rejects.toThrow('blanking exploded');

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
      const result = await service.publishUpdate(ORG_A, USER_ID, TPL_ID, dto);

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
      const result = await service.publishUpdate(ORG_A, USER_ID, TPL_ID, dto);

      expect(categoryRead.findBy).toHaveBeenCalledWith({ categoryId: In(['cat-new']) });
      expect(result.categories).toEqual([newCategory]);
    });

    it('REJECTED row: replaces primary nodes/edges, reviewStatus=SCANNING, reviewNote=null; emits {mode: INITIAL}', async () => {
      const rejected = makeTemplate({ reviewStatus: TemplateReviewStatusENUM.REJECTED, pendingReviewStatus: null, reviewNote: 'contained a secret-shaped string' });
      templateWrite.findOne.mockResolvedValue(rejected);
      const sourceNodes = [{ id: 'n3', type: 'component', position: { x: 0, y: 0 }, data: {} }];
      flowVersionRead.findOne.mockResolvedValue(makeFlowVersion({ nodes: sourceNodes, edges: [] as never, viewport: { x: 0, y: 0, zoom: 1 } }));
      applyBlanking.mockReturnValue([{ id: 'n3-blanked' }]);
      templateWrite.save.mockImplementation((entity: Template) => Promise.resolve(entity));

      const result = await service.publishUpdate(ORG_A, USER_ID, TPL_ID, makeDTO());

      expect(result.nodes).toEqual([{ id: 'n3-blanked' }]);
      expect(result.reviewStatus).toBe(TemplateReviewStatusENUM.SCANNING);
      expect(result.reviewNote).toBeNull();
      expect(result.pendingReviewStatus).toBeNull();
      expect(events.sendMessage).toHaveBeenCalledWith(TEMPLATE_COMMUNITY_PUBLISHED, {
        templateId: TPL_ID,
        organizationId: ORG_A,
        mode: 'INITIAL',
      });
    });

    it('ARCHIVED (unpublished) row → ConflictException (must be republished, not updated)', async () => {
      templateWrite.findOne.mockResolvedValue(makeTemplate({ status: TemplateStatusENUM.ARCHIVED, reviewStatus: TemplateReviewStatusENUM.LIVE, pendingReviewStatus: null }));

      await expect(service.publishUpdate(ORG_A, USER_ID, TPL_ID, makeDTO())).rejects.toBeInstanceOf(ConflictException);
      expect(templateWrite.save).not.toHaveBeenCalled();
      expect(events.sendMessage).not.toHaveBeenCalled();
    });

    it('row already SCANNING → ConflictException', async () => {
      templateWrite.findOne.mockResolvedValue(makeTemplate({ reviewStatus: TemplateReviewStatusENUM.SCANNING, pendingReviewStatus: null }));

      await expect(service.publishUpdate(ORG_A, USER_ID, TPL_ID, makeDTO())).rejects.toBeInstanceOf(ConflictException);
      expect(templateWrite.save).not.toHaveBeenCalled();
      expect(events.sendMessage).not.toHaveBeenCalled();
    });

    it('pendingReviewStatus already set (update in flight) → ConflictException', async () => {
      templateWrite.findOne.mockResolvedValue(makeTemplate({ reviewStatus: TemplateReviewStatusENUM.LIVE, pendingReviewStatus: TemplateReviewStatusENUM.SCANNING }));

      await expect(service.publishUpdate(ORG_A, USER_ID, TPL_ID, makeDTO())).rejects.toBeInstanceOf(ConflictException);
      expect(templateWrite.save).not.toHaveBeenCalled();
      expect(events.sendMessage).not.toHaveBeenCalled();
    });

    it('primary reviewStatus PENDING_REVIEW (neither LIVE nor REJECTED) → ConflictException', async () => {
      templateWrite.findOne.mockResolvedValue(makeTemplate({ reviewStatus: TemplateReviewStatusENUM.PENDING_REVIEW, pendingReviewStatus: null }));

      await expect(service.publishUpdate(ORG_A, USER_ID, TPL_ID, makeDTO())).rejects.toBeInstanceOf(ConflictException);
      expect(templateWrite.save).not.toHaveBeenCalled();
    });

    it('template not found in this org / not COMMUNITY → NotFoundException', async () => {
      templateWrite.findOne.mockResolvedValue(null);

      await expect(service.publishUpdate(ORG_A, USER_ID, TPL_ID, makeDTO())).rejects.toBeInstanceOf(NotFoundException);
      expect(templateWrite.save).not.toHaveBeenCalled();
    });

    // ─── version guard / TOCTOU (2026-08-13-communitytem-1-1) ────────────────

    it('commits the update via a version-predicated UPDATE — WHERE carries the just-read lockVersion, SET stages the pending columns (not a bare save)', async () => {
      const live = makeTemplate({ reviewStatus: TemplateReviewStatusENUM.LIVE, pendingReviewStatus: null, lockVersion: 7 });
      templateWrite.findOne.mockResolvedValue(live);
      applyBlanking.mockReturnValue([{ id: 'staged' }]);
      const tx = makeTxEm({ affected: 1 });
      dataSource.transaction.mockImplementationOnce((cb: (em: unknown) => Promise<unknown>) => cb(tx.em));

      const result = await service.publishUpdate(ORG_A, USER_ID, TPL_ID, makeDTO({ name: 'V2' }));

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

      const settled = await Promise.allSettled([service.publishUpdate(ORG_A, USER_ID, TPL_ID, makeDTO()), service.publishUpdate(ORG_A, USER_ID, TPL_ID, makeDTO())]);

      expect(settled.map((s) => s.status).sort()).toEqual(['fulfilled', 'rejected']);
      const rejected = settled.find((s) => s.status === 'rejected') as PromiseRejectedResult;
      expect(rejected.reason).toBeInstanceOf(ConflictException);
      // Both attempts predicated the write on the SAME version they read — that
      // predicate is what serializes them; the DB rejects the second (affected 0).
      expect(winner.captured.whereParams).toMatchObject({ claimed: 3 });
      expect(loser.captured.whereParams).toMatchObject({ claimed: 3 });
      // The scan pipeline fires exactly once (the double-fire the finding names).
      expect(events.sendMessage).toHaveBeenCalledTimes(1);
      expect(events.sendMessage).toHaveBeenCalledWith(TEMPLATE_COMMUNITY_PUBLISHED, { templateId: TPL_ID, organizationId: ORG_A, mode: 'UPDATE' });
    });

    it('REJECTED-path republish rename → 409 name collision surfaces from the versioned commit (not a 500)', async () => {
      const rejected = makeTemplate({ reviewStatus: TemplateReviewStatusENUM.REJECTED, pendingReviewStatus: null });
      templateWrite.findOne.mockResolvedValue(rejected);
      const collision = Object.assign(new QueryFailedError('', [], new Error()), {
        message: `duplicate key value violates unique constraint "uq_template_name_per_scope"`,
      });
      dataSource.transaction.mockImplementationOnce((cb: (em: unknown) => Promise<unknown>) => cb(makeTxEm({ executeError: collision }).em));

      await expect(service.publishUpdate(ORG_A, USER_ID, TPL_ID, makeDTO({ name: 'Taken' }))).rejects.toBeInstanceOf(ConflictException);
      expect(events.sendMessage).not.toHaveBeenCalled();
    });
  });

  // ─── archive() ───────────────────────────────────────────────────────────

  describe('archive()', () => {
    it('sets status=ARCHIVED and emits template.archived', async () => {
      const live = makeTemplate({ status: TemplateStatusENUM.ACTIVE });
      templateWrite.findOne.mockResolvedValue(live);
      templateWrite.save.mockImplementation((entity: Template) => Promise.resolve(entity));

      await service.archive(ORG_A, USER_ID, TPL_ID);

      expect(templateWrite.findOne).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { templateId: TPL_ID, organizationId: ORG_A, scope: TemplateScopeENUM.COMMUNITY },
        }),
      );
      expect(templateWrite.save).toHaveBeenCalledWith(expect.objectContaining({ status: TemplateStatusENUM.ARCHIVED }));
      expect(events.sendMessage).toHaveBeenCalledWith(TEMPLATE_ARCHIVED, expect.objectContaining({ templateId: TPL_ID, organizationId: ORG_A, actorUserId: USER_ID }));
    });

    it('not found in this org → NotFoundException', async () => {
      templateWrite.findOne.mockResolvedValue(null);

      await expect(service.archive(ORG_A, USER_ID, TPL_ID)).rejects.toBeInstanceOf(NotFoundException);
      expect(templateWrite.save).not.toHaveBeenCalled();
      expect(events.sendMessage).not.toHaveBeenCalled();
    });

    it('already-ARCHIVED row → idempotent no-op: no redundant save, no second template.archived event (2026-08-13-communitytem-1-3)', async () => {
      // The controller advertises the route as Idempotent; a repeat archive must
      // not re-save or re-emit (each emit writes a mutation-audit row + may fan
      // out to side-effecting consumers). Negative control is the ACTIVE-row
      // test above, which DOES save + emit.
      templateWrite.findOne.mockResolvedValue(makeTemplate({ status: TemplateStatusENUM.ARCHIVED }));

      await service.archive(ORG_A, USER_ID, TPL_ID);

      expect(templateWrite.save).not.toHaveBeenCalled();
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
      const raw = rows.map(() => ({ orgName: null, thumbsUpCount: '0', viewerThumb: '0' }));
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

    // ─── keyset cursor decode / boundary / nextCursor (2026-08-13-communitytem-1-2, 1-5) ──

    it('keyset round-trip: page-1 nextCursor drives page-2 boundary WHERE on the (createdAt, templateId) tuple', async () => {
      const boundaryCreatedAt = new Date('2026-03-03T04:05:06.000Z');
      const rows = [makeTemplate({ templateId: 'tpl-1', createdAt: new Date('2026-03-05') }), makeTemplate({ templateId: 'tpl-2', createdAt: boundaryCreatedAt }), makeTemplate({ templateId: 'tpl-3', createdAt: new Date('2026-03-01') })];
      const raw = rows.map(() => ({ orgName: null, thumbsUpCount: '0', viewerThumb: '0' }));
      const page1Qb = makeCommunityQb(rows, raw); // 3 rows, limit 2 → hasMore, boundary = last-of-page = tpl-2
      templateRead.createQueryBuilder.mockReturnValue(page1Qb);
      templateRead.find.mockResolvedValue([]);

      const page1 = await service.listCommunity(ORG_A, makeCaller(), 2);

      expect(page1.nextCursor).not.toBeNull();
      expect(page1Qb.andWhere).not.toHaveBeenCalled(); // page 1 has no cursor boundary

      const page2Qb = makeCommunityQb([], []);
      templateRead.createQueryBuilder.mockReturnValue(page2Qb);
      await service.listCommunity(ORG_A, makeCaller(), 2, page1.nextCursor!);

      // The cursor decoded back to the exact boundary tuple and became the WHERE.
      expect(page2Qb.andWhere).toHaveBeenCalledWith('(t."createdAt", t."templateId") < (:cursorCreatedAt, :cursorTemplateId)', { cursorCreatedAt: boundaryCreatedAt, cursorTemplateId: 'tpl-2' });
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
