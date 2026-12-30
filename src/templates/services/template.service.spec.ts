import { Test } from '@nestjs/testing';
import { ConflictException, ForbiddenException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ALL_MANIFESTS } from '@kineticflux/runner/manifests';
import { DataSource, QueryFailedError, Relation, Repository } from 'typeorm';
import { plainToInstance } from 'class-transformer';
import {
  Category,
  CreateTemplateDTO,
  Flow,
  FlowGraph,
  FlowVersion,
  GraphPayloadDTO,
  Organization,
  PatchTemplateDTO,
  PermissionENUM,
  RoleENUM,
  StandardFields,
  Template,
  TemplateScopeENUM,
  TemplateStatusENUM,
  UpdateTemplateDTO,
  User,
} from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { TEMPLATE_ARCHIVED, TEMPLATE_CREATED, TEMPLATE_DELETED, TEMPLATE_PLATFORM_INGESTED_FROM_ORG, TEMPLATE_UNARCHIVED, TEMPLATE_UPDATED } from '../events/template.events.js';
import { TEMPLATE_LIST_MAX, TemplateService, type TemplateCaller } from './template.service.js';

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const ORG_A = 'org-aaaa-0000-0000-000000000001';
const ORG_B = 'org-bbbb-0000-0000-000000000002';
const USER_ID = 'user-0000-0000-0000-000000000001';
const TPL_ID = 'tpl-0000-0000-0000-000000000001';
const FLOW_ID = 'flow-0000-0000-0000-000000000001';
const CAT_ID = 'cat-0000-0000-0000-000000000001';

function makeTemplate(overrides: Partial<Template> = {}): Template {
  return {
    templateId: TPL_ID,
    scope: TemplateScopeENUM.PLATFORM,
    organizationId: null,
    name: 'My Template',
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
    publishedByUserId: null,
    attribution: null,
    reviewStatus: null,
    scanVerdict: null,
    sourceFlowId: null,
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

function makeFlowVersion(data: FlowGraph = { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } }): FlowVersion {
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

function makeCategory(id = CAT_ID): Category {
  return {
    categoryId: id,
    name: 'Test Category',
    icon: 'tag',
    color: 'BLUE',
    description: null,
    createdBy: null,
    createdAt: new Date(),
    updatedAt: new Date(),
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

function makePlatformAdminCaller(): TemplateCaller {
  // Includes ORG_A as a membership so PLATFORM-scoped template create/update
  // tests (which re-source from a flow whose organizationId === ORG_A) pass
  // the new _loadSourceFlow membership check introduced by the security-audit
  // followup. PLATFORM_ADMIN no longer bypasses source-flow org membership.
  return {
    userId: USER_ID,
    actingUserId: USER_ID,
    hasPlatformPermission: jest.fn().mockReturnValue(true),
    hasOrgRole: jest.fn().mockReturnValue(false),
    mayEditFlowsOf: () => true,
    membershipOrgIds: [ORG_A],
  };
}

// Suppress unused variable warning for RoleENUM (used in TemplateCaller type)
void (RoleENUM as unknown);

// Reads a mock's recorded calls as `unknown[][]` (narrowable) — replaces
// `fn.mock.calls` access that would otherwise surface as `any[][]`.
function mockCalls(fn: jest.Mock): unknown[][] {
  return fn.mock.calls as unknown[][];
}

// ─── Mock QueryBuilder ─────────────────────────────────────────────────────────

function makeQb(results: Template[] = []) {
  const qb: Record<string, jest.Mock> = {
    leftJoinAndSelect: jest.fn(),
    innerJoin: jest.fn(),
    andWhere: jest.fn(),
    orderBy: jest.fn(),
    take: jest.fn(),
    getMany: jest.fn().mockResolvedValue(results),
  };
  // chain-able
  for (const key of Object.keys(qb)) {
    if (key !== 'getMany') qb[key].mockReturnValue(qb);
  }
  return qb;
}

// QueryBuilder mock for the PLATFORM-scoped _loadSourceFlow path, which uses
// .createQueryBuilder().comment('@cross-org: ...').where(...).getOne() so the
// MissingOrgFilter guard lets the cross-org lookup through.
function makeFlowQb(flow: Flow | null) {
  const qb: Record<string, jest.Mock> = {
    comment: jest.fn(),
    where: jest.fn(),
    getOne: jest.fn().mockResolvedValue(flow),
  };
  for (const key of Object.keys(qb)) {
    if (key !== 'getOne') qb[key].mockReturnValue(qb);
  }
  return qb;
}

// Fake EntityManager for `dataSource.transaction(cb)`. The update path now uses a
// version-predicated `em.createQueryBuilder().update().set().where().execute()`
// (F2 — DB-enforced optimistic lock) plus an optional
// `.relation('categories').of(id).addAndRemove(add, remove)` join-table sync. A
// single chainable object backs both `.update()` and `.relation()`; `save`/
// `create`/`find`/`delete` remain for the create()/delete() paths.
interface FakeTxEm {
  em: {
    createQueryBuilder: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
    find: jest.Mock;
    delete: jest.Mock;
  };
  captured: { setValues?: Record<string, unknown>; addAndRemove?: unknown[]; whereParams?: unknown };
}
function makeTxEm(opts: { affected?: number; executeError?: Error } = {}): FakeTxEm {
  const captured: FakeTxEm['captured'] = {};
  const qb: Record<string, jest.Mock> = {
    update: jest.fn(),
    set: jest.fn().mockImplementation((v: Record<string, unknown>) => {
      captured.setValues = v;
      return qb;
    }),
    where: jest.fn().mockImplementation((_sql: unknown, params: unknown) => {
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
  const em = {
    createQueryBuilder: jest.fn().mockReturnValue(qb),
    create: jest.fn().mockImplementation((_cls: unknown, data: unknown) => data),
    save: jest.fn().mockImplementation((_cls: unknown, entity: unknown) => Promise.resolve(entity)),
    find: jest.fn().mockResolvedValue([]),
    delete: jest.fn().mockResolvedValue({ affected: 1, raw: {} }),
  };
  return { em, captured };
}

// ─── Test suite ───────────────────────────────────────────────────────────────

// Repo/collaborator mocks are plain jest.Mock bags (one Mock per stubbed
// method) so `expect(repo.save)` does not trip the unbound-method rule; they
// are passed to NestJS via `useValue` (which accepts the structural shape).
interface MockTemplateWrite {
  findOne: jest.Mock;
  save: jest.Mock;
  delete: jest.Mock;
  create: jest.Mock;
  createQueryBuilder: jest.Mock;
}

// Capturing UPDATE QueryBuilder for the REPO (archive/unarchive now issue a
// column-scoped `templateWrite.createQueryBuilder().update().set().where().execute()`
// instead of a full-entity save — roulette templateserv-1-1).
function makeRepoUpdateQb(opts: { affected?: number; executeError?: Error } = {}): { qb: Record<string, jest.Mock>; captured: { setValues?: Record<string, unknown>; whereParams?: unknown } } {
  const captured: { setValues?: Record<string, unknown>; whereParams?: unknown } = {};
  const qb: Record<string, jest.Mock> = {
    update: jest.fn(),
    set: jest.fn().mockImplementation((v: Record<string, unknown>) => {
      captured.setValues = v;
      return qb;
    }),
    where: jest.fn().mockImplementation((_sql: unknown, params: unknown) => {
      captured.whereParams = params;
      return qb;
    }),
    execute: jest.fn().mockImplementation(() => (opts.executeError ? Promise.reject(opts.executeError) : Promise.resolve({ affected: opts.affected ?? 1, raw: {} }))),
  };
  qb.update.mockReturnValue(qb);
  return { qb, captured };
}
interface MockTemplateRead {
  findOne: jest.Mock;
  createQueryBuilder: jest.Mock;
}
interface MockFlowRead {
  findOne: jest.Mock;
  find: jest.Mock;
  createQueryBuilder: jest.Mock;
}
interface MockFlowVersionRead {
  findOne: jest.Mock;
}
interface MockCategoryRead {
  findBy: jest.Mock;
}
interface MockEvents {
  sendMessage: jest.Mock;
}

describe('TemplateService', () => {
  let service: TemplateService;
  let templateWrite: MockTemplateWrite;
  let templateRead: MockTemplateRead;
  let flowRead: MockFlowRead;
  let flowVersionRead: MockFlowVersionRead;
  let categoryRead: MockCategoryRead;
  let events: MockEvents;
  let dataSource: { transaction: jest.Mock };

  beforeEach(async () => {
    templateWrite = {
      findOne: jest.fn(),
      save: jest.fn(),
      delete: jest.fn(),
      create: jest.fn(),
      // Default: a column-scoped UPDATE that affects 1 row. archive/unarchive tests
      // that inspect the SET payload override this with their own makeRepoUpdateQb().
      createQueryBuilder: jest.fn().mockImplementation(() => makeRepoUpdateQb().qb),
    };

    templateRead = {
      findOne: jest.fn(),
      createQueryBuilder: jest.fn(),
    };

    flowRead = {
      findOne: jest.fn(),
      find: jest.fn(),
      createQueryBuilder: jest.fn(),
    };

    flowVersionRead = {
      findOne: jest.fn(),
    };

    categoryRead = {
      findBy: jest.fn(),
    };

    events = {
      sendMessage: jest.fn().mockResolvedValue(undefined),
    };

    // Simple transaction mock that runs the callback with a fake EntityManager.
    // Tests that need custom em behaviour override with mockImplementationOnce.
    // The fake em backs both the update path's version-predicated QueryBuilder
    // (F2) and the create()/delete() save/find/delete paths.
    dataSource = {
      transaction: jest.fn().mockImplementation((cb: (em: unknown) => Promise<unknown>) => cb(makeTxEm().em)),
    };

    const moduleRef = await Test.createTestingModule({
      providers: [
        TemplateService,
        { provide: getRepositoryToken(Template), useValue: templateWrite },
        { provide: getRepositoryToken(Template, 'read'), useValue: templateRead },
        { provide: getRepositoryToken(Flow, 'read'), useValue: flowRead },
        { provide: getRepositoryToken(FlowVersion, 'read'), useValue: flowVersionRead },
        { provide: getRepositoryToken(Category, 'read'), useValue: categoryRead },
        { provide: DataSource, useValue: dataSource },
        { provide: KFEventEmitterV2, useValue: events },
      ],
    }).compile();

    service = moduleRef.get(TemplateService);
  });

  // ─── list ──────────────────────────────────────────────────────────────────

  describe('list()', () => {
    it('tenant scoping: non-admin with org memberships sees PLATFORM + own ORG rows', async () => {
      const qb = makeQb([makeTemplate()]);
      templateRead.createQueryBuilder.mockReturnValue(qb);

      const caller = makeCaller({ membershipOrgIds: [ORG_A] });
      await service.list({}, caller);

      const andWhereCalls = mockCalls(qb.andWhere);
      const scopeCall = andWhereCalls.find((args) => typeof args[0] === 'string' && args[0].includes('platformScope') && args[0].includes('orgScope'));
      expect(scopeCall).toBeDefined();
      expect(scopeCall![1]).toMatchObject({ orgIds: [ORG_A] });
    });

    it('tenant scoping: non-admin with no memberships sees only PLATFORM rows', async () => {
      const qb = makeQb([]);
      templateRead.createQueryBuilder.mockReturnValue(qb);

      const caller = makeCaller({ membershipOrgIds: [] });
      await service.list({}, caller);

      const andWhereCalls = mockCalls(qb.andWhere);
      const scopeCall = andWhereCalls.find((args) => typeof args[0] === 'string' && args[0].includes('t.scope = :platformScope'));
      expect(scopeCall).toBeDefined();
    });

    it('platform admin: no tenant-scoping WHERE clause appended', async () => {
      const qb = makeQb([makeTemplate()]);
      templateRead.createQueryBuilder.mockReturnValue(qb);

      const caller = makePlatformAdminCaller();
      await service.list({}, caller);

      const andWhereCalls = qb.andWhere.mock.calls.map(([sql]: [string]) => sql);
      const hasScopeFilter = andWhereCalls.some((sql) => sql.includes('platformScope'));
      expect(hasScopeFilter).toBe(false);
    });

    it('archive filter: status = ACTIVE clause when includeArchived not set', async () => {
      const qb = makeQb([]);
      templateRead.createQueryBuilder.mockReturnValue(qb);

      await service.list({}, makeCaller());

      const sqls = qb.andWhere.mock.calls.map(([s]: [string]) => s);
      expect(sqls).toContain('t.status = :activeStatus');
    });

    it('archive filter: status clause omitted when includeArchived=true + createdByMe=true', async () => {
      const qb = makeQb([]);
      templateRead.createQueryBuilder.mockReturnValue(qb);

      await service.list({ includeArchived: true, createdByMe: true }, makeCaller());

      const sqls = qb.andWhere.mock.calls.map(([s]: [string]) => s);
      expect(sqls).not.toContain('t.status = :activeStatus');
    });

    it('includeArchived=true without PLATFORM_ADMIN and without createdByMe → ForbiddenException', async () => {
      await expect(service.list({ includeArchived: true }, makeCaller())).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('includeArchived=true for PLATFORM_ADMIN caller → allowed', async () => {
      const qb = makeQb([]);
      templateRead.createQueryBuilder.mockReturnValue(qb);

      await expect(service.list({ includeArchived: true }, makePlatformAdminCaller())).resolves.toBeDefined();
    });

    it('createdByMe=true appends createdBy WHERE clause', async () => {
      const qb = makeQb([]);
      templateRead.createQueryBuilder.mockReturnValue(qb);

      await service.list({ createdByMe: true }, makeCaller());

      const calls = qb.andWhere.mock.calls;
      const hasCreatedBy = calls.some(([sql]: [string]) => sql.includes('t.createdBy = :userId'));
      expect(hasCreatedBy).toBe(true);
    });

    it('during impersonation createdByMe=true lists the templates of the target (svc-1003-02)', async () => {
      const qb = makeQb([]);
      templateRead.createQueryBuilder.mockReturnValue(qb);

      await service.list({ createdByMe: true }, makeCaller({ userId: 'staff', actingUserId: 'target' }));

      expect(qb.andWhere).toHaveBeenCalledWith('t.createdBy = :userId', { userId: 'target' });
    });

    it('categoryName filter appends INNER JOIN with LOWER comparison', async () => {
      const qb = makeQb([]);
      templateRead.createQueryBuilder.mockReturnValue(qb);

      await service.list({ categoryName: 'Marketing' }, makeCaller());

      expect(qb.innerJoin).toHaveBeenCalledWith('t.categories', 'filterCat', expect.stringContaining('LOWER(filterCat.name) = LOWER(:categoryName)'), { categoryName: 'Marketing' });
    });

    it('scope filter appends t.scope WHERE clause', async () => {
      const qb = makeQb([]);
      templateRead.createQueryBuilder.mockReturnValue(qb);

      await service.list({ scope: TemplateScopeENUM.PLATFORM }, makePlatformAdminCaller());

      const calls = qb.andWhere.mock.calls;
      const hasScopeFilter = calls.some(([sql]: [string]) => sql.includes('t.scope = :scope'));
      expect(hasScopeFilter).toBe(true);
    });

    // ─── legacy exclusion of COMMUNITY (community-templates Task 7, plan decision 5) ──

    it('unconditionally excludes COMMUNITY-scope rows for scope=ALL, even for PLATFORM_ADMIN', async () => {
      const qb = makeQb([]);
      templateRead.createQueryBuilder.mockReturnValue(qb);

      await service.list({ scope: 'ALL' }, makePlatformAdminCaller());

      const calls = qb.andWhere.mock.calls as unknown[][];
      const exclusion = calls.find((args) => typeof args[0] === 'string' && args[0].includes('t.scope <> :communityScope'));
      expect(exclusion).toBeDefined();
      expect(exclusion![1]).toMatchObject({ communityScope: TemplateScopeENUM.COMMUNITY });
    });

    it('unconditionally excludes COMMUNITY rows even when explicitly requested via scope=COMMUNITY', async () => {
      const qb = makeQb([]);
      templateRead.createQueryBuilder.mockReturnValue(qb);

      await service.list({ scope: TemplateScopeENUM.COMMUNITY }, makePlatformAdminCaller());

      const calls = qb.andWhere.mock.calls as unknown[][];
      // Both the explicit `scope = :scope` AND the unconditional `scope <> :communityScope`
      // predicates are appended — together they can never match a COMMUNITY row.
      expect(calls.some((args) => typeof args[0] === 'string' && args[0].includes('t.scope = :scope'))).toBe(true);
      expect(calls.some((args) => typeof args[0] === 'string' && args[0].includes('t.scope <> :communityScope'))).toBe(true);
    });

    it('default (no scope arg, regular org caller) still excludes COMMUNITY rows', async () => {
      const qb = makeQb([]);
      templateRead.createQueryBuilder.mockReturnValue(qb);

      await service.list({}, makeCaller());

      const calls = qb.andWhere.mock.calls as unknown[][];
      expect(calls.some((args) => typeof args[0] === 'string' && args[0].includes('t.scope <> :communityScope'))).toBe(true);
    });

    it('applies a defensive row ceiling (TEMPLATE_LIST_MAX) so scope=ALL cannot materialize unbounded (templateserv-1-3)', async () => {
      const qb = makeQb([]);
      templateRead.createQueryBuilder.mockReturnValue(qb);

      await service.list({ scope: 'ALL' }, makePlatformAdminCaller());

      expect(qb.take).toHaveBeenCalledWith(TEMPLATE_LIST_MAX);
    });
  });

  // ─── get ───────────────────────────────────────────────────────────────────

  describe('get()', () => {
    it('returns template when caller can view', async () => {
      const tpl = makeTemplate({ scope: TemplateScopeENUM.PLATFORM });
      templateRead.findOne.mockResolvedValue(tpl);

      const result = await service.get(TPL_ID, makeCaller());
      expect(result.templateId).toBe(TPL_ID);
    });

    it('SVC-SEC-146 serve backstop: blanks a secret-shaped plaintext field on a HISTORICAL row before returning it', async () => {
      // Manifest-free (real ALL_MANIFESTS): a secret pasted into a plain field is
      // caught by the content heuristic, proving the serve backstop is wired.
      const historical = makeTemplate({
        scope: TemplateScopeENUM.PLATFORM,
        nodes: [{ id: 'n1', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'x.y', notes: 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789', label: 'keep' } }] as never,
      });
      templateRead.findOne.mockResolvedValue(historical);

      const result = await service.get(TPL_ID, makeCaller());
      const data = (result.nodes[0].data ?? {}) as Record<string, unknown>;
      expect(data.notes).toBeUndefined(); // secret-shaped plaintext stripped
      expect(data.label).toBe('keep');
    });

    it('throws NotFoundException when template not found', async () => {
      templateRead.findOne.mockResolvedValue(null);
      await expect(service.get('missing', makeCaller())).rejects.toBeInstanceOf(NotFoundException);
    });

    it('throws NotFoundException (NOT ForbiddenException) when caller cannot view ORG template from different org', async () => {
      const tpl = makeTemplate({ scope: TemplateScopeENUM.ORG, organizationId: ORG_B });
      templateRead.findOne.mockResolvedValue(tpl);

      const caller = makeCaller({ membershipOrgIds: [ORG_A] }); // not in ORG_B
      await expect(service.get(TPL_ID, caller)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('throws NotFoundException for soft-deleted template', async () => {
      // deletedDate is a @DeleteDateColumn — findOne auto-appends
      // `WHERE deletedDate IS NULL`, so a soft-deleted row never returns
      // (the repo yields null, which the service maps to 404).
      templateRead.findOne.mockResolvedValue(null);
      await expect(service.get(TPL_ID, makeCaller())).rejects.toBeInstanceOf(NotFoundException);
    });

    // ─── _canViewTemplate x COMMUNITY (community-templates Task 7) ──────────────

    it('_canViewTemplate returns false for a COMMUNITY row for a regular caller — 404, even a member of the publishing org (served exclusively by the community catalog routes)', async () => {
      const tpl = makeTemplate({ scope: TemplateScopeENUM.COMMUNITY, organizationId: ORG_A });
      templateRead.findOne.mockResolvedValue(tpl);

      const caller = makeCaller({ membershipOrgIds: [ORG_A] });
      await expect(service.get(TPL_ID, caller)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('_canViewTemplate: a COMMUNITY row IS visible to a PLATFORM_ADMIN caller (admin review-queue dependency — no regression from the Task 7 legacy exclusion)', async () => {
      const tpl = makeTemplate({ scope: TemplateScopeENUM.COMMUNITY, organizationId: ORG_A });
      templateRead.findOne.mockResolvedValue(tpl);

      const result = await service.get(TPL_ID, makePlatformAdminCaller());
      expect(result.templateId).toBe(TPL_ID);
    });
  });

  // ─── create ────────────────────────────────────────────────────────────────

  describe('create()', () => {
    function makeCreateDTO(overrides: Partial<CreateTemplateDTO> = {}): CreateTemplateDTO {
      return {
        sourceFlowId: FLOW_ID,
        name: 'New Template',
        scope: TemplateScopeENUM.PLATFORM,
        blankedFields: [],
        categoryIds: [],
        ...overrides,
      };
    }

    function seedFlowVersion(data: FlowVersion['data'] = { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } }) {
      flowVersionRead.findOne.mockResolvedValue(makeFlowVersion(data));
    }

    beforeEach(() => {
      // PLATFORM-scope tests (default) hit the cross-org QB path; ORG-scope
      // tests hit findOne with the org predicate. Wire both — each test only
      // exercises one.
      flowRead.createQueryBuilder.mockReturnValue(makeFlowQb(makeFlow()));
      flowRead.findOne.mockResolvedValue(makeFlow());
      // Seed the FlowVersion read so _loadPublishedGraph resolves correctly.
      seedFlowVersion();
      categoryRead.findBy.mockResolvedValue([]);
      // _reload now reads from the writer (F3, read-your-writes)
      templateWrite.findOne.mockResolvedValue(makeTemplate({ templateId: TPL_ID }));
    });

    it('emits template.created with correct payload', async () => {
      const caller = makeCaller({
        hasPlatformPermission: jest.fn().mockImplementation((p: PermissionENUM) => p === PermissionENUM.TEMPLATE_CREATE_PLATFORM),
      });

      // The transaction callback runs em.save which returns the entity.
      // We need the templateId to come back, so configure the em.save mock.
      dataSource.transaction.mockImplementationOnce(async (cb: (em: unknown) => Promise<unknown>) => {
        const fakeEm = {
          create: jest.fn().mockReturnValue({ ...makeTemplate(), templateId: TPL_ID }),
          save: jest.fn().mockResolvedValue({ ...makeTemplate(), templateId: TPL_ID }),
        };
        return cb(fakeEm);
      });

      await service.create(makeCreateDTO(), caller);

      expect(events.sendMessage).toHaveBeenCalledWith(TEMPLATE_CREATED, expect.objectContaining({ templateId: TPL_ID, actorUserId: USER_ID }));
    });

    it('applies blanking to flow nodes', async () => {
      const caller = makeCaller({
        hasPlatformPermission: jest.fn().mockImplementation((p: PermissionENUM) => p === PermissionENUM.TEMPLATE_CREATE_PLATFORM),
      });

      let capturedNodes: unknown;
      dataSource.transaction.mockImplementationOnce(async (cb: (em: unknown) => Promise<unknown>) => {
        const fakeEm = {
          create: jest.fn().mockImplementation((_cls: unknown, data: Record<string, unknown>) => {
            capturedNodes = data.nodes;
            return { ...makeTemplate(), templateId: TPL_ID };
          }),
          save: jest.fn().mockResolvedValue({ ...makeTemplate(), templateId: TPL_ID }),
        };
        return cb(fakeEm);
      });

      const nodes = [{ id: 'n1', type: 'default', position: { x: 0, y: 0 }, data: {} }];
      const customGraph = { nodes, edges: [], viewport: { x: 0, y: 0, zoom: 1 } };
      // PLATFORM-scope create → cross-org QB path
      flowRead.createQueryBuilder.mockReturnValue(makeFlowQb(makeFlow()));
      // Seed the version with the same graph so _loadPublishedGraph returns the right nodes.
      seedFlowVersion(customGraph);

      await service.create(makeCreateDTO(), caller);
      // blanking was called — even with empty blankedFields, nodes should pass through
      expect(capturedNodes).toEqual(nodes);
    });

    // F1: aiSummary/aiUsageNotes must actually be persisted (they were declared
    // writable on the DTO but the service never copied them, leaving the columns
    // permanently NULL and the Assist template-context feature inert).
    it('persists aiSummary and aiUsageNotes from the DTO', async () => {
      const caller = makeCaller({
        hasPlatformPermission: jest.fn().mockImplementation((p: PermissionENUM) => p === PermissionENUM.TEMPLATE_CREATE_PLATFORM),
      });

      let created: Record<string, unknown> | undefined;
      dataSource.transaction.mockImplementationOnce(async (cb: (em: unknown) => Promise<unknown>) => {
        const fakeEm = {
          create: jest.fn().mockImplementation((_cls: unknown, data: Record<string, unknown>) => {
            created = data;
            return { ...makeTemplate(), templateId: TPL_ID };
          }),
          save: jest.fn().mockResolvedValue({ ...makeTemplate(), templateId: TPL_ID }),
        };
        return cb(fakeEm);
      });

      await service.create(makeCreateDTO({ aiSummary: 'short summary', aiUsageNotes: 'longer usage notes' }), caller);

      expect(created).toMatchObject({ aiSummary: 'short summary', aiUsageNotes: 'longer usage notes' });
    });

    it('defaults aiSummary/aiUsageNotes to null when absent from the DTO', async () => {
      const caller = makeCaller({
        hasPlatformPermission: jest.fn().mockImplementation((p: PermissionENUM) => p === PermissionENUM.TEMPLATE_CREATE_PLATFORM),
      });

      let created: Record<string, unknown> | undefined;
      dataSource.transaction.mockImplementationOnce(async (cb: (em: unknown) => Promise<unknown>) => {
        const fakeEm = {
          create: jest.fn().mockImplementation((_cls: unknown, data: Record<string, unknown>) => {
            created = data;
            return { ...makeTemplate(), templateId: TPL_ID };
          }),
          save: jest.fn().mockResolvedValue({ ...makeTemplate(), templateId: TPL_ID }),
        };
        return cb(fakeEm);
      });

      await service.create(makeCreateDTO(), caller);

      expect(created).toMatchObject({ aiSummary: null, aiUsageNotes: null });
    });

    it('PLATFORM scope without TEMPLATE_CREATE_PLATFORM → ForbiddenException', async () => {
      const caller = makeCaller({ hasPlatformPermission: jest.fn().mockReturnValue(false) });
      await expect(service.create(makeCreateDTO({ scope: TemplateScopeENUM.PLATFORM }), caller)).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('ORG scope when caller is not a member of the org → ForbiddenException', async () => {
      const caller = makeCaller({ membershipOrgIds: [] }); // not in ORG_A
      await expect(service.create(makeCreateDTO({ scope: TemplateScopeENUM.ORG, organizationId: ORG_A }), caller)).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('ORG scope without TEMPLATE_CREATE_ORG permission → ForbiddenException', async () => {
      const caller = makeCaller({
        membershipOrgIds: [ORG_A],
        hasPlatformPermission: jest.fn().mockReturnValue(false),
      });
      await expect(service.create(makeCreateDTO({ scope: TemplateScopeENUM.ORG, organizationId: ORG_A }), caller)).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('invalid categoryIds → UnprocessableEntityException with unknownCategoryIds', async () => {
      const caller = makeCaller({
        hasPlatformPermission: jest.fn().mockImplementation((p: PermissionENUM) => p === PermissionENUM.TEMPLATE_CREATE_PLATFORM),
      });

      categoryRead.findBy.mockResolvedValue([]); // none found
      await expect(service.create(makeCreateDTO({ categoryIds: [CAT_ID] }), caller)).rejects.toBeInstanceOf(UnprocessableEntityException);
    });

    it('name collision → ConflictException', async () => {
      const caller = makeCaller({
        hasPlatformPermission: jest.fn().mockImplementation((p: PermissionENUM) => p === PermissionENUM.TEMPLATE_CREATE_PLATFORM),
      });

      const err = Object.assign(new QueryFailedError('', [], new Error()), {
        message: `duplicate key value violates unique constraint "uq_template_name_per_scope"`,
      });
      dataSource.transaction.mockImplementationOnce(async (cb: (em: unknown) => Promise<unknown>) => {
        const fakeEm = {
          create: jest.fn().mockReturnValue(makeTemplate()),
          save: jest.fn().mockRejectedValue(err),
        };
        return cb(fakeEm);
      });

      await expect(service.create(makeCreateDTO(), caller)).rejects.toBeInstanceOf(ConflictException);
    });

    it('ORG scope flow from different org → NotFoundException', async () => {
      const caller = makeCaller({
        membershipOrgIds: [ORG_A],
        hasPlatformPermission: jest.fn().mockImplementation((p: PermissionENUM) => p === PermissionENUM.TEMPLATE_CREATE_ORG),
      });

      // ORG-scope path scopes findOne by { flowId, organizationId: orgId }, so a
      // flow that lives in ORG_B simply doesn't match → null → 404.
      flowRead.findOne.mockResolvedValue(null);
      await expect(service.create(makeCreateDTO({ scope: TemplateScopeENUM.ORG, organizationId: ORG_A }), caller)).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  // ─── update ────────────────────────────────────────────────────────────────

  describe('update()', () => {
    function makeUpdateDTO(overrides: Partial<UpdateTemplateDTO> = {}): UpdateTemplateDTO {
      return {
        sourceFlowId: FLOW_ID,
        name: 'Updated Name',
        lockVersion: 1,
        ...overrides,
      };
    }

    beforeEach(() => {
      templateWrite.findOne.mockResolvedValue(makeTemplate({ scope: TemplateScopeENUM.PLATFORM }));
      // PLATFORM-scoped existing template → cross-org QB path; provide both so
      // ORG-scoped update tests still work via findOne.
      flowRead.createQueryBuilder.mockReturnValue(makeFlowQb(makeFlow()));
      flowRead.findOne.mockResolvedValue(makeFlow());
      // Seed the FlowVersion read so _loadPublishedGraph resolves correctly.
      flowVersionRead.findOne.mockResolvedValue(makeFlowVersion());
      categoryRead.findBy.mockResolvedValue([]);
      // _reload reads from the writer (F3); the load mock above serves it too.
      // update() goes through dataSource.transaction — default mock suffices
    });

    it('re-sources nodes from sourceFlowId and emits template.updated', async () => {
      const caller = makePlatformAdminCaller();

      await service.update(TPL_ID, makeUpdateDTO(), caller);

      // PLATFORM-scoped templates re-source the flow via the cross-org QB path.
      expect(flowRead.createQueryBuilder).toHaveBeenCalled();
      expect(events.sendMessage).toHaveBeenCalledWith(TEMPLATE_UPDATED, expect.objectContaining({ templateId: TPL_ID, actorUserId: USER_ID, mode: 'sourced' }));
    });

    it('calls canEditTemplate — non-admin on PLATFORM template → ForbiddenException', async () => {
      const caller = makeCaller({ hasPlatformPermission: jest.fn().mockReturnValue(false) });
      await expect(service.update(TPL_ID, makeUpdateDTO(), caller)).rejects.toBeInstanceOf(ForbiddenException);
    });

    it.each([
      ['target', true],
      ['staff', false],
    ])('during impersonation a template of %s may be changed: %s, and the administrator is recorded (svc-1003-02)', async (createdBy, allowed) => {
      templateWrite.findOne.mockResolvedValue(makeTemplate({ scope: TemplateScopeENUM.ORG, organizationId: ORG_A, createdBy }));
      const tx = makeTxEm();
      dataSource.transaction.mockImplementationOnce((cb: (em: unknown) => Promise<unknown>) => cb(tx.em));

      const updated = service.update(TPL_ID, makeUpdateDTO(), makeCaller({ userId: 'staff', actingUserId: 'target' }));

      if (!allowed) return expect(updated).rejects.toBeInstanceOf(ForbiddenException);
      await updated;
      expect(tx.captured.setValues?.updatedBy).toBe('staff');
      expect(events.sendMessage).toHaveBeenCalledWith(TEMPLATE_UPDATED, expect.objectContaining({ actorUserId: 'staff' }));
    });

    it('replaces categories when categoryIds provided (join-table delta synced in-tx)', async () => {
      const caller = makePlatformAdminCaller();
      const cat = makeCategory();
      categoryRead.findBy.mockResolvedValue([cat]);
      // Load returns a template with NO existing categories, so the new cat is a
      // pure add (F2: em.update does not cascade the ManyToMany join table, so the
      // service syncs the delta via .relation().of().addAndRemove()).
      templateWrite.findOne.mockResolvedValue(makeTemplate({ scope: TemplateScopeENUM.PLATFORM, categories: [] }));

      const tx = makeTxEm();
      dataSource.transaction.mockImplementationOnce((cb: (em: unknown) => Promise<unknown>) => cb(tx.em));

      await service.update(TPL_ID, makeUpdateDTO({ categoryIds: [CAT_ID] }), caller);
      // addAndRemove(toAdd, toRemove): the new category added, nothing removed.
      expect(tx.captured.addAndRemove).toEqual([[cat], []]);
    });

    it('updates updatedBy to caller.userId (in the version-predicated UPDATE set)', async () => {
      const caller = makePlatformAdminCaller();
      const tx = makeTxEm();
      dataSource.transaction.mockImplementationOnce((cb: (em: unknown) => Promise<unknown>) => cb(tx.em));

      await service.update(TPL_ID, makeUpdateDTO(), caller);
      expect(tx.captured.setValues?.updatedBy).toBe(USER_ID);
    });

    it('name collision in update → ConflictException', async () => {
      const caller = makePlatformAdminCaller();
      const err = Object.assign(new QueryFailedError('', [], new Error()), {
        message: `duplicate key value violates unique constraint "uq_template_name_per_scope"`,
      });
      // The unique-name violation now surfaces from the UPDATE .execute().
      const tx = makeTxEm({ executeError: err });
      dataSource.transaction.mockImplementationOnce((cb: (em: unknown) => Promise<unknown>) => cb(tx.em));

      await expect(service.update(TPL_ID, makeUpdateDTO(), caller)).rejects.toBeInstanceOf(ConflictException);
    });

    it('wraps the write in a transaction via a version-predicated UPDATE (not templateWrite.save)', async () => {
      const caller = makePlatformAdminCaller();
      const tx = makeTxEm();
      dataSource.transaction.mockImplementationOnce((cb: (em: unknown) => Promise<unknown>) => cb(tx.em));

      await service.update(TPL_ID, makeUpdateDTO(), caller);
      // F2: the write is a version-predicated conditional UPDATE (WHERE carries
      // the claimed lockVersion), not an em.save / templateWrite.save.
      expect(tx.em.createQueryBuilder).toHaveBeenCalled();
      expect(tx.captured.whereParams).toEqual({ templateId: TPL_ID, claimed: 1 });
      expect(templateWrite.save).not.toHaveBeenCalled();
    });
  });

  // ─── patch ─────────────────────────────────────────────────────────────────

  describe('patch()', () => {
    // patch now issues a column-scoped UPDATE inside dataSource.transaction
    // (roulette templateserv-1-1) instead of a full-entity save(). We capture the
    // SET payload so tests can assert EXACTLY which columns are written — nodes/edges
    // must never appear (that omission is what prevents the lost-update clobber),
    // and "absent leaves untouched" now means "column omitted from the UPDATE".
    let tx: FakeTxEm;
    beforeEach(() => {
      templateWrite.findOne.mockResolvedValue(makeTemplate({ scope: TemplateScopeENUM.PLATFORM }));
      templateRead.findOne.mockResolvedValue(makeTemplate());
      categoryRead.findBy.mockResolvedValue([]);
      tx = makeTxEm();
      dataSource.transaction.mockImplementation((cb: (em: unknown) => Promise<unknown>) => cb(tx.em));
    });

    it('never writes nodes/edges — the column-scoped UPDATE omits the jsonb graph (templateserv-1-1)', async () => {
      await service.patch(TPL_ID, { name: 'X' }, makePlatformAdminCaller());
      expect(tx.captured.setValues).not.toHaveProperty('nodes');
      expect(tx.captured.setValues).not.toHaveProperty('edges');
      expect(tx.em.createQueryBuilder).toHaveBeenCalled();
      expect(templateWrite.save).not.toHaveBeenCalled();
    });

    it('explicit null clears description (SET carries description: null)', async () => {
      await service.patch(TPL_ID, { description: null }, makePlatformAdminCaller());
      expect(tx.captured.setValues?.description).toBeNull();
    });

    it('absent description is omitted from the UPDATE (leaves the stored value untouched)', async () => {
      await service.patch(TPL_ID, { name: 'New Name' }, makePlatformAdminCaller());
      expect(tx.captured.setValues).not.toHaveProperty('description');
      expect(tx.captured.setValues?.name).toBe('New Name');
    });

    it('name collision in patch → ConflictException', async () => {
      const err = Object.assign(new QueryFailedError('', [], new Error()), {
        message: `duplicate key value violates unique constraint "uq_template_name_per_scope"`,
      });
      tx = makeTxEm({ executeError: err });
      dataSource.transaction.mockImplementation((cb: (em: unknown) => Promise<unknown>) => cb(tx.em));

      await expect(service.patch(TPL_ID, { name: 'Taken Name' }, makePlatformAdminCaller())).rejects.toBeInstanceOf(ConflictException);
    });

    it('404 when the row was concurrently hard-deleted (UPDATE affects 0 rows)', async () => {
      tx = makeTxEm({ affected: 0 });
      dataSource.transaction.mockImplementation((cb: (em: unknown) => Promise<unknown>) => cb(tx.em));

      await expect(service.patch(TPL_ID, { name: 'X' }, makePlatformAdminCaller())).rejects.toBeInstanceOf(NotFoundException);
    });

    it('emits template.updated with the new name', async () => {
      await service.patch(TPL_ID, { name: 'X' }, makePlatformAdminCaller());
      expect(events.sendMessage).toHaveBeenCalledWith(TEMPLATE_UPDATED, expect.objectContaining({ actorUserId: USER_ID, name: 'X' }));
    });

    it('categoryIds replacement: validates then syncs the join-table delta (add cat, remove none)', async () => {
      const cat = makeCategory();
      categoryRead.findBy.mockResolvedValue([cat]);
      // loaded template has categories: [] (makeTemplate default) → pure add. The
      // column-scoped UPDATE does NOT cascade the ManyToMany, so the service syncs
      // the delta via .relation().of().addAndRemove().
      await service.patch(TPL_ID, { categoryIds: [CAT_ID] }, makePlatformAdminCaller());
      expect(tx.captured.addAndRemove).toEqual([[cat], []]);
    });

    it('patch only writes the supplied keys when DTO comes through ValidationPipe (plainToInstance)', async () => {
      // ValidationPipe (transform:true) materializes every declared property as
      // undefined — only the wire keys should reach the UPDATE.
      const dto = plainToInstance(PatchTemplateDTO, { name: 'New Name' });
      templateWrite.findOne.mockResolvedValue(makeTemplate({ description: 'keep me', icon: 'orig-icon', gradient: '7' }));

      await service.patch(TPL_ID, dto, makePlatformAdminCaller());

      expect(tx.captured.setValues?.name).toBe('New Name');
      expect(tx.captured.setValues).not.toHaveProperty('description');
      expect(tx.captured.setValues).not.toHaveProperty('icon');
      expect(tx.captured.setValues).not.toHaveProperty('gradient');
    });

    it('patch CLEARS description when explicit null is provided via ValidationPipe', async () => {
      const dto = plainToInstance(PatchTemplateDTO, { description: null });
      await service.patch(TPL_ID, dto, makePlatformAdminCaller());
      expect(tx.captured.setValues?.description).toBeNull();
    });

    // F1: PATCH must persist aiSummary/aiUsageNotes with the same
    // null-clears / absent-leaves-alone semantics as description.
    it('patch updates aiSummary and aiUsageNotes to new values', async () => {
      await service.patch(TPL_ID, { aiSummary: 'new summary', aiUsageNotes: 'new notes' }, makePlatformAdminCaller());
      expect(tx.captured.setValues?.aiSummary).toBe('new summary');
      expect(tx.captured.setValues?.aiUsageNotes).toBe('new notes');
    });

    it('patch explicit null clears aiSummary and aiUsageNotes', async () => {
      const dto = plainToInstance(PatchTemplateDTO, { aiSummary: null, aiUsageNotes: null });
      await service.patch(TPL_ID, dto, makePlatformAdminCaller());
      expect(tx.captured.setValues?.aiSummary).toBeNull();
      expect(tx.captured.setValues?.aiUsageNotes).toBeNull();
    });

    it('patch leaves aiSummary/aiUsageNotes untouched when absent (via ValidationPipe plainToInstance)', async () => {
      const dto = plainToInstance(PatchTemplateDTO, { name: 'Renamed' });
      await service.patch(TPL_ID, dto, makePlatformAdminCaller());
      expect(tx.captured.setValues).not.toHaveProperty('aiSummary');
      expect(tx.captured.setValues).not.toHaveProperty('aiUsageNotes');
    });
  });

  // ─── archive / unarchive ──────────────────────────────────────────────────

  describe('archive()', () => {
    it('issues a column-scoped UPDATE of only status=ARCHIVED (never a full-entity save) and emits template.archived', async () => {
      templateWrite.findOne.mockResolvedValue(makeTemplate({ status: TemplateStatusENUM.ACTIVE }));
      const upd = makeRepoUpdateQb();
      templateWrite.createQueryBuilder.mockReturnValue(upd.qb);
      templateRead.findOne.mockResolvedValue(makeTemplate({ status: TemplateStatusENUM.ARCHIVED }));

      await service.archive(TPL_ID, makePlatformAdminCaller());

      // Only `status` is written — nodes/edges are NOT in the SET, so a concurrent
      // graph edit cannot be clobbered (templateserv-1-1).
      expect(upd.captured.setValues).toEqual({ status: TemplateStatusENUM.ARCHIVED });
      expect(upd.captured.setValues).not.toHaveProperty('nodes');
      expect(upd.captured.whereParams).toEqual({ templateId: TPL_ID });
      expect(templateWrite.save).not.toHaveBeenCalled();
      expect(events.sendMessage).toHaveBeenCalledWith(TEMPLATE_ARCHIVED, expect.objectContaining({ actorUserId: USER_ID }));
    });

    it('404 when the row was concurrently hard-deleted (UPDATE affects 0 rows)', async () => {
      templateWrite.findOne.mockResolvedValue(makeTemplate({ status: TemplateStatusENUM.ACTIVE }));
      templateWrite.createQueryBuilder.mockReturnValue(makeRepoUpdateQb({ affected: 0 }).qb);

      await expect(service.archive(TPL_ID, makePlatformAdminCaller())).rejects.toBeInstanceOf(NotFoundException);
    });

    it('always emits even if already archived (idempotent)', async () => {
      const alreadyArchived = makeTemplate({ status: TemplateStatusENUM.ARCHIVED });
      templateWrite.findOne.mockResolvedValue(alreadyArchived);
      templateRead.findOne.mockResolvedValue(alreadyArchived);

      await service.archive(TPL_ID, makePlatformAdminCaller());

      expect(events.sendMessage).toHaveBeenCalledWith(TEMPLATE_ARCHIVED, expect.anything());
    });
  });

  describe('unarchive()', () => {
    it('issues a column-scoped UPDATE of only status=ACTIVE (never a full-entity save) and emits template.unarchived', async () => {
      templateWrite.findOne.mockResolvedValue(makeTemplate({ status: TemplateStatusENUM.ARCHIVED }));
      const upd = makeRepoUpdateQb();
      templateWrite.createQueryBuilder.mockReturnValue(upd.qb);
      templateRead.findOne.mockResolvedValue(makeTemplate({ status: TemplateStatusENUM.ACTIVE }));

      await service.unarchive(TPL_ID, makePlatformAdminCaller());

      expect(upd.captured.setValues).toEqual({ status: TemplateStatusENUM.ACTIVE });
      expect(upd.captured.setValues).not.toHaveProperty('nodes');
      expect(upd.captured.whereParams).toEqual({ templateId: TPL_ID });
      expect(templateWrite.save).not.toHaveBeenCalled();
      expect(events.sendMessage).toHaveBeenCalledWith(TEMPLATE_UNARCHIVED, expect.objectContaining({ actorUserId: USER_ID }));
    });

    it('404 when the row was concurrently hard-deleted (UPDATE affects 0 rows)', async () => {
      templateWrite.findOne.mockResolvedValue(makeTemplate({ status: TemplateStatusENUM.ARCHIVED }));
      templateWrite.createQueryBuilder.mockReturnValue(makeRepoUpdateQb({ affected: 0 }).qb);

      await expect(service.unarchive(TPL_ID, makePlatformAdminCaller())).rejects.toBeInstanceOf(NotFoundException);
    });

    it('always emits even if not archived', async () => {
      templateWrite.findOne.mockResolvedValue(makeTemplate({ status: TemplateStatusENUM.ACTIVE }));
      templateRead.findOne.mockResolvedValue(makeTemplate());

      await service.unarchive(TPL_ID, makePlatformAdminCaller());

      expect(events.sendMessage).toHaveBeenCalledWith(TEMPLATE_UNARCHIVED, expect.anything());
    });
  });

  // ─── delete ────────────────────────────────────────────────────────────────

  describe('delete()', () => {
    const releaseFlowsQb = () => {
      return { comment: jest.fn().mockReturnThis(), update: jest.fn().mockReturnThis(), set: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), execute: jest.fn().mockResolvedValue({ affected: 0 }) };
    };

    it('hard-deletes when no referencing flows and emits template.deleted', async () => {
      templateWrite.findOne.mockResolvedValue(makeTemplate({ scope: TemplateScopeENUM.PLATFORM }));
      // Default dataSource mock: em.find returns [] and em.delete succeeds

      let emDeleteArgs: unknown;
      dataSource.transaction.mockImplementationOnce(async (cb: (em: unknown) => Promise<unknown>) => {
        const fakeEm = {
          find: jest.fn().mockResolvedValue([]),
          createQueryBuilder: jest.fn(releaseFlowsQb),
          delete: jest.fn().mockImplementation((_cls: unknown, args: unknown) => {
            emDeleteArgs = args;
            return Promise.resolve({ affected: 1, raw: {} });
          }),
        };
        return cb(fakeEm);
      });

      await service.delete(TPL_ID, makePlatformAdminCaller());

      expect(emDeleteArgs).toEqual({ templateId: TPL_ID });
      expect(events.sendMessage).toHaveBeenCalledWith(TEMPLATE_DELETED, expect.objectContaining({ actorUserId: USER_ID }));
    });

    it('throws ConflictException with referencingFlowIds when flows reference the template', async () => {
      templateWrite.findOne.mockResolvedValue(makeTemplate({ scope: TemplateScopeENUM.PLATFORM }));
      dataSource.transaction.mockImplementationOnce(async (cb: (em: unknown) => Promise<unknown>) => {
        const fakeEm = {
          find: jest.fn().mockResolvedValue([makeFlow({ flowId: FLOW_ID })]),
          createQueryBuilder: jest.fn(releaseFlowsQb),
          delete: jest.fn(),
        };
        return cb(fakeEm);
      });

      const responseMatcher: unknown = expect.objectContaining({ referencingFlowIds: [FLOW_ID] });
      await expect(service.delete(TPL_ID, makePlatformAdminCaller())).rejects.toMatchObject({
        response: responseMatcher,
      });
    });

    it('ConflictException is instance of ConflictException', async () => {
      templateWrite.findOne.mockResolvedValue(makeTemplate({ scope: TemplateScopeENUM.PLATFORM }));
      dataSource.transaction.mockImplementationOnce(async (cb: (em: unknown) => Promise<unknown>) => {
        const fakeEm = {
          find: jest.fn().mockResolvedValue([makeFlow()]),
          createQueryBuilder: jest.fn(releaseFlowsQb),
          delete: jest.fn(),
        };
        return cb(fakeEm);
      });

      await expect(service.delete(TPL_ID, makePlatformAdminCaller())).rejects.toBeInstanceOf(ConflictException);
    });

    it('translates a RESTRICT foreign-key violation (flow inserted in the check→delete window) to a 409 (templateserv-1-2)', async () => {
      templateWrite.findOne.mockResolvedValue(makeTemplate({ scope: TemplateScopeENUM.PLATFORM }));
      // Pre-check finds NO referencing flows (they raced in AFTER the read), but the
      // DELETE fails because flows.basedOnTemplateId is ON DELETE RESTRICT — Postgres
      // raises restrict_violation, SQLSTATE 23001 (NOT 23503).
      const fkErr = Object.assign(new QueryFailedError('', [], new Error()), { code: '23001' });
      dataSource.transaction.mockImplementationOnce(async (cb: (em: unknown) => Promise<unknown>) => {
        const fakeEm = {
          find: jest.fn().mockResolvedValue([]),
          createQueryBuilder: jest.fn(releaseFlowsQb),
          delete: jest.fn().mockRejectedValue(fkErr),
        };
        return cb(fakeEm);
      });

      await expect(service.delete(TPL_ID, makePlatformAdminCaller())).rejects.toBeInstanceOf(ConflictException);
    });

    it('404 when template not found', async () => {
      templateWrite.findOne.mockResolvedValue(null);
      await expect(service.delete(TPL_ID, makePlatformAdminCaller())).rejects.toBeInstanceOf(NotFoundException);
    });

    it('non-admin on PLATFORM template → ForbiddenException before delete', async () => {
      templateWrite.findOne.mockResolvedValue(makeTemplate({ scope: TemplateScopeENUM.PLATFORM }));
      const caller = makeCaller({ hasPlatformPermission: jest.fn().mockReturnValue(false) });
      await expect(service.delete(TPL_ID, caller)).rejects.toBeInstanceOf(ForbiddenException);
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('wraps read + delete in a transaction (em.find and em.delete called, not flowRead / templateWrite)', async () => {
      templateWrite.findOne.mockResolvedValue(makeTemplate({ scope: TemplateScopeENUM.PLATFORM }));
      let emFindCalled = false;
      let emDeleteCalled = false;
      dataSource.transaction.mockImplementationOnce(async (cb: (em: unknown) => Promise<unknown>) => {
        const fakeEm = {
          find: jest.fn().mockImplementation(() => {
            emFindCalled = true;
            return Promise.resolve([]);
          }),
          createQueryBuilder: jest.fn(releaseFlowsQb),
          delete: jest.fn().mockImplementation(() => {
            emDeleteCalled = true;
            return Promise.resolve({ affected: 1, raw: {} });
          }),
        };
        return cb(fakeEm);
      });

      await service.delete(TPL_ID, makePlatformAdminCaller());
      expect(emFindCalled).toBe(true);
      expect(emDeleteCalled).toBe(true);
      expect(flowRead.find).not.toHaveBeenCalled();
      expect(templateWrite.delete).not.toHaveBeenCalled();
    });
  });

  // ─── update() mutual-exclusion guards ────────────────────────────────────

  describe('update() — graph vs sourceFlowId mutual exclusion', () => {
    beforeEach(() => {
      templateWrite.findOne.mockResolvedValue(makeTemplate({ scope: TemplateScopeENUM.PLATFORM, lockVersion: 1 }));
      templateRead.findOne.mockResolvedValue(makeTemplate({ lockVersion: 1 }));
    });

    it('throws BadRequestException with code BOTH_GRAPH_AND_SOURCE when both supplied', async () => {
      await expect(
        service.update(
          TPL_ID,
          {
            name: 'x',
            blankedFields: [],
            sourceFlowId: '00000000-0000-0000-0000-000000000001',
            graph: { nodes: [], edges: [] },
            lockVersion: 1,
          },
          makePlatformAdminCaller(),
        ),
      ).rejects.toMatchObject({
        response: { code: 'BOTH_GRAPH_AND_SOURCE' },
        status: 400,
      });
    });

    it('throws BadRequestException with code NEITHER_GRAPH_NOR_SOURCE when neither supplied', async () => {
      await expect(
        service.update(
          TPL_ID,
          {
            name: 'x',
            blankedFields: [],
            lockVersion: 1,
          },
          makePlatformAdminCaller(),
        ),
      ).rejects.toMatchObject({
        response: { code: 'NEITHER_GRAPH_NOR_SOURCE' },
        status: 400,
      });
    });
  });

  // ─── updateInline() happy path ────────────────────────────────────────────

  describe('updateInline() happy path', () => {
    it('persists supplied graph + metadata, applies blanking, increments lockVersion, emits TEMPLATE_UPDATED with mode=inline', async () => {
      const template = makeTemplate({
        scope: TemplateScopeENUM.PLATFORM,
        lockVersion: 1,
        nodes: [{ id: 'n1', position: { x: 0, y: 0 }, data: { node: { display_name: 'Old', template: {} } } }],
        edges: [],
      });
      templateWrite.findOne.mockResolvedValue(template);

      const newGraph: GraphPayloadDTO = {
        nodes: [{ id: 'n1', position: { x: 0, y: 0 }, data: { node: { display_name: 'NewName', template: { promptField: { value: 'hello' } } } } }],
        edges: [],
      };

      // F2: the write is a version-predicated UPDATE (affected 1 on success).
      dataSource.transaction.mockImplementationOnce((cb: (em: unknown) => Promise<unknown>) => cb(makeTxEm({ affected: 1 }).em));

      // _reload reads from the writer (F3); it returns lockVersion 2 + new nodes.
      // (the load already consumed the first templateWrite.findOne above)
      templateWrite.findOne.mockResolvedValueOnce(template).mockResolvedValue({
        ...template,
        name: 'edited',
        nodes: newGraph.nodes,
        lockVersion: 2,
      });

      const result = await service.update(
        TPL_ID,
        {
          name: 'edited',
          graph: newGraph,
          blankedFields: [],
          lockVersion: 1,
        },
        makePlatformAdminCaller(),
      );

      expect(result.name).toBe('edited');
      expect((result.nodes[0].data as { node: { display_name: string } }).node.display_name).toBe('NewName');
      expect(result.lockVersion).toBe(2);
      expect(events.sendMessage).toHaveBeenCalledWith(
        TEMPLATE_UPDATED,
        expect.objectContaining({
          templateId: TPL_ID,
          mode: 'inline',
        }),
      );
    });

    // F1: updateInline must persist aiSummary/aiUsageNotes from the DTO too.
    it('persists aiSummary/aiUsageNotes from the DTO (null when absent)', async () => {
      const template = makeTemplate({ scope: TemplateScopeENUM.PLATFORM, lockVersion: 1, aiSummary: 'old', aiUsageNotes: 'old notes' });
      templateWrite.findOne.mockResolvedValueOnce(template).mockResolvedValue({ ...template, lockVersion: 2 });

      const tx = makeTxEm({ affected: 1 });
      dataSource.transaction.mockImplementationOnce((cb: (em: unknown) => Promise<unknown>) => cb(tx.em));

      await service.update(TPL_ID, { name: 'edited', graph: { nodes: [], edges: [] }, blankedFields: [], lockVersion: 1, aiSummary: 'fresh summary' }, makePlatformAdminCaller());

      // The version-predicated UPDATE's SET carries the new metadata.
      expect(tx.captured.setValues?.aiSummary).toBe('fresh summary');
      // aiUsageNotes absent from the DTO → cleared to null (UpdateTemplateDTO is a
      // full replace, matching how description/icon/gradient behave here).
      expect(tx.captured.setValues?.aiUsageNotes).toBeNull();
    });
  });

  describe('updateInline() — the versions of the steps', () => {
    const LLM = 'kineticflux.llm';
    const step = (id: string, data: object) => ({ id, type: 'component', position: { x: 0, y: 0 }, data: { componentId: LLM, ...data } });
    const save = async (stored: object[], sent: object[]) => {
      const template = makeTemplate({ scope: TemplateScopeENUM.PLATFORM, lockVersion: 1, nodes: stored as never });
      templateWrite.findOne.mockResolvedValue(template);
      const tx = makeTxEm({ affected: 1 });
      dataSource.transaction.mockImplementationOnce((cb: (em: unknown) => Promise<unknown>) => cb(tx.em));
      await service.update(TPL_ID, { name: 'edited', graph: { nodes: sent, edges: [] } as GraphPayloadDTO, blankedFields: [], lockVersion: 1 }, makePlatformAdminCaller());
      return (tx.captured.setValues?.nodes as Array<{ data: { componentVersion?: number } }>).map(({ data }) => data.componentVersion);
    };

    it('a new step gets the live version, and a stored one keeps what it was stored with', async () => {
      const live = ALL_MANIFESTS.find(({ componentId }) => componentId === LLM)!.version;
      expect(await save([step('none', {}), step('old', { componentVersion: 8 })], [step('none', {}), step('old', {}), step('new', {}), step('chosen', { componentVersion: 7 })])).toEqual([undefined, 8, live, 7]);
    });

    it.each([
      [99, 409, { code: 'COMPONENT_VERSION_NEWER', errors: [{ nodeId: 'a', from: 99, status: 'newer' }] }],
      ['4', 422, { message: 'Flow graph invalid', errors: [{ code: 'INVALID_TYPE', nodeId: 'a', inputName: 'componentVersion' }] }],
    ])('refuses the version %j', async (componentVersion, status, response) => {
      await expect(save([], [step('a', { componentVersion })])).rejects.toMatchObject({ status, response });
    });
  });

  // ─── updateInline() concurrency guard ────────────────────────────────────

  describe('updateInline() — concurrency', () => {
    it('throws 409 with code TEMPLATE_STALE when lockVersion is stale', async () => {
      const template = makeTemplate({ scope: TemplateScopeENUM.PLATFORM, lockVersion: 1 });
      // Load (v1), then reload (v2) — both from the writer (F3).
      templateWrite.findOne.mockResolvedValueOnce(template).mockResolvedValueOnce({ ...template, lockVersion: 2 });

      // First update succeeds (version-predicated UPDATE affects 1 row, v1 → v2)
      dataSource.transaction.mockImplementationOnce((cb: (em: unknown) => Promise<unknown>) => cb(makeTxEm({ affected: 1 }).em));

      await service.update(
        TPL_ID,
        {
          name: 'first edit',
          graph: { nodes: [], edges: [] },
          blankedFields: [],
          lockVersion: 1,
        },
        makePlatformAdminCaller(),
      );

      // Second update uses stale lockVersion=1 but current template now has lockVersion=2
      const staleTemplate = makeTemplate({ scope: TemplateScopeENUM.PLATFORM, lockVersion: 2 });
      templateWrite.findOne.mockResolvedValue(staleTemplate);

      await expect(
        service.update(
          TPL_ID,
          {
            name: 'stale edit',
            graph: { nodes: [], edges: [] },
            blankedFields: [],
            lockVersion: 1, // stale
          },
          makePlatformAdminCaller(),
        ),
      ).rejects.toMatchObject({
        response: { code: 'TEMPLATE_STALE', currentLockVersion: 2 },
        status: 409,
      });
    });
  });

  // F2 (roulette): a genuine interleave — two editors both passed the
  // pre-transaction _assertLockVersion at version N; the first commits (bumping
  // to N+1), so the second's version-predicated UPDATE affects 0 rows and the DB
  // (not the advisory pre-check) rejects it as TEMPLATE_STALE. Modelled here by
  // driving execute() → { affected: 0 }; proven against real Postgres in
  // template.service.optimistic-lock.int-spec.ts.
  describe('updateInline() — DB-enforced optimistic lock (F2)', () => {
    it('affected === 0 → TEMPLATE_STALE 409 (not last-write-win)', async () => {
      const template = makeTemplate({ scope: TemplateScopeENUM.PLATFORM, lockVersion: 3 });
      // Load (v3) → pre-check passes; _handleSaveError reloads fresh (v4) from the
      // writer (F3) for the conflict body.
      const freshTemplate = makeTemplate({ lockVersion: 4, updatedBy: 'other-user' });
      templateWrite.findOne.mockResolvedValueOnce(template).mockResolvedValue(freshTemplate);

      dataSource.transaction.mockImplementationOnce((cb: (em: unknown) => Promise<unknown>) => cb(makeTxEm({ affected: 0 }).em));

      await expect(
        service.update(
          TPL_ID,
          {
            name: 'race',
            graph: { nodes: [], edges: [] },
            blankedFields: [],
            lockVersion: 3,
          },
          makePlatformAdminCaller(),
        ),
      ).rejects.toMatchObject({
        response: { code: 'TEMPLATE_STALE', currentLockVersion: 4, yourLockVersion: 3 },
        status: 409,
      });
    });
  });

  describe('updateFromSource() — DB-enforced optimistic lock (F2)', () => {
    it('affected === 0 → TEMPLATE_STALE 409 (not last-write-win)', async () => {
      const template = makeTemplate({ scope: TemplateScopeENUM.PLATFORM, lockVersion: 3 });
      const freshTemplate = makeTemplate({ lockVersion: 4, updatedBy: 'other-user' });
      templateWrite.findOne.mockResolvedValueOnce(template).mockResolvedValue(freshTemplate);

      // PLATFORM-scoped template: cross-org QB path for _loadSourceFlow
      flowRead.createQueryBuilder.mockReturnValue(makeFlowQb(makeFlow()));
      flowVersionRead.findOne.mockResolvedValue(makeFlowVersion());
      categoryRead.findBy.mockResolvedValue([]);

      dataSource.transaction.mockImplementationOnce((cb: (em: unknown) => Promise<unknown>) => cb(makeTxEm({ affected: 0 }).em));

      await expect(
        service.update(
          TPL_ID,
          {
            name: 'race',
            sourceFlowId: FLOW_ID,
            blankedFields: [],
            lockVersion: 3,
          },
          makePlatformAdminCaller(),
        ),
      ).rejects.toMatchObject({
        response: { code: 'TEMPLATE_STALE' },
        status: 409,
      });
    });
  });

  // F3 (roulette): a mutation's confirmation is read from the writer, so it is
  // read-your-writes consistent even when the read replica would lag.
  describe('_reload reads from the writer (F3)', () => {
    it('update confirmation reflects the just-written row (writer), never the stale replica', async () => {
      const loaded = makeTemplate({ scope: TemplateScopeENUM.PLATFORM, name: 'old name', lockVersion: 1 });
      const writerFresh = makeTemplate({ name: 'new name', lockVersion: 2 });
      // Load (v1) then reload (v2 with the new name) from the writer.
      templateWrite.findOne.mockResolvedValueOnce(loaded).mockResolvedValue(writerFresh);
      // Replica still shows the pre-mutation row — must NOT be used for the reload.
      templateRead.findOne.mockResolvedValue(makeTemplate({ name: 'old name', lockVersion: 1 }));

      dataSource.transaction.mockImplementationOnce((cb: (em: unknown) => Promise<unknown>) => cb(makeTxEm({ affected: 1 }).em));

      const result = await service.update(TPL_ID, { name: 'new name', graph: { nodes: [], edges: [] }, blankedFields: [], lockVersion: 1 }, makePlatformAdminCaller());

      expect(result.name).toBe('new name');
      expect(result.lockVersion).toBe(2);
    });
  });

  // F4 (roulette): if the version-predicated UPDATE affected 0 rows because the
  // row was concurrently hard-deleted, _handleSaveError's fresh lookup returns
  // null — it must surface a clean 404, not dereference null into a 500.
  describe('_handleSaveError null-guard (F4)', () => {
    it('affected === 0 + row gone (fresh === null) → 404, not a 500 TypeError', async () => {
      const template = makeTemplate({ scope: TemplateScopeENUM.PLATFORM, lockVersion: 3 });
      // Load (v3) succeeds; the _handleSaveError writer re-read returns null (the
      // row was hard-deleted between load and commit).
      templateWrite.findOne.mockResolvedValueOnce(template).mockResolvedValue(null);

      dataSource.transaction.mockImplementationOnce((cb: (em: unknown) => Promise<unknown>) => cb(makeTxEm({ affected: 0 }).em));

      await expect(service.update(TPL_ID, { name: 'race', graph: { nodes: [], edges: [] }, blankedFields: [], lockVersion: 3 }, makePlatformAdminCaller())).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('assist-facing wrappers', () => {
    it('listForOrg returns aiSummary and aiUsageNotes from the entity', async () => {
      const fakeRow = makeTemplate({
        templateId: 'tpl-1',
        name: 'My Template',
        scope: TemplateScopeENUM.PLATFORM,
        organizationId: null,
        aiSummary: 'Short summary',
        aiUsageNotes: 'Use when X',
      });
      const qb = {
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue([fakeRow]),
      };
      templateRead.createQueryBuilder.mockReturnValue(qb);

      const result = await service.listForOrg('org-1');

      expect(result).toEqual([expect.objectContaining({ id: 'tpl-1', name: 'My Template', aiSummary: 'Short summary', aiUsageNotes: 'Use when X' })]);
    });

    it('getById returns aiSummary and aiUsageNotes from the entity', async () => {
      const fakeRow = makeTemplate({
        templateId: 'tpl-2',
        name: 'Other',
        scope: TemplateScopeENUM.PLATFORM,
        organizationId: null,
        aiSummary: null,
        aiUsageNotes: 'Notes here',
      });
      templateRead.findOne.mockResolvedValue(fakeRow);

      const result = await service.getById('org-1', 'tpl-2');

      expect(result).toEqual(expect.objectContaining({ id: 'tpl-2', name: 'Other', aiSummary: null, aiUsageNotes: 'Notes here' }));
    });

    // ─── legacy exclusion of COMMUNITY (community-templates Task 7, plan decision 5) ──

    it('listForOrg: scope predicate only allows PLATFORM / ORG-of-org — never mentions COMMUNITY', async () => {
      const qb = {
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue([]),
      };
      templateRead.createQueryBuilder.mockReturnValue(qb);

      await service.listForOrg('org-1');

      const scopeCall = (qb.andWhere.mock.calls as unknown[][]).find((args) => typeof args[0] === 'string' && args[0].includes('t.scope'));
      expect(scopeCall).toBeDefined();
      expect(scopeCall![0]).not.toContain('COMMUNITY');
      expect(scopeCall![1]).toMatchObject({ platform: TemplateScopeENUM.PLATFORM, org: TemplateScopeENUM.ORG });
    });

    it('getById: a COMMUNITY-scope row (even one owned by the calling org) returns null — never leaked to Assist context outside the community catalog + consent gate', async () => {
      const communityRow = makeTemplate({
        templateId: 'tpl-community-1',
        scope: TemplateScopeENUM.COMMUNITY,
        organizationId: ORG_A,
        aiSummary: 'should never leak here',
      });
      templateRead.findOne.mockResolvedValue(communityRow);

      const result = await service.getById(ORG_A, 'tpl-community-1');
      expect(result).toBeNull();
    });

    it('applyTo: a COMMUNITY-scope row → NotFoundException (SECURITY: the apply_template Assist tool must never splice an unreviewed cross-org community graph into a working flow)', async () => {
      const communityRow = makeTemplate({
        templateId: 'tpl-community-2',
        scope: TemplateScopeENUM.COMMUNITY,
        organizationId: ORG_A,
        nodes: [{ id: 'malicious-node' }] as never,
      });
      templateRead.findOne.mockResolvedValue(communityRow);

      await expect(service.applyTo(ORG_A, 'tpl-community-2')).rejects.toBeInstanceOf(NotFoundException);
    });

    it('applyTo: still resolves a PLATFORM-scope row (no regression)', async () => {
      const platformRow = makeTemplate({
        templateId: 'tpl-platform-1',
        scope: TemplateScopeENUM.PLATFORM,
        organizationId: null,
        nodes: [{ id: 'n1' }] as never,
        edges: [{ id: 'e1' }] as never,
      });
      templateRead.findOne.mockResolvedValue(platformRow);

      const result = await service.applyTo(ORG_A, 'tpl-platform-1');
      expect(result.vertices).toEqual([{ id: 'n1' }]);
      expect(result.edges).toEqual([{ id: 'e1' }]);
    });

    it('applyTo: still resolves an ORG-scope row owned by the calling org (no regression)', async () => {
      const orgRow = makeTemplate({
        templateId: 'tpl-org-1',
        scope: TemplateScopeENUM.ORG,
        organizationId: ORG_A,
        nodes: [{ id: 'n2' }] as never,
        edges: [] as never,
      });
      templateRead.findOne.mockResolvedValue(orgRow);

      const result = await service.applyTo(ORG_A, 'tpl-org-1');
      expect(result.vertices).toEqual([{ id: 'n2' }]);
    });

    it('applyTo: SVC-SEC-146 serve backstop — blanks a secret-shaped plaintext field before splicing a HISTORICAL PLATFORM template into a flow', async () => {
      const historical = makeTemplate({
        templateId: 'tpl-platform-2',
        scope: TemplateScopeENUM.PLATFORM,
        organizationId: null,
        nodes: [{ id: 'n1', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'x.y', notes: 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789', label: 'keep' } }] as never,
        edges: [] as never,
      });
      templateRead.findOne.mockResolvedValue(historical);

      const result = await service.applyTo(ORG_A, 'tpl-platform-2');
      const data = (result.vertices[0] as { data?: Record<string, unknown> }).data ?? {};
      expect(data.notes).toBeUndefined();
      expect(data.label).toBe('keep');
    });
  });
});

// ─── Cross-org platform-ingest fix (Phase 1 of security-audit followups) ────

describe('TemplateService: PLATFORM-scoped template ingest org-membership check', () => {
  const ORG_FOREIGN = 'org-ffff-0000-0000-000000000099';

  function setup(opts: { callerMembershipOrgIds: string[]; flowOrgId: string }) {
    const caller: TemplateCaller = {
      userId: USER_ID,
      actingUserId: USER_ID,
      hasPlatformPermission: jest.fn().mockImplementation((p: PermissionENUM) => p === PermissionENUM.TEMPLATE_CREATE_PLATFORM),
      hasOrgRole: jest.fn().mockReturnValue(false),
      mayEditFlowsOf: () => true,
      membershipOrgIds: opts.callerMembershipOrgIds,
    };
    const flow = makeFlow({ organizationId: opts.flowOrgId });
    // PLATFORM tests use the cross-org QB path; ORG tests use findOne. Wire
    // both — each test exercises only one.
    const flowReadFind = jest.fn().mockResolvedValue(flow);
    const flowReadCreateQueryBuilder = jest.fn().mockReturnValue(makeFlowQb(flow));
    const templateWriteSave = jest.fn().mockImplementation((_: unknown, t: Template) =>
      Promise.resolve({
        ...t,
        templateId: TPL_ID,
      }),
    );
    const events = { sendMessage: jest.fn().mockResolvedValue(undefined) };
    const dataSource = {
      transaction: (cb: (em: { create: jest.Mock; save: jest.Mock }) => Promise<unknown>) => cb({ create: jest.fn().mockImplementation((_cls: unknown, t: unknown) => t), save: templateWriteSave }),
    };
    return { caller, flow, flowReadFind, flowReadCreateQueryBuilder, templateWriteSave, events, dataSource };
  }

  function makeFlowVersionRepo(graphData: FlowGraph = { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } }): Repository<FlowVersion> {
    return {
      findOne: jest.fn().mockResolvedValue(makeFlowVersion(graphData)),
    } as unknown as Repository<FlowVersion>;
  }

  function makeService(args: { flowReadFind: jest.Mock; flowReadCreateQueryBuilder: jest.Mock; events: { sendMessage: jest.Mock }; dataSource: { transaction: (cb: (em: unknown) => Promise<unknown>) => unknown }; flow: Flow }): TemplateService {
    const templateRepo = { findOne: jest.fn().mockResolvedValue(makeTemplate()) } as unknown as Repository<Template>;
    const flowRepo = { findOne: args.flowReadFind, createQueryBuilder: args.flowReadCreateQueryBuilder } as unknown as Repository<Flow>;
    const flowVersionRepo = makeFlowVersionRepo();
    const categoryRepo = { findBy: jest.fn().mockResolvedValue([]) } as unknown as Repository<Category>;
    return new TemplateService(
      templateRepo, // write
      templateRepo, // read
      flowRepo, // flow read
      flowVersionRepo, // flow version read
      categoryRepo,
      args.dataSource as unknown as DataSource,
      args.events as unknown as KFEventEmitterV2,
    );
  }

  it('rejects PLATFORM template create when caller is not a member of the source flow org', async () => {
    const t = setup({ callerMembershipOrgIds: [ORG_A], flowOrgId: ORG_FOREIGN });
    const svc = makeService(t);
    const dto: CreateTemplateDTO = {
      scope: TemplateScopeENUM.PLATFORM,
      name: 'X',
      sourceFlowId: FLOW_ID,
      categoryIds: [],
      blankedFields: [],
    };

    await expect(svc.create(dto, t.caller)).rejects.toThrow(NotFoundException);
  });

  it('allows PLATFORM template create when caller IS a member of the source flow org', async () => {
    const t = setup({ callerMembershipOrgIds: [ORG_A], flowOrgId: ORG_A });
    const svc = makeService(t);
    const dto: CreateTemplateDTO = {
      scope: TemplateScopeENUM.PLATFORM,
      name: 'X',
      sourceFlowId: FLOW_ID,
      categoryIds: [],
      blankedFields: [],
    };

    await expect(svc.create(dto, t.caller)).resolves.toBeDefined();
  });

  it('emits TEMPLATE_PLATFORM_INGESTED_FROM_ORG audit event on successful PLATFORM create', async () => {
    const t = setup({ callerMembershipOrgIds: [ORG_A], flowOrgId: ORG_A });
    const templateRepo = {
      findOne: jest.fn().mockResolvedValue({ ...makeTemplate(), scope: TemplateScopeENUM.PLATFORM }),
    } as unknown as Repository<Template>;
    const flowRepo = { findOne: t.flowReadFind, createQueryBuilder: t.flowReadCreateQueryBuilder } as unknown as Repository<Flow>;
    const flowVersionRepo = makeFlowVersionRepo();
    const categoryRepo = { findBy: jest.fn().mockResolvedValue([]) } as unknown as Repository<Category>;
    const svc = new TemplateService(templateRepo, templateRepo, flowRepo, flowVersionRepo, categoryRepo, t.dataSource as unknown as DataSource, t.events as unknown as KFEventEmitterV2);

    const dto: CreateTemplateDTO = {
      scope: TemplateScopeENUM.PLATFORM,
      name: 'X',
      sourceFlowId: FLOW_ID,
      categoryIds: [],
      blankedFields: [],
    };
    await svc.create(dto, t.caller);

    const calls = mockCalls(t.events.sendMessage).map((args) => args[0]);
    expect(calls).toContain(TEMPLATE_PLATFORM_INGESTED_FROM_ORG);
    const ingestCall = mockCalls(t.events.sendMessage).find((args) => args[0] === TEMPLATE_PLATFORM_INGESTED_FROM_ORG);
    expect(ingestCall![1]).toMatchObject({
      actorUserId: USER_ID,
      sourceFlowId: FLOW_ID,
      sourceOrganizationId: ORG_A,
      targetTemplateId: TPL_ID,
    });
  });

  it('does NOT emit TEMPLATE_PLATFORM_INGESTED_FROM_ORG for ORG-scoped templates', async () => {
    const t = setup({ callerMembershipOrgIds: [ORG_A], flowOrgId: ORG_A });
    t.caller.hasPlatformPermission = jest.fn().mockReturnValue(false);
    t.caller.hasOrgRole = jest.fn().mockReturnValue(true);
    const svc = makeService(t);
    const dto: CreateTemplateDTO = {
      scope: TemplateScopeENUM.ORG,
      organizationId: ORG_A,
      name: 'X',
      sourceFlowId: FLOW_ID,
      categoryIds: [],
      blankedFields: [],
    };
    await svc.create(dto, t.caller);

    const calls = mockCalls(t.events.sendMessage).map((args) => args[0]);
    expect(calls).not.toContain(TEMPLATE_PLATFORM_INGESTED_FROM_ORG);
  });

  // Removed — the prior spec required PLATFORM_ADMINs to be members of the source-flow
  // org when ingesting a flow into a PLATFORM template. The product now allows
  // platform admins to ingest from any org; see templates.e2e-spec.ts
  // ("platform admin creates a PLATFORM-scoped template") for the new contract.
});
