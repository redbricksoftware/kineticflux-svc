import { jest as jestEsm } from '@jest/globals';
import { ConflictException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { CreateFlowDTO, Flow, FlowIoTypeENUM, FlowSecretBinding, FlowVersion, type FlowGraph, SecretRef, Template, RoleMembership } from '@kineticflux/shared-dto';
import { DataSource, EntityManager, In, type Repository } from 'typeorm';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { TriggerSyncService } from '../../triggers/services/triggerSync.service.js';
import type { FlowGraphValidator } from './flowGraph.validator.js';
import type { FlowVersionService } from './flowVersion.service.js';
import type { ArtifactValidationService } from '../../artifacts/services/artifact-validation.service.js';
import { fakeTransactionWithNewSecrets } from '../../../test/helpers/newSecrets.js';
import type { SecretRefService } from '../../secretRefs/services/secretRef.service.js';

// Inject a fake manifest with a SECRET input so the unit test can exercise the
// rebuildBindings event-emission path without depending on runner's real manifests.
// Under ESM, jest.unstable_mockModule must precede the dynamic import of the SUT.
jestEsm.unstable_mockModule('../../catalog/catalog.js', () => ({
  ALL_MANIFESTS: [
    {
      componentId: 'test-component.with-secret',
      inputs: [{ name: 'apiKey', type: 'SECRET' }],
    },
  ],
  CATALOG_MANIFESTS: [
    {
      componentId: 'test-component.with-secret',
      inputs: [{ name: 'apiKey', type: 'SECRET' }],
    },
  ],
  CATALOG_CREDENTIAL_SCHEMAS: new Map(),
  CATALOG_LOAD_OPTIONS_BY_COMPONENT_ID: new Map(),
}));

/** Its transactions are those of `dataSource`; triggers, and so their secrets, are mocked. */
const secretRefsWith = (dataSource: Pick<DataSource, 'transaction'>): SecretRefService =>
  ({
    transactionWithNewSecrets: fakeTransactionWithNewSecrets(
      (work) => dataSource.transaction(work),
      () => Promise.reject(new Error('no secrets here')),
    ),
  }) as unknown as SecretRefService;

const { FlowService } = await import('./flow.service.js');

const FAKE_COMPONENT_ID = 'test-component.with-secret';
const FAKE_SECRET_INPUT_NAME = 'apiKey';

const mockArtifactValidation = {
  validateForSave: jest.fn().mockResolvedValue({ errors: [], warnings: [] }),
  validateForEnqueue: jest.fn().mockResolvedValue({ errors: [] }),
} as unknown as ArtifactValidationService;

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const ACTOR = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const FLOW_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const TEMPLATE_ID = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
const DRAFT_VERSION_ID = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
const PUB_VERSION_ID = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
const OTHER_USER = '99999999-9999-9999-9999-999999999999';

const EMPTY_GRAPH = { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };

function buildFlow(overrides: Partial<Flow> = {}): Flow {
  return {
    flowId: FLOW_ID,
    organizationId: ORG,
    name: 'Test Flow',
    description: null,
    icon: null,
    gradient: null,
    isActive: true,
    isLocked: false,
    lockedByUserId: null,
    lockedAt: null,
    basedOnTemplateId: null,
    publishedVersionId: PUB_VERSION_ID,
    draftVersionId: DRAFT_VERSION_ID,
    standardFields: { createdDate: new Date('2024-01-01'), updatedDate: new Date('2024-01-02') },
    ...overrides,
  } as unknown as Flow;
}

function buildVersion(overrides: Partial<FlowVersion> = {}): FlowVersion {
  return {
    flowVersionId: DRAFT_VERSION_ID,
    organizationId: ORG,
    flowId: FLOW_ID,
    versionNumber: 1,
    data: EMPTY_GRAPH,
    publishedAt: null,
    createdByUserId: ACTOR,
    standardFields: {},
    ...overrides,
  } as FlowVersion;
}

/**
 * EntityManager mock — methods exposed as jest.Mock so assertions don't trip
 * unbound-method. Methods carry `unknown[]` (or a typed tuple for findOne) arg
 * shapes so `mock.calls[i][j]` reads as `unknown`/narrowable rather than `any`.
 */
/** TypeORM-style options object the SUT passes to em.findOne (subset we assert). */
type FindOneArg = { where?: Record<string, unknown>; relations?: Record<string, unknown> } | undefined;
type MockEntityManager = EntityManager & {
  save: jest.Mock<Promise<unknown>, unknown[]>;
  findOne: jest.Mock<Promise<unknown>, [unknown, FindOneArg]>;
  find: jest.Mock<Promise<unknown>, unknown[]>;
  delete: jest.Mock<Promise<unknown>, unknown[]>;
  insert: jest.Mock<Promise<unknown>, unknown[]>;
  update: jest.Mock<Promise<unknown>, unknown[]>;
  query: jest.Mock;
  create: jest.Mock;
};

/**
 * Chainable mock for the EntityManager QueryBuilder the FlowService
 * community-install-counter path (`recordCommunityInstall`) runs inside its
 * transaction. It backs BOTH chains the SUT calls on `em.createQueryBuilder()`:
 * the per-org claim `.insert().into().values().orIgnore().execute()` and the
 * counter `.comment().update().set().where().execute()`. `execute()` defaults
 * to `{ identifiers: [], affected: 0 }` — i.e. a conflicting/empty claim — so a
 * test that doesn't opt in never counts an install. The LIVE-community gate is
 * a SEPARATE `em.getRepository(Template).findOne` (see `templateRepo`), which
 * defaults to `null`, so every pre-existing `create()` test passing a
 * placeholder `basedOnTemplateId` no-ops cleanly (no claim, no event, no throw).
 */
function makeInstallCounterQb() {
  const qb: Record<string, jest.Mock> = {
    comment: jest.fn(),
    insert: jest.fn(),
    into: jest.fn(),
    values: jest.fn(),
    orIgnore: jest.fn(),
    update: jest.fn(),
    set: jest.fn(),
    where: jest.fn(),
    execute: jest.fn().mockResolvedValue({ identifiers: [], affected: 0 }),
  };
  for (const key of Object.keys(qb)) {
    if (key !== 'execute') qb[key].mockReturnValue(qb);
  }
  return qb;
}

function makeDataSource(savedEntity: Flow): {
  dataSource: DataSource;
  em: MockEntityManager;
  /**
   * The default (no override) `dataSource.createQueryBuilder()` return value —
   * exposed so tests can assert against its methods (`installQb.execute`, etc.)
   * instead of the bare `dataSource.createQueryBuilder` reference, which trips
   * `@typescript-eslint/unbound-method` when passed to `expect()` (see the
   * "Collaborator mocks" note on the `build()` helper below).
   */
  installQb: Record<string, jest.Mock>;
  /** The `em.getRepository(Template)` stub — its `findOne` gates the LIVE-community check. */
  templateRepo: { findOne: jest.Mock; /** Can the organization see the template? */ visible: jest.Mock };
} {
  const em = {
    save: jest.fn().mockResolvedValue(savedEntity),
    findOne: jest.fn().mockResolvedValue(savedEntity),
    find: jest.fn().mockResolvedValue([]),
    delete: jest.fn().mockResolvedValue(undefined),
    insert: jest.fn().mockResolvedValue(undefined),
    update: jest.fn().mockResolvedValue(undefined),
    query: jest.fn().mockResolvedValue([{ next: 2 }]),
    create: jest.fn().mockImplementation((_cls: unknown, data: unknown) => data),
  } as unknown as MockEntityManager;

  const installQb = makeInstallCounterQb();
  // The LIVE-community gate: recordCommunityInstall does em.getRepository(Template)
  // .findOne(...). Default null = "not a LIVE community template" → no-op.
  // Before that, create() asks whether the organization can see the template at all: with a list of alternatives.
  const liveCommunity = jest.fn().mockResolvedValue(null);
  const visible = jest.fn().mockResolvedValue({ templateId: TEMPLATE_ID });
  const templateRepo = { findOne: liveCommunity, visible };
  (em as unknown as { getRepository: jest.Mock }).getRepository = jest.fn().mockReturnValue({
    findOne: (options: { where: unknown }): unknown => (Array.isArray(options.where) ? visible(options) : liveCommunity(options)) as unknown,
  });
  (em as unknown as { createQueryBuilder: jest.Mock }).createQueryBuilder = jest.fn().mockReturnValue(installQb);

  const dataSource = {
    transaction: jest.fn().mockImplementation((fn: (em: EntityManager) => Promise<unknown>) => fn(em)),
    getRepository: jest.fn(),
    createQueryBuilder: jest.fn().mockReturnValue(installQb),
  } as unknown as DataSource;

  return { dataSource, em, installQb, templateRepo };
}

/**
 * Builds a DataSource mock whose getRepository(Flow).createQueryBuilder() chain
 * can be configured with a pre-set `affected` count for deleteFlow tests.
 */
const CANCELLED_RUNS = [{ flowRunId: 'run-1', organizationId: 'org', flowId: 'flow', flowName: 'Gone' }];

function makeDeleteDataSource(affected: number): { dataSource: DataSource; em: MockEntityManager } {
  const { dataSource, em } = makeDataSource(buildFlow());

  const qb = {
    update: jest.fn().mockReturnThis(),
    set: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    execute: jest.fn().mockResolvedValue({ affected }),
  };
  (em as unknown as { createQueryBuilder: jest.Mock }).createQueryBuilder.mockReturnValue(qb);
  (em.query as jest.Mock).mockResolvedValue(CANCELLED_RUNS);

  return { dataSource, em };
}

function build(savedEntity: Flow, draftVersion?: FlowVersion) {
  const { dataSource, em, installQb, templateRepo } = makeDataSource(savedEntity);
  // flowReadRepo.createQueryBuilder('f') backs TWO callers, both keyed on alias
  // 'f' so a single chainable QB serves both:
  //  - getOwningOrgId(): `.comment().select().where().getRawOne()` (the org read
  //    carrying the `@cross-org:` comment that opts out of the MissingOrgFilter guard).
  //  - listForOrg() (roulette-F4 keyset): `.select().where().orderBy().addOrderBy()
  //    .andWhere().take().getMany()`.
  // getRawOne resolves the saved flow's org by default; getMany resolves the
  // saved flow row (list tests override it via owningOrgQb.getMany.mockResolvedValue).
  const owningOrgQb: Record<'comment' | 'select' | 'addSelect' | 'where' | 'orderBy' | 'addOrderBy' | 'andWhere' | 'take' | 'getRawOne' | 'getMany' | 'getRawAndEntities', jest.Mock> = {
    comment: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    addSelect: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    addOrderBy: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    take: jest.fn().mockReturnThis(),
    getRawOne: jest.fn().mockResolvedValue(savedEntity ? { organizationId: savedEntity.organizationId } : undefined),
    getMany: jest.fn().mockResolvedValue(savedEntity ? [savedEntity] : []),
    getRawAndEntities: jest.fn(async () => {
      const entities = (await owningOrgQb.getMany()) as Flow[];
      return { entities, raw: entities.map((f) => ({ updatedText: f.standardFields?.updatedDate?.toISOString(), componentIds: null })) };
    }),
  };
  const flowReadRepo = {
    findOne: jest.fn().mockResolvedValue(savedEntity),
    find: jest.fn().mockResolvedValue([savedEntity]),
    findBy: jest.fn().mockResolvedValue(draftVersion ? [draftVersion] : []),
    createQueryBuilder: jest.fn().mockReturnValue(owningOrgQb),
  };
  const versionRead = {
    findOne: jest.fn().mockResolvedValue(draftVersion ?? buildVersion()),
    findBy: jest.fn().mockResolvedValue(draftVersion ? [draftVersion] : []),
    find: jest.fn().mockResolvedValue(draftVersion ? [draftVersion] : []),
  };
  // Collaborator mocks: declared as plain jest.Mock bags (NOT `& Class`) so
  // `expect(mock.method)` doesn't trip unbound-method; cast to the real type
  // only at the constructor call site.
  const validator = {
    validate: jest.fn().mockResolvedValue([]),
    validateStructure: jest.fn().mockReturnValue([]),
    validateCompleteness: jest.fn().mockResolvedValue([]),
    findWarnings: jest.fn().mockReturnValue([]),
    sanitizeForTemplate: jest.fn().mockImplementation((d: unknown) => d),
  };
  const events = {
    sendMessage: jest.fn().mockResolvedValue(undefined),
    emit: jest.fn().mockReturnValue(true),
  };

  const newVersion = buildVersion({ flowVersionId: 'new-version-id', versionNumber: 2 });
  const flowVersionService = {
    lastStoredSteps: jest.fn().mockResolvedValue([]),
    createNewVersion: jest.fn().mockResolvedValue(newVersion),
    lockConnectorInstances: jest.fn().mockResolvedValue(undefined),
  };

  const triggerSync = {
    rebuildForFlow: jest.fn().mockResolvedValue({ secrets: [], events: [], invalidSchedules: [], switchedOff: [] }),
    findInvalidSchedules: jest.fn().mockResolvedValue([]),
  };

  const staticNeedValidation = {
    validateForPublish: jest.fn().mockResolvedValue([]),
  };

  const sut = new FlowService(
    flowReadRepo as unknown as Repository<Flow>,
    versionRead as unknown as Repository<FlowVersion>,
    dataSource,
    validator as unknown as FlowGraphValidator,
    events as unknown as KFEventEmitterV2,
    flowVersionService as unknown as FlowVersionService,
    mockArtifactValidation,
    triggerSync as unknown as TriggerSyncService,
    staticNeedValidation,
    secretRefsWith(dataSource),
  );

  return { sut, dataSource, em, flowReadRepo, versionRead, owningOrgQb, events, validator, flowVersionService, triggerSync, staticNeedValidation, installQb, templateRepo };
}

// ─── FlowService.create ───────────────────────────────────────────────────────

describe('FlowService.create', () => {
  it('persists basedOnTemplateId when supplied in DTO', async () => {
    const flow = buildFlow({ basedOnTemplateId: TEMPLATE_ID });
    const { sut, em } = build(flow);

    const dto: CreateFlowDTO = {
      name: 'Test Flow',
      basedOnTemplateId: TEMPLATE_ID,
    };

    const result = await sut.create(ORG, dto, ACTOR, true);

    expect(em.save).toHaveBeenCalledWith(Flow, expect.objectContaining({ basedOnTemplateId: TEMPLATE_ID }));
    expect(result.basedOnTemplateId).toBe(TEMPLATE_ID);
  });

  // Roulette F1 (defense in depth): the DTO validator (IsBoundedFlowGraph) rejects a
  // malformed graph at the HTTP boundary, but an internal caller can reach
  // enforceSizeLimits with a graph that never passed the validator. A graph missing
  // `nodes`/`edges` (or where they are not arrays) must surface as a 422-class
  // graph-validation error, NOT a TypeError -> HTTP 500 from the `.length` reads.
  it('rejects a graph missing nodes/edges with a 422, not a 500 (F1 guard)', async () => {
    const { sut, em } = build(buildFlow());
    // `{}` is truthy, so create() passes it straight through (no empty-graph default).
    await expect(sut.create(ORG, { name: 'Malformed', data: {} as unknown as FlowGraph }, ACTOR, true)).rejects.toBeInstanceOf(UnprocessableEntityException);
    // Never persisted — the guard fires before the Flow row is saved.
    expect(em.save).not.toHaveBeenCalled();
  });

  it('rejects a graph whose nodes is a non-array with a 422 (F1 guard)', async () => {
    const { sut } = build(buildFlow());
    await expect(sut.create(ORG, { name: 'Malformed', data: { nodes: 'oops', edges: [] } as unknown as FlowGraph }, ACTOR, true)).rejects.toBeInstanceOf(UnprocessableEntityException);
  });

  it('answers 404 for a template that the organization cannot see, before anything is saved', async () => {
    const { sut, em, templateRepo } = build(buildFlow());
    templateRepo.visible.mockResolvedValue(null);
    await expect(sut.create(ORG, { name: 'Test', basedOnTemplateId: TEMPLATE_ID }, ACTOR, true)).rejects.toMatchObject({ status: 404 });
    expect(em.save).not.toHaveBeenCalled();
    expect(templateRepo.visible).toHaveBeenCalledWith(
      expect.objectContaining({
        where: [
          { templateId: TEMPLATE_ID, scope: 'PLATFORM' },
          { templateId: TEMPLATE_ID, scope: 'COMMUNITY', reviewStatus: 'LIVE' },
          { templateId: TEMPLATE_ID, organizationId: ORG },
        ],
      }),
    );
  });

  it('creates v1 FlowVersion and wires both pointers', async () => {
    const flow = buildFlow();
    const { sut, flowVersionService, em } = build(flow);

    await sut.create(ORG, { name: 'Test' }, ACTOR, true);

    expect(flowVersionService.createNewVersion).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ overrideVersionNumber: 1 }));
    // Both pointers wired to the v1 version. WHERE includes organizationId
    // for tenant-scoped UPDATE (see f72c42b).
    expect(em.update).toHaveBeenCalledWith(
      Flow,
      { flowId: FLOW_ID, organizationId: ORG },
      expect.objectContaining({
        publishedVersionId: 'new-version-id',
        draftVersionId: 'new-version-id',
      }),
    );
  });

  // svc-057-02, svc-058-04: POST /flows needs FLOW_EDIT alone, and only the structure of its graph was checked.
  describe('what stays a draft', () => {
    const graph = { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } } as FlowGraph;
    const pointers = (em: MockEntityManager): unknown => em.update.mock.calls.find((c) => c[0] === Flow)?.[2];
    const DRAFT = { publishedVersionId: null, draftVersionId: 'new-version-id' };

    it('the flow of a caller who may not publish', async () => {
      const { sut, em, flowVersionService } = build(buildFlow());
      const flow = await sut.create(ORG, { name: 'Test', data: graph }, ACTOR, false);
      expect(pointers(em)).toEqual(DRAFT);
      expect(flow.publishedVersionId).toBeNull();
      // A draft may be saved without its connections.
      expect(flowVersionService.lockConnectorInstances).not.toHaveBeenCalled();
    });

    it('a graph that publish() would refuse, for a missing input or a tier that is not enough', async () => {
      const incomplete = build(buildFlow());
      incomplete.validator.validateCompleteness.mockResolvedValue([{ code: 'MISSING_REQUIRED_INPUT' }]);
      await incomplete.sut.create(ORG, { name: 'Test', data: graph, basedOnTemplateId: TEMPLATE_ID }, ACTOR, true);
      expect(pointers(incomplete.em)).toEqual(DRAFT);

      const tier = build(buildFlow());
      tier.staticNeedValidation.validateForPublish.mockResolvedValue([{ code: 'KF_TIER' }]);
      await tier.sut.create(ORG, { name: 'Test', data: graph }, ACTOR, true);
      expect(pointers(tier.em)).toEqual(DRAFT);
    });

    // D116: whoever installs a template sets its schedule afterwards, and publishing asks for it.
    it.each([undefined, TEMPLATE_ID])('a graph with a schedule that cannot run, from the template %s', async (basedOnTemplateId) => {
      const { sut, em, triggerSync, flowVersionService, events } = build(buildFlow());
      triggerSync.findInvalidSchedules.mockResolvedValue([{ vertexId: 'sched-1', message: 'atTime must be HH:MM' }]);
      const flow = await sut.create(ORG, { name: 'Test', data: graph, ...(basedOnTemplateId && { basedOnTemplateId }) }, ACTOR, true);
      expect(pointers(em)).toEqual(DRAFT);
      expect(flow.publishedVersionId).toBeNull();
      expect(flowVersionService.lockConnectorInstances).not.toHaveBeenCalled();
      expect(triggerSync.findInvalidSchedules.mock.invocationCallOrder[0]).toBeLessThan(em.save.mock.invocationCallOrder[0]);
      expect(events.sendMessage).toHaveBeenCalledWith('flow.created', expect.anything());
    });

    it('but a failure to check is no answer', async () => {
      const { sut, validator } = build(buildFlow());
      validator.validateCompleteness.mockRejectedValue(new Error('db away'));
      await expect(sut.create(ORG, { name: 'Test', data: graph }, ACTOR, true)).rejects.toThrow('db away');
    });

    it('and what goes live says since when', async () => {
      const { sut, em } = build(buildFlow());
      await sut.create(ORG, { name: 'Test', data: graph }, ACTOR, true);
      expect(em.update).toHaveBeenCalledWith(FlowVersion, { flowVersionId: 'new-version-id', organizationId: ORG }, { publishedAt: expect.any(Date) as Date });
    });
  });

  // svc-929-01: a created flow is live at once, so it needs what publish() and revert() ask for.
  describe('what goes live at once', () => {
    const graph = { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } } as FlowGraph;
    const badSchedule = { secrets: [], events: [], invalidSchedules: [{ vertexId: 'sched-1', message: 'atTime must be HH:MM' }], switchedOff: [] };

    it('refuses a connection that no longer exists, before anything is saved', async () => {
      const { sut, flowVersionService, em } = build(buildFlow());
      flowVersionService.lockConnectorInstances.mockRejectedValue(new UnprocessableEntityException({ errors: [{ code: 'MISSING_REQUIRED_INPUT' }] }));
      await expect(sut.create(ORG, { name: 'Test', data: graph }, ACTOR, true)).rejects.toBeInstanceOf(UnprocessableEntityException);
      expect(em.save).not.toHaveBeenCalled();
    });

    it('copies a flow with either problem as a draft', async () => {
      const { sut, triggerSync, flowVersionService } = build(buildFlow());
      triggerSync.rebuildForFlow.mockResolvedValue(badSchedule);
      flowVersionService.lockConnectorInstances.mockRejectedValue(new Error('must not be called'));
      await expect(sut.duplicate(ORG, FLOW_ID, ACTOR)).resolves.toBeDefined();
    });
  });

  it('emits flow.created event', async () => {
    const flow = buildFlow();
    const { sut, events } = build(flow);

    await sut.create(ORG, { name: 'Test' }, ACTOR, true);

    expect(events.sendMessage).toHaveBeenCalledWith(
      'flow.created',
      expect.objectContaining({
        flowId: FLOW_ID,
        organizationId: ORG,
        createdBy: ACTOR,
      }),
    );
  });
});

// ─── FlowService.create — community install counter (community-templates Task 7) ──

describe('FlowService.create — community install counter', () => {
  it('first install by an org of a LIVE community template → claim + installCount+1 + template.installed emitted', async () => {
    const flow = buildFlow({ basedOnTemplateId: TEMPLATE_ID });
    const { sut, installQb, templateRepo, events } = build(flow);
    templateRepo.findOne.mockResolvedValue({ templateId: TEMPLATE_ID }); // LIVE community row
    // claim insert → fresh row (identifiers non-empty); then counter update.
    installQb.execute.mockResolvedValueOnce({ identifiers: [{ installId: 'inst-1' }] }).mockResolvedValueOnce({ affected: 1 });

    await sut.create(ORG, { name: 'Test', basedOnTemplateId: TEMPLATE_ID }, ACTOR, true);

    // LIVE-community gate ran with the scope+reviewStatus predicate.
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    expect(templateRepo.findOne).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ templateId: TEMPLATE_ID, scope: 'COMMUNITY', reviewStatus: 'LIVE' }) }) as unknown);
    // per-org claim + counter increment both issued.
    expect(installQb.orIgnore).toHaveBeenCalled();
    expect(installQb.update).toHaveBeenCalledWith(Template);
    const setArg = (installQb.set.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    expect(typeof setArg.installCount).toBe('function');
    expect(installQb.where).toHaveBeenCalledWith(expect.stringContaining('"scope" = \'COMMUNITY\''), { templateId: TEMPLATE_ID });
    expect(events.sendMessage).toHaveBeenCalledWith('template.installed', { templateId: TEMPLATE_ID, organizationId: ORG });
  });

  it('a repeat install by the SAME org → orIgnore conflict, no increment, no event (dedupe)', async () => {
    const flow = buildFlow({ basedOnTemplateId: TEMPLATE_ID });
    const { sut, installQb, templateRepo, events } = build(flow);
    templateRepo.findOne.mockResolvedValue({ templateId: TEMPLATE_ID }); // LIVE community row
    installQb.execute.mockResolvedValueOnce({ identifiers: [] }); // claim ignored — org already installed

    await sut.create(ORG, { name: 'Test', basedOnTemplateId: TEMPLATE_ID }, ACTOR, true);

    expect(installQb.orIgnore).toHaveBeenCalled();
    expect(installQb.update).not.toHaveBeenCalled(); // no second (counter) execute
    expect(events.sendMessage).not.toHaveBeenCalledWith('template.installed', expect.anything());
  });

  it('counter txn throwing does NOT fail the flow create (best-effort, plan decision 8)', async () => {
    const flow = buildFlow({ basedOnTemplateId: TEMPLATE_ID });
    const { sut, templateRepo, events } = build(flow);
    templateRepo.findOne.mockRejectedValue(new Error('db exploded'));

    const result = await sut.create(ORG, { name: 'Test', basedOnTemplateId: TEMPLATE_ID }, ACTOR, true);

    expect(result.flowId).toBe(FLOW_ID);
    expect(events.sendMessage).not.toHaveBeenCalledWith('template.installed', expect.anything());
  });

  it('non-community (or unreviewed) basedOnTemplateId — LIVE-community gate misses → no claim, no event', async () => {
    const flow = buildFlow({ basedOnTemplateId: TEMPLATE_ID });
    const { sut, installQb, templateRepo, events } = build(flow);
    templateRepo.findOne.mockResolvedValue(null); // not a LIVE community template

    await sut.create(ORG, { name: 'Test', basedOnTemplateId: TEMPLATE_ID }, ACTOR, true);

    expect(templateRepo.findOne).toHaveBeenCalled();
    expect(installQb.orIgnore).not.toHaveBeenCalled(); // never even claimed a slot
    expect(events.sendMessage).not.toHaveBeenCalledWith('template.installed', expect.anything());
  });

  it('no basedOnTemplateId → the install counter query is never attempted', async () => {
    const flow = buildFlow();
    const { sut, installQb, events } = build(flow);

    await sut.create(ORG, { name: 'Test' }, ACTOR, true);

    expect(installQb.comment).not.toHaveBeenCalled();
    expect(installQb.execute).not.toHaveBeenCalled();
    expect(events.sendMessage).not.toHaveBeenCalledWith('template.installed', expect.anything());
  });
});

// ─── FlowService.duplicate ────────────────────────────────────────────────────

describe('FlowService.duplicate', () => {
  const SOURCE_GRAPH: FlowGraph = {
    nodes: [{ id: 'n1', type: 'trigger', position: { x: 0, y: 0 }, data: {} }],
    edges: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  };

  it('creates a draft-only copy (publishedVersionId null) with isActive true', async () => {
    const source = buildFlow({ name: 'My Flow', draftVersion: { data: SOURCE_GRAPH } as unknown as FlowVersion });
    const { sut, em } = build(source);

    await sut.duplicate(ORG, FLOW_ID, ACTOR);

    // New flow row saved enabled; pointers null until v1 wired.
    expect(em.save).toHaveBeenCalledWith(Flow, expect.objectContaining({ isActive: true, publishedVersionId: null, draftVersionId: null }));
    // Pointers wired: draft -> v1, published stays null (unpublished).
    expect(em.update).toHaveBeenCalledWith(Flow, expect.objectContaining({ organizationId: ORG }), expect.objectContaining({ publishedVersionId: null, draftVersionId: 'new-version-id' }));
  });

  it('copies the source graph into the v1 version', async () => {
    const source = buildFlow({ name: 'My Flow', draftVersion: { data: SOURCE_GRAPH } as unknown as FlowVersion });
    const { sut, flowVersionService } = build(source);

    await sut.duplicate(ORG, FLOW_ID, ACTOR);

    expect(flowVersionService.createNewVersion).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ data: SOURCE_GRAPH, overrideVersionNumber: 1 }));
  });

  it('increments the name against existing org flow names', async () => {
    const source = buildFlow({ name: 'My Flow', draftVersion: { data: SOURCE_GRAPH } as unknown as FlowVersion });
    const { sut, em, flowReadRepo } = build(source);
    // Org already has "My Flow" and "My Flow (1)".
    flowReadRepo.find.mockResolvedValueOnce([{ name: 'My Flow' }, { name: 'My Flow (1)' }]);

    await sut.duplicate(ORG, FLOW_ID, ACTOR);

    expect(em.save).toHaveBeenCalledWith(Flow, expect.objectContaining({ name: 'My Flow (2)' }));
  });

  it('emits flow.created with duplicatedFromFlowId', async () => {
    const source = buildFlow({ name: 'My Flow', draftVersion: { data: SOURCE_GRAPH } as unknown as FlowVersion });
    const { sut, events } = build(source);

    await sut.duplicate(ORG, FLOW_ID, ACTOR);

    expect(events.sendMessage).toHaveBeenCalledWith('flow.created', expect.objectContaining({ organizationId: ORG, createdBy: ACTOR, duplicatedFromFlowId: FLOW_ID }));
  });

  it('throws NotFoundException when the source flow is missing', async () => {
    const { sut, flowReadRepo } = build(buildFlow());
    flowReadRepo.findOne.mockResolvedValueOnce(null);

    await expect(sut.duplicate(ORG, FLOW_ID, ACTOR)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('does NOT re-validate the stored source graph structure (mirrors revert; copies even a drifted graph)', async () => {
    // validateStructure would reject (e.g. a component removed from the registry
    // since the source was saved); duplicate must still succeed, like revert.
    const source = buildFlow({ name: 'My Flow', draftVersion: { data: SOURCE_GRAPH } as unknown as FlowVersion });
    const { sut, validator } = build(source);
    validator.validateStructure.mockReturnValue([{ code: 'UNKNOWN_COMPONENT_ID', nodeId: 'n1' }]);

    await expect(sut.duplicate(ORG, FLOW_ID, ACTOR)).resolves.toBeDefined();
    expect(validator.validateStructure).not.toHaveBeenCalled();
  });
});

// ─── FlowService.update (data) ────────────────────────────────────────────────

describe('FlowService.update with data patch', () => {
  it('creates a new FlowVersion row and bumps draftVersionId', async () => {
    const flow = buildFlow();
    const { sut, flowVersionService, em } = build(flow);

    await sut.update(ORG, FLOW_ID, { data: EMPTY_GRAPH }, ACTOR);

    expect(flowVersionService.createNewVersion).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        organizationId: ORG,
        flowId: FLOW_ID,
        data: EMPTY_GRAPH,
      }),
    );
    // flow.draftVersionId should be set to the new version
    const savedArg = em.save.mock.calls[0][1] as Partial<Flow>;
    expect(savedArg.draftVersionId).toBe('new-version-id');
  });

  it('saves the stored value where the sent graph has the mark for it (svc-981-05)', async () => {
    const graphWith = (body: string): FlowGraph => ({ nodes: [{ id: 'v1', type: 'component', position: { x: 0, y: 0 }, data: { componentId: FAKE_COMPONENT_ID, body } }], edges: [], viewport: { x: 0, y: 0, zoom: 1 } });
    const flow = buildFlow({ draftVersionId: DRAFT_VERSION_ID });
    const { sut, flowVersionService, em, validator } = build(flow);
    Object.assign(validator, { manifests: [{ componentId: FAKE_COMPONENT_ID, inputs: [{ name: 'body', type: 'STRING' }] }] });
    (em.findOne as jest.Mock).mockImplementation((cls: unknown) => Promise.resolve(cls === FlowVersion ? buildVersion({ data: graphWith('token=Qz7hW3xKp9vR2') }) : flow));

    await sut.update(ORG, FLOW_ID, { data: graphWith('token=[REDACTED]') }, ACTOR);

    expect(flowVersionService.createNewVersion).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ data: graphWith('token=Qz7hW3xKp9vR2') }));
  });

  it('leaves publishedVersionId unchanged when saving draft', async () => {
    const flow = buildFlow({ publishedVersionId: PUB_VERSION_ID, draftVersionId: DRAFT_VERSION_ID });
    const { sut, em } = build(flow);

    await sut.update(ORG, FLOW_ID, { data: EMPTY_GRAPH }, ACTOR);

    const savedArg = em.save.mock.calls[0][1] as Partial<Flow>;
    expect(savedArg.publishedVersionId).toBe(PUB_VERSION_ID);
  });

  it('emits flow.draft.updated event (not flow.updated)', async () => {
    const flow = buildFlow({ publishedVersionId: PUB_VERSION_ID });
    const { sut, events } = build(flow);

    await sut.update(ORG, FLOW_ID, { data: EMPTY_GRAPH }, ACTOR);

    // 3-segment event names go through emit() (sendMessage is 2-segment-strict).
    expect(events.emit).toHaveBeenCalledWith(
      'flow.draft.updated',
      expect.objectContaining({
        flowId: FLOW_ID,
        actorUserId: ACTOR,
        hasPublishedVersion: true,
      }),
    );
    expect(events.sendMessage).not.toHaveBeenCalledWith('flow.updated', expect.anything());
  });

  it('F3: a combined header+graph patch emits BOTH flow.updated (header audit) AND flow.draft.updated (graph)', async () => {
    // The graph branch previously emitted only flow.draft.updated, so a rename
    // bundled with a graph save was persisted but never produced the flow.updated
    // row mutation-audit.consumer records a header change from — the header edit
    // vanished from the audit trail.
    const flow = buildFlow({ publishedVersionId: PUB_VERSION_ID });
    const { sut, events } = build(flow);

    await sut.update(ORG, FLOW_ID, { name: 'Renamed AND saved', data: EMPTY_GRAPH }, ACTOR);

    expect(events.emit).toHaveBeenCalledWith('flow.draft.updated', expect.objectContaining({ flowId: FLOW_ID }));
    expect(events.sendMessage).toHaveBeenCalledWith('flow.updated', expect.objectContaining({ flowId: FLOW_ID, organizationId: ORG, actorUserId: ACTOR }));
  });

  it('F3: a data-only patch (no header field) emits ONLY flow.draft.updated', async () => {
    const flow = buildFlow({ publishedVersionId: PUB_VERSION_ID });
    const { sut, events } = build(flow);

    await sut.update(ORG, FLOW_ID, { data: EMPTY_GRAPH }, ACTOR);

    expect(events.emit).toHaveBeenCalledWith('flow.draft.updated', expect.anything());
    expect(events.sendMessage).not.toHaveBeenCalledWith('flow.updated', expect.anything());
  });

  it('throws 409 FLOW_LOCKED when locked by another user', async () => {
    const flow = buildFlow({ isLocked: true, lockedByUserId: OTHER_USER, lockedAt: new Date() });
    const { sut } = build(flow);

    await expect(sut.update(ORG, FLOW_ID, { data: EMPTY_GRAPH }, ACTOR)).rejects.toBeInstanceOf(ConflictException);
  });

  it('save by the lock holder succeeds', async () => {
    const flow = buildFlow({ isLocked: true, lockedByUserId: ACTOR, lockedAt: new Date() });
    const { sut, flowVersionService } = build(flow);

    await sut.update(ORG, FLOW_ID, { data: EMPTY_GRAPH }, ACTOR);

    expect(flowVersionService.createNewVersion).toHaveBeenCalled();
  });

  it('scopes the fallbackAuthor FlowVersion lookup by organizationId (audit svc-Vuln-2)', async () => {
    // The fallback author lookup at flow.service.ts:247 reads a FlowVersion
    // by PK. FlowVersion is not in TENANT_SCOPED_TABLES so the dev guard does
    // not catch a missing organizationId predicate. Same anti-pattern the
    // org-filter-guard memo flags for PK lookups on tenant-scoped tables.
    const flow = buildFlow();
    const { sut, em } = build(flow);

    await sut.update(ORG, FLOW_ID, { data: EMPTY_GRAPH }, ACTOR);

    const versionLookup = em.findOne.mock.calls.find(([cls, opts]) => cls === FlowVersion && opts?.where?.flowVersionId === DRAFT_VERSION_ID);
    expect(versionLookup).toBeDefined();
    expect(versionLookup![1]?.where).toMatchObject({ flowVersionId: DRAFT_VERSION_ID, organizationId: ORG });
  });
});

// ─── FlowService.update — optimistic concurrency (W9.4 / WEB-BUG-004) ────────

/**
 * Overrides em.findOne so a FlowVersion lookup resolves to `version` while the
 * Flow lookup still resolves to `flow`. The shared makeDataSource mock returns
 * the same savedEntity for every findOne, which is fine for the existing suites
 * but useless here — the whole point is asserting the conflict payload built
 * FROM the version row.
 */
function withVersionLookup(em: MockEntityManager, flow: Flow, version: FlowVersion): void {
  (em.findOne as jest.Mock).mockImplementation((cls: unknown) => Promise.resolve(cls === FlowVersion ? version : flow));
}

/**
 * Awaits a call expected to reject with ConflictException and returns it, typed.
 * Fails loudly if the call RESOLVES — otherwise a regression that stops throwing
 * would surface as a confusing "cannot read getResponse of undefined" instead of
 * "this no longer rejects".
 */
async function conflictFrom(call: Promise<unknown>): Promise<ConflictException> {
  try {
    await call;
  } catch (e) {
    return e as ConflictException;
  }
  throw new Error('expected the update to reject with ConflictException, but it resolved');
}

describe('FlowService.update, a Memory step (runner-003-08, D77)', () => {
  const data = { nodes: [{ id: 'n-memory', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.memory' } }], edges: [] } as never;

  it('is refused when the flow runs on an agent, and the answer names the step', async () => {
    const { sut, flowVersionService } = build(buildFlow({ executionTargetAgentId: 'agent-1' }));
    await expect(sut.update(ORG, FLOW_ID, { data }, ACTOR)).rejects.toMatchObject({ status: 422, response: { errors: [{ code: 'MEMORY_ON_PREM_AGENT', nodeId: 'n-memory' }] } });
    expect(flowVersionService.createNewVersion).not.toHaveBeenCalled();
  });

  it.each([
    ['a draft from before', 'published', { draftVersionId: DRAFT_VERSION_ID, publishedVersionId: PUB_VERSION_ID }],
    ['a flow that is live already', 'published', { draftVersionId: PUB_VERSION_ID, publishedVersionId: PUB_VERSION_ID }],
    ['an older version', 'reverted', { draftVersionId: DRAFT_VERSION_ID, publishedVersionId: PUB_VERSION_ID }],
  ])('%s is not %s when the flow runs on an agent', async (_name, was, versions) => {
    const call = async (agentId: string | null) => {
      const flow = buildFlow({ executionTargetAgentId: agentId, ...versions });
      const { sut, em } = build(flow);
      withVersionLookup(em, flow, buildVersion({ data }));
      const done = await (was === 'published' ? sut.publish(ORG, FLOW_ID, ACTOR) : sut.revert(ORG, FLOW_ID, PUB_VERSION_ID, ACTOR)).catch((error: unknown) => error);
      return { done, em };
    };
    const { done, em } = await call('agent-1');
    expect(done).toMatchObject({ status: 422, response: { message: expect.stringMatching(new RegExp(`^The flow was not ${was}\\. .*"n-memory".* Remove the step\\.$`)) as string, errors: [{ code: 'MEMORY_ON_PREM_AGENT', nodeId: 'n-memory' }] } });
    expect(em.update).not.toHaveBeenCalled();
    expect((await call(null)).done).toHaveProperty('publishedVersionId');
  });

  it('is saved when the flow runs in the cloud', async () => {
    const { sut, flowVersionService } = build(buildFlow());
    await sut.update(ORG, FLOW_ID, { data }, ACTOR);
    expect(flowVersionService.createNewVersion).toHaveBeenCalled();
  });
});

describe('FlowService.update — expectedVersionId optimistic lock', () => {
  it('throws 409 FLOW_VERSION_STALE when the token does not match the current draft', async () => {
    const flow = buildFlow();
    const { sut, em, flowVersionService } = build(flow);
    withVersionLookup(em, flow, buildVersion({ versionNumber: 7, createdByUserId: OTHER_USER }));

    await expect(sut.update(ORG, FLOW_ID, { data: EMPTY_GRAPH, expectedVersionId: PUB_VERSION_ID }, ACTOR)).rejects.toBeInstanceOf(ConflictException);

    // The rejected save must not have written anything.
    expect(flowVersionService.createNewVersion).not.toHaveBeenCalled();
  });

  it('the 409 payload carries what the client needs to reconcile without a second call', async () => {
    const flow = buildFlow();
    const { sut, em } = build(flow);
    const createdDate = new Date('2026-08-03T12:00:00.000Z');
    withVersionLookup(em, flow, buildVersion({ versionNumber: 7, createdByUserId: OTHER_USER, standardFields: { createdDate } } as Partial<FlowVersion>));

    const err = await conflictFrom(sut.update(ORG, FLOW_ID, { data: EMPTY_GRAPH, expectedVersionId: PUB_VERSION_ID }, ACTOR));

    // currentVersionId is load-bearing twice over: it identifies the version to
    // show the user AND is the token they re-send to overwrite.
    expect(err.getResponse()).toMatchObject({
      code: 'FLOW_VERSION_STALE',
      currentVersionId: DRAFT_VERSION_ID,
      currentVersionNumber: 7,
      updatedByUserId: OTHER_USER,
      updatedAt: createdDate,
    });
  });

  it('names who saved, or who holds the lock, in the 409 (web-046-06, web-042-09)', async () => {
    const people = [{ userId: OTHER_USER, user: { name: 'Ada Lovelace' } }];
    const stale = buildFlow();
    const { sut, em } = build(stale);
    withVersionLookup(em, stale, buildVersion({ createdByUserId: OTHER_USER }));
    em.find.mockImplementation((entity) => Promise.resolve(entity === RoleMembership ? people : []));
    const conflict = await conflictFrom(sut.update(ORG, FLOW_ID, { data: EMPTY_GRAPH, expectedVersionId: PUB_VERSION_ID }, ACTOR));
    expect(conflict.getResponse()).toMatchObject({ updatedByUserId: OTHER_USER, updatedByName: 'Ada Lovelace' });

    const locked = build(buildFlow({ isLocked: true, lockedByUserId: OTHER_USER, lockedAt: new Date() }));
    locked.em.find.mockImplementation((entity) => Promise.resolve(entity === RoleMembership ? people : []));
    const refusal = await conflictFrom(locked.sut.update(ORG, FLOW_ID, { data: EMPTY_GRAPH }, ACTOR));
    expect(refusal.getResponse()).toMatchObject({ lockedByUserId: OTHER_USER, lockedByName: 'Ada Lovelace' });
  });

  it('reads a flow for the editor with the names of its people; null for somebody who is gone', async () => {
    const flow = buildFlow({ isLocked: true, lockedByUserId: OTHER_USER, draftVersion: buildVersion({ createdByUserId: ACTOR }), publishedVersion: buildVersion({ createdByUserId: 'gone' }) });
    const { sut, flowReadRepo } = build(flow);
    const find = jest.fn<Promise<unknown>, unknown[]>().mockResolvedValue([
      { userId: OTHER_USER, user: { name: 'Ada Lovelace' } },
      { userId: ACTOR, user: { name: 'Grace Hopper' } },
    ]);
    Object.assign(flowReadRepo, { manager: { find } });

    const read = await sut.findForEditor(ORG, FLOW_ID);

    expect(read).toMatchObject({ lockedByName: 'Ada Lovelace', draftVersion: { createdByName: 'Grace Hopper' }, publishedVersion: { createdByName: null } });
    expect(find).toHaveBeenCalledTimes(1);
  });

  it('uses FLOW_VERSION_STALE, never FLOW_VERSION_CONFLICT', async () => {
    // FLOW_VERSION_CONFLICT is already thrown by FlowVersionService.createNewVersion()
    // for a (flowId, versionNumber) unique-violation — an unrelated retryable
    // condition. If these ever collide the editor pops a concurrent-editor dialog
    // for a version-number collision.
    const flow = buildFlow();
    const { sut, em } = build(flow);
    withVersionLookup(em, flow, buildVersion());

    const err = await conflictFrom(sut.update(ORG, FLOW_ID, { data: EMPTY_GRAPH, expectedVersionId: PUB_VERSION_ID }, ACTOR));

    expect((err.getResponse() as { code: string }).code).toBe('FLOW_VERSION_STALE');
  });

  it('NEGATIVE CONTROL: a save carrying the CORRECT token still succeeds', async () => {
    const flow = buildFlow();
    const { sut, flowVersionService } = build(flow);

    await sut.update(ORG, FLOW_ID, { data: EMPTY_GRAPH, expectedVersionId: DRAFT_VERSION_ID }, ACTOR);

    expect(flowVersionService.createNewVersion).toHaveBeenCalled();
  });

  it('falls back to publishedVersionId when the flow has no draft', async () => {
    // Matches resolveFlowGraph's precedence in the editor: a flow rendering its
    // published graph must be able to save using the published id as its token.
    const flow = buildFlow({ draftVersionId: null });
    const { sut, flowVersionService } = build(flow);

    await sut.update(ORG, FLOW_ID, { data: EMPTY_GRAPH, expectedVersionId: PUB_VERSION_ID }, ACTOR);

    expect(flowVersionService.createNewVersion).toHaveBeenCalled();
  });

  it('skips the check when no token is supplied (Assist / programmatic path)', async () => {
    // FlowService.updateData()'s callers hold a working graph across a conversation
    // and have no token. Absent must mean "no check", not "reject".
    const flow = buildFlow();
    const { sut, flowVersionService } = build(flow);

    await sut.update(ORG, FLOW_ID, { data: EMPTY_GRAPH }, ACTOR);

    expect(flowVersionService.createNewVersion).toHaveBeenCalled();
  });

  it('skips the check when the flow has no version pointers at all', async () => {
    const flow = buildFlow({ draftVersionId: null, publishedVersionId: null });
    const { sut, flowVersionService } = build(flow);

    await sut.update(ORG, FLOW_ID, { data: EMPTY_GRAPH, expectedVersionId: PUB_VERSION_ID }, ACTOR);

    expect(flowVersionService.createNewVersion).toHaveBeenCalled();
  });

  it('a SCALAR-only patch with a stale token still succeeds', async () => {
    // The check is gated on patch.data — renames and settings edits never create a
    // version and must not be rejected for a stale GRAPH token.
    const flow = buildFlow();
    const { sut, em } = build(flow);

    await sut.update(ORG, FLOW_ID, { name: 'Renamed', expectedVersionId: PUB_VERSION_ID }, ACTOR);

    expect(em.save).toHaveBeenCalled();
  });

  it('reports FLOW_LOCKED, not FLOW_VERSION_STALE, when both conditions hold', async () => {
    // Ordering: the lock is the stronger, more actionable signal. Telling a user
    // their token is stale when the real problem is that someone holds the lock
    // sends them to the wrong remedy.
    const flow = buildFlow({ isLocked: true, lockedByUserId: OTHER_USER, lockedAt: new Date() });
    const { sut } = build(flow);

    const err = await conflictFrom(sut.update(ORG, FLOW_ID, { data: EMPTY_GRAPH, expectedVersionId: PUB_VERSION_ID }, ACTOR));

    expect((err.getResponse() as { code: string }).code).toBe('FLOW_LOCKED');
  });

  it('rejects a stale token BEFORE validating the graph', async () => {
    // No point spending graph validation on a save we are about to reject.
    const flow = buildFlow();
    const { sut, em, validator } = build(flow);
    withVersionLookup(em, flow, buildVersion());

    await expect(sut.update(ORG, FLOW_ID, { data: EMPTY_GRAPH, expectedVersionId: PUB_VERSION_ID }, ACTOR)).rejects.toBeInstanceOf(ConflictException);

    expect(validator.validateStructure).not.toHaveBeenCalled();
  });

  it('costs no extra query on the happy path', async () => {
    // The comparison reads draftVersionId off the flow row we already hold under
    // FOR UPDATE; only the throw path enriches the payload. Guards against a
    // refactor that hoists the version lookup and taxes every save.
    //
    // Calibrated against the no-token save rather than a hardcoded count, so the
    // test keeps meaning if update()'s other version lookups change.
    const countVersionLookups = async (patch: Parameters<InstanceType<typeof FlowService>['update']>[2]): Promise<number> => {
      const { sut: s, em } = build(buildFlow());
      await s.update(ORG, FLOW_ID, patch, ACTOR);
      return (em.findOne as jest.Mock).mock.calls.filter(([cls]) => cls === FlowVersion).length;
    };
    const withoutToken = await countVersionLookups({ data: EMPTY_GRAPH });
    const withToken = await countVersionLookups({ data: EMPTY_GRAPH, expectedVersionId: DRAFT_VERSION_ID });

    expect(withToken).toBe(withoutToken);
  });
});

// ─── FlowService.update (scalar only) ────────────────────────────────────────

describe('FlowService.update scalar-only patch', () => {
  it('does NOT create a version row for scalar-only patches', async () => {
    const flow = buildFlow();
    const { sut, flowVersionService } = build(flow);

    await sut.update(ORG, FLOW_ID, { name: 'New Name' }, ACTOR);

    expect(flowVersionService.createNewVersion).not.toHaveBeenCalled();
  });

  it('emits flow.updated (not flow.draft.updated)', async () => {
    const flow = buildFlow();
    const { sut, events } = build(flow);

    await sut.update(ORG, FLOW_ID, { name: 'New Name' }, ACTOR);

    expect(events.sendMessage).toHaveBeenCalledWith(
      'flow.updated',
      expect.objectContaining({
        flowId: FLOW_ID,
      }),
    );
    expect(events.emit).not.toHaveBeenCalledWith('flow.draft.updated', expect.anything());
  });

  it('reloads with draftVersion/publishedVersion relations so PATCH matches GET shape', async () => {
    const flow = buildFlow();
    const { sut, em } = build(flow);

    await sut.update(ORG, FLOW_ID, { name: 'New Name' }, ACTOR);

    const reloadCall = em.findOne.mock.calls.find(([, opts]) => opts?.relations?.draftVersion === true && opts.relations.publishedVersion === true);
    expect(reloadCall).toBeDefined();
  });

  it('throws NotFoundException when flow does not exist', async () => {
    const { em, dataSource } = makeDataSource(buildFlow());
    em.findOne.mockResolvedValue(null);
    const flowReadRepo = { findOne: jest.fn().mockResolvedValue(null), find: jest.fn(), findBy: jest.fn() };
    const validator = { validate: jest.fn().mockResolvedValue([]) };
    const events = { sendMessage: jest.fn() };
    const flowVersionService = { lastStoredSteps: jest.fn().mockResolvedValue([]), createNewVersion: jest.fn() };
    const triggerSync = { rebuildForFlow: jest.fn().mockResolvedValue({ secrets: [], events: [], invalidSchedules: [], switchedOff: [] }) };

    const sut = new FlowService(
      flowReadRepo as unknown as Repository<Flow>,
      {} as unknown as Repository<FlowVersion>,
      dataSource,
      validator as unknown as FlowGraphValidator,
      events as unknown as KFEventEmitterV2,
      flowVersionService as unknown as FlowVersionService,
      mockArtifactValidation,
      triggerSync as unknown as TriggerSyncService,
      { validateForPublish: jest.fn().mockResolvedValue([]) },
      secretRefsWith(dataSource),
    );

    await expect(sut.update(ORG, FLOW_ID, { name: 'x' }, ACTOR)).rejects.toBeInstanceOf(NotFoundException);
  });
});

// ─── FlowService.publish ──────────────────────────────────────────────────────

// svc-056-03: both change what the person who holds the lock works on.
describe('FlowService publish and revert of a flow that somebody else has locked', () => {
  it.each(['publish', 'revert'] as const)('%s answers 409 FLOW_LOCKED and changes nothing', async (what) => {
    const lockedAt = new Date();
    const { sut, em } = build(buildFlow({ isLocked: true, lockedByUserId: OTHER_USER, lockedAt }));
    const call = what === 'publish' ? sut.publish(ORG, FLOW_ID, ACTOR) : sut.revert(ORG, FLOW_ID, PUB_VERSION_ID, ACTOR);
    await expect(call).rejects.toMatchObject({ status: 409, response: { code: 'FLOW_LOCKED', lockedByUserId: OTHER_USER, lockedAt } });
    expect(em.update).not.toHaveBeenCalled();
  });

  it.each(['publish', 'revert'] as const)('%s is allowed to the one who holds the lock', async (what) => {
    const flow = buildFlow({ isLocked: true, lockedByUserId: ACTOR });
    const { sut, em } = build(flow);
    em.findOne.mockImplementation((cls) => Promise.resolve(cls === FlowVersion ? buildVersion() : flow));
    await expect(what === 'publish' ? sut.publish(ORG, FLOW_ID, ACTOR) : sut.revert(ORG, FLOW_ID, DRAFT_VERSION_ID, ACTOR)).resolves.toBeDefined();
  });
});

describe('FlowService.publish', () => {
  it('flips publishedVersionId to draftVersionId and stamps publishedAt', async () => {
    const newDraftVersionId = 'new-draft-version-id';
    const flow = buildFlow({ publishedVersionId: PUB_VERSION_ID, draftVersionId: newDraftVersionId });
    const { sut, em } = build(flow);
    // findOne for the version
    em.findOne.mockImplementation((cls, _where) => {
      if (cls === FlowVersion) {
        return Promise.resolve(buildVersion({ flowVersionId: newDraftVersionId, versionNumber: 2 }));
      }
      return Promise.resolve(flow);
    });

    const result = await sut.publish(ORG, FLOW_ID, ACTOR);

    expect(em.update).toHaveBeenCalledWith(Flow, { flowId: FLOW_ID, organizationId: ORG }, { publishedVersionId: newDraftVersionId });
    const fvUpdate = em.update.mock.calls.find((c) => c[0] === FlowVersion);
    expect(fvUpdate).toBeDefined();
    expect(fvUpdate![1]).toEqual({ flowVersionId: newDraftVersionId });
    expect((fvUpdate![2] as { publishedAt: unknown }).publishedAt).toBeInstanceOf(Date);
    expect(result.publishedVersionId).toBe(newDraftVersionId);
    expect(result.publishedVersionNumber).toBe(2);
  });

  // svc-081-01: saving the draft left the live triggers alone, so publishing has to apply it.
  it('applies the graph that goes live to the triggers, and tells the secrets of new ones', async () => {
    const { sut, em, triggerSync } = build(buildFlow({ publishedVersionId: PUB_VERSION_ID, draftVersionId: DRAFT_VERSION_ID }));
    const version = buildVersion({ flowVersionId: DRAFT_VERSION_ID });
    em.findOne.mockImplementation((cls) => Promise.resolve(cls === FlowVersion ? version : buildFlow({ publishedVersionId: PUB_VERSION_ID, draftVersionId: DRAFT_VERSION_ID })));
    const secrets = [{ vertexId: 'v1', signingSecret: 'once' }];
    triggerSync.rebuildForFlow.mockResolvedValue({ secrets, events: [], invalidSchedules: [], switchedOff: [] });
    expect((await sut.publish(ORG, FLOW_ID, ACTOR)).triggerSecrets).toEqual(secrets);
    expect(triggerSync.rebuildForFlow).toHaveBeenCalledWith(expect.anything(), expect.anything(), ORG, FLOW_ID, version.data, ACTOR, expect.not.objectContaining({ isFirstPublish: true }));
  });

  const VERSIONS = [
    ['a new version', PUB_VERSION_ID],
    ['a version that is already published', DRAFT_VERSION_ID],
  ] as const;
  const buildFor = (publishedVersionId: string) => {
    const flow = buildFlow({ publishedVersionId, draftVersionId: DRAFT_VERSION_ID });
    const built = build(flow);
    const version = buildVersion({ flowVersionId: DRAFT_VERSION_ID });
    built.em.findOne.mockImplementation((cls) => Promise.resolve(cls === FlowVersion ? version : flow));
    return { ...built, version };
  };

  it.each(VERSIONS)('publishing %s gives an old flow the trigger rows it lacks (svc-924-06)', async (_name, publishedVersionId) => {
    const { sut, triggerSync, events, version } = buildFor(publishedVersionId);
    const secrets = [{ vertexId: 'v1', signingSecret: 'once' }];
    triggerSync.rebuildForFlow.mockResolvedValue({ secrets, events: [{ via: 'send', name: 'trigger.created', payload: { triggerId: 't1' } }], invalidSchedules: [], switchedOff: [] });
    expect((await sut.publish(ORG, FLOW_ID, ACTOR)).triggerSecrets).toEqual(secrets);
    expect(triggerSync.rebuildForFlow).toHaveBeenCalledWith(expect.anything(), expect.anything(), ORG, FLOW_ID, version.data, ACTOR, expect.not.objectContaining({ isFirstPublish: true }));
    expect(events.sendMessage).toHaveBeenCalledWith('trigger.created', { triggerId: 't1' });
  });

  it.each(VERSIONS)('publishing %s warns about a trigger that stays switched off (svc-924-06)', async (_name, publishedVersionId) => {
    const { sut, triggerSync } = buildFor(publishedVersionId);
    triggerSync.rebuildForFlow.mockResolvedValue({ secrets: [], events: [], invalidSchedules: [], switchedOff: ['v1'] });
    expect((await sut.publish(ORG, FLOW_ID, ACTOR)).warnings).toEqual([{ code: 'TRIGGER_SWITCHED_OFF', nodeId: 'v1' }]);
  });

  it.each(VERSIONS)('refuses to publish %s with a schedule that cannot run, and names the step (svc-924-05)', async (_name, publishedVersionId) => {
    const { sut, triggerSync, events } = buildFor(publishedVersionId);
    triggerSync.rebuildForFlow.mockResolvedValue({ secrets: [], events: [], invalidSchedules: [{ vertexId: 'v1', message: 'no zone', zone: 'Mars' }], switchedOff: [] });
    await expect(sut.publish(ORG, FLOW_ID, ACTOR)).rejects.toMatchObject({
      status: 422,
      response: { message: 'Flow graph invalid', errors: [{ code: 'INVALID_SCHEDULE', nodeId: 'v1', message: 'no zone', zone: 'Mars' }] },
    });
    expect(events.sendMessage).not.toHaveBeenCalled();
  });

  it('is idempotent when draft === published', async () => {
    const flow = buildFlow({ publishedVersionId: DRAFT_VERSION_ID, draftVersionId: DRAFT_VERSION_ID });
    const { sut, em, events } = build(flow);
    em.findOne.mockImplementation((cls) => {
      if (cls === FlowVersion) return Promise.resolve(buildVersion({ versionNumber: 1 }));
      return Promise.resolve(flow);
    });

    await sut.publish(ORG, FLOW_ID, ACTOR);

    // Should NOT update the flow row (idempotent path)
    expect(em.update).not.toHaveBeenCalled();
    expect(events.sendMessage).not.toHaveBeenCalledWith('flow.published', expect.anything());
  });

  it.each([
    ['a new version', PUB_VERSION_ID],
    ['a version that is already published', DRAFT_VERSION_ID],
  ])('publishes %s and returns the warnings about it (D26)', async (_name, publishedVersionId) => {
    const flow = buildFlow({ publishedVersionId, draftVersionId: DRAFT_VERSION_ID });
    const { sut, em, validator } = build(flow);
    const version = buildVersion({ flowVersionId: DRAFT_VERSION_ID });
    em.findOne.mockImplementation((cls) => Promise.resolve(cls === FlowVersion ? version : flow));
    const warnings = [{ code: 'STEP_NEVER_RUNS', nodeId: 'n1', inputNames: ['value'] }];
    validator.findWarnings.mockReturnValue(warnings);

    await expect(sut.publish(ORG, FLOW_ID, ACTOR)).resolves.toMatchObject({ publishedVersionId: DRAFT_VERSION_ID, warnings });
    expect(validator.findWarnings).toHaveBeenCalledWith(version.data);
  });

  it('throws BadRequestException with NO_DRAFT_TO_PUBLISH when no draft', async () => {
    const flow = buildFlow({ draftVersionId: null });
    const { sut, em } = build(flow);
    em.findOne.mockResolvedValue(flow);

    await expect(sut.publish(ORG, FLOW_ID, ACTOR)).rejects.toMatchObject(expect.objectContaining({ status: 400 }));
  });

  it('scopes the idempotent-publish FlowVersion lookup by organizationId (audit svc-Vuln-2)', async () => {
    // Idempotent path at flow.service.ts:305 reads FlowVersion by PK to
    // populate the response — must be org-scoped.
    const flow = buildFlow({ publishedVersionId: DRAFT_VERSION_ID, draftVersionId: DRAFT_VERSION_ID });
    const { sut, em } = build(flow);
    em.findOne.mockImplementation((cls) => {
      if (cls === FlowVersion) return Promise.resolve(buildVersion({ versionNumber: 1 }));
      return Promise.resolve(flow);
    });

    await sut.publish(ORG, FLOW_ID, ACTOR);

    const versionLookup = em.findOne.mock.calls.find(([cls, opts]) => cls === FlowVersion && opts?.where?.flowVersionId === DRAFT_VERSION_ID);
    expect(versionLookup).toBeDefined();
    expect(versionLookup![1]?.where).toMatchObject({ flowVersionId: DRAFT_VERSION_ID, organizationId: ORG });
  });

  it('scopes the post-publish reload FlowVersion lookup by organizationId (audit svc-Vuln-2)', async () => {
    // Post-publish reload at flow.service.ts:331 reads FlowVersion by PK to
    // emit the versionNumber in the response/event — must be org-scoped.
    // We assert EVERY FlowVersion lookup during publish() carries organizationId
    // so the predicate at line 331 cannot regress without tripping this test.
    const newDraftVersionId = 'new-draft-version-id';
    const flow = buildFlow({ publishedVersionId: PUB_VERSION_ID, draftVersionId: newDraftVersionId });
    const { sut, em } = build(flow);
    em.findOne.mockImplementation((cls) => {
      if (cls === FlowVersion) return Promise.resolve(buildVersion({ flowVersionId: newDraftVersionId, versionNumber: 2 }));
      return Promise.resolve(flow);
    });

    await sut.publish(ORG, FLOW_ID, ACTOR);

    const versionLookups = em.findOne.mock.calls.filter(([cls]) => cls === FlowVersion);
    expect(versionLookups.length).toBeGreaterThan(0);
    for (const [, opts] of versionLookups) {
      expect(opts?.where).toMatchObject({ organizationId: ORG });
    }
  });

  it('blocks publish (422) when the static KF-tier capability gate reports an error, and never touches the Flow/FlowVersion pointers', async () => {
    const newDraftVersionId = 'new-draft-version-id';
    const flow = buildFlow({ publishedVersionId: PUB_VERSION_ID, draftVersionId: newDraftVersionId });
    const { sut, em, staticNeedValidation } = build(flow);
    em.findOne.mockImplementation((cls) => {
      if (cls === FlowVersion) return Promise.resolve(buildVersion({ flowVersionId: newDraftVersionId, versionNumber: 2 }));
      return Promise.resolve(flow);
    });
    staticNeedValidation.validateForPublish.mockResolvedValueOnce([
      { code: 'TIER_STATIC_CAPABILITY_MISS', nodeId: 'llm-1', tierKey: 'FOCUS', tierVersion: '1.0', missing: ['tools'], message: "FOCUS 1.0 can't serve this step — it requires tool calling..." },
    ]);

    await expect(sut.publish(ORG, FLOW_ID, ACTOR)).rejects.toBeInstanceOf(UnprocessableEntityException);
    expect(em.update).not.toHaveBeenCalled();
  });
});

// ─── FlowService.revert ───────────────────────────────────────────────────────

describe('FlowService.revert', () => {
  // svc-056-02: the version list has every save, and a revert goes live at once.
  it.each([
    ['a missing input', 'validateCompleteness'],
    ['a tier that is not enough', 'validateForPublish'],
  ])('refuses a version that was never live and that publish() would refuse, for %s', async (_why, check) => {
    const { sut, em, validator, staticNeedValidation } = build(buildFlow());
    em.findOne.mockImplementation((cls) => Promise.resolve(cls === FlowVersion ? buildVersion({ flowVersionId: 'never-live', publishedAt: null }) : buildFlow()));
    (check === 'validateCompleteness' ? validator.validateCompleteness : staticNeedValidation.validateForPublish).mockResolvedValue([{ code: 'X' }]);
    await expect(sut.revert(ORG, FLOW_ID, 'never-live', ACTOR)).rejects.toMatchObject({ status: 422, response: { errors: [{ code: 'X' }] } });
    expect(em.update).not.toHaveBeenCalled();
  });

  it('goes back to a version that was live, whatever is asked of a new one today', async () => {
    const { sut, em, validator } = build(buildFlow());
    em.findOne.mockImplementation((cls) => Promise.resolve(cls === FlowVersion ? buildVersion({ flowVersionId: 'was-live', publishedAt: new Date() }) : buildFlow()));
    validator.validateCompleteness.mockResolvedValue([{ code: 'X' }]);
    await expect(sut.revert(ORG, FLOW_ID, 'was-live', ACTOR)).resolves.toMatchObject({ publishedVersionId: 'was-live' });
  });

  it('repoints BOTH publishedVersionId AND draftVersionId to the target, in one Flow UPDATE', async () => {
    const flow = buildFlow({ publishedVersionId: PUB_VERSION_ID, draftVersionId: DRAFT_VERSION_ID });
    const targetVersionId = 'old-version-id';
    const targetVersion = buildVersion({ flowVersionId: targetVersionId, versionNumber: 1 });

    const { sut, em, events } = build(flow);
    em.findOne.mockImplementation((cls, _where) => {
      if (cls === FlowVersion) return Promise.resolve(targetVersion);
      return Promise.resolve(flow);
    });

    const result = await sut.revert(ORG, FLOW_ID, targetVersionId, ACTOR);

    // BUG FIX: the Flow UPDATE must set draftVersionId too, not just publishedVersionId.
    // Without the draft repoint, the editor keeps showing the old draft and a later
    // publish resurrects the pre-revert graph.
    expect(em.update).toHaveBeenCalledWith(Flow, { flowId: FLOW_ID, organizationId: ORG }, { publishedVersionId: targetVersionId, draftVersionId: targetVersionId });
    const fvUpdate = em.update.mock.calls.find((c) => c[0] === FlowVersion);
    expect(fvUpdate).toBeDefined();
    expect(fvUpdate![1]).toEqual({ flowVersionId: targetVersionId });
    expect((fvUpdate![2] as { publishedAt: unknown }).publishedAt).toBeInstanceOf(Date);
    // draft pointer IS repointed (to the reverted version)
    const flowUpdate = em.update.mock.calls.find((c) => c[0] === Flow);
    expect((flowUpdate![2] as { draftVersionId?: unknown }).draftVersionId).toBe(targetVersionId);
    expect(result.publishedVersionId).toBe(targetVersionId);
    expect(events.sendMessage).toHaveBeenCalledWith(
      'flow.reverted',
      expect.objectContaining({
        toVersionId: targetVersionId,
      }),
    );
  });

  it('after revert, the draft-version GET returns the reverted graph (draft pointer now == reverted version)', async () => {
    // The reverted version carries a distinctive graph; once draftVersionId points
    // at it, findOne()'s draftVersion relation resolves to the reverted data.
    const revertedGraph: FlowGraph = { nodes: [{ id: 'n1', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'test-component.with-secret' } }], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };
    const targetVersionId = 'old-version-id';
    const targetVersion = buildVersion({ flowVersionId: targetVersionId, versionNumber: 1, data: revertedGraph });
    const flow = buildFlow({ publishedVersionId: PUB_VERSION_ID, draftVersionId: DRAFT_VERSION_ID });

    const { sut, em, flowReadRepo } = build(flow);
    em.findOne.mockImplementation((cls) => {
      if (cls === FlowVersion) return Promise.resolve(targetVersion);
      return Promise.resolve(flow);
    });

    await sut.revert(ORG, FLOW_ID, targetVersionId, ACTOR);

    // Simulate the post-revert GET: draftVersion is now the reverted version.
    flowReadRepo.findOne.mockResolvedValueOnce(
      buildFlow({
        publishedVersionId: targetVersionId,
        draftVersionId: targetVersionId,
        draftVersion: targetVersion,
        publishedVersion: targetVersion,
      }),
    );
    const got = await sut.findOne(ORG, FLOW_ID);
    expect((got as Flow & { data?: FlowGraph }).data).toEqual(revertedGraph);
  });

  it('a publish right after revert is idempotent (does NOT resurrect the pre-revert graph)', async () => {
    // Post-revert, draft == published == reverted version. publish() must take the
    // idempotent path (no Flow UPDATE, no flow.published event) so the old graph
    // cannot be re-published.
    const targetVersionId = 'old-version-id';
    const postRevertFlow = buildFlow({ publishedVersionId: targetVersionId, draftVersionId: targetVersionId });
    const { sut, em, events } = build(postRevertFlow);
    em.findOne.mockImplementation((cls) => {
      if (cls === FlowVersion) return Promise.resolve(buildVersion({ flowVersionId: targetVersionId, versionNumber: 1 }));
      return Promise.resolve(postRevertFlow);
    });

    const result = await sut.publish(ORG, FLOW_ID, ACTOR);

    // Idempotent path: no Flow row UPDATE, no flow.published event.
    expect(em.update).not.toHaveBeenCalled();
    expect(events.sendMessage).not.toHaveBeenCalledWith('flow.published', expect.anything());
    expect(result.publishedVersionId).toBe(targetVersionId);
  });

  it('scopes EVERY FlowVersion lookup during revert by organizationId', async () => {
    const flow = buildFlow({ publishedVersionId: PUB_VERSION_ID, draftVersionId: DRAFT_VERSION_ID });
    const targetVersionId = 'old-version-id';
    const { sut, em } = build(flow);
    em.findOne.mockImplementation((cls) => {
      if (cls === FlowVersion) return Promise.resolve(buildVersion({ flowVersionId: targetVersionId, versionNumber: 1 }));
      return Promise.resolve(flow);
    });

    await sut.revert(ORG, FLOW_ID, targetVersionId, ACTOR);

    const versionLookups = em.findOne.mock.calls.filter(([cls]) => cls === FlowVersion);
    expect(versionLookups.length).toBeGreaterThan(0);
    for (const [, opts] of versionLookups) {
      expect(opts?.where).toMatchObject({ organizationId: ORG });
    }
  });

  it('throws NotFoundException for an unknown versionId', async () => {
    const flow = buildFlow();
    const { sut, em } = build(flow);
    em.findOne.mockImplementation((cls) => {
      if (cls === FlowVersion) return Promise.resolve(null);
      return Promise.resolve(flow);
    });

    await expect(sut.revert(ORG, FLOW_ID, 'unknown-version', ACTOR)).rejects.toBeInstanceOf(NotFoundException);
  });

  // ---------------------------------------------------------------------------
  // SVC-BUG-003 — Trigger rows must reconcile against the reverted graph
  // ---------------------------------------------------------------------------

  it('SVC-BUG-003: reconciles Trigger rows against the reverted graph via triggerSync.rebuildForFlow (mirrors update())', async () => {
    const flow = buildFlow({ publishedVersionId: PUB_VERSION_ID, draftVersionId: DRAFT_VERSION_ID });
    const targetVersionId = 'old-version-id';
    const revertedGraph: FlowGraph = { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };
    const targetVersion = buildVersion({ flowVersionId: targetVersionId, versionNumber: 1, data: revertedGraph });

    const { sut, em, triggerSync } = build(flow);
    em.findOne.mockImplementation((cls) => {
      if (cls === FlowVersion) return Promise.resolve(targetVersion);
      return Promise.resolve(flow);
    });

    await sut.revert(ORG, FLOW_ID, targetVersionId, ACTOR);

    expect(triggerSync.rebuildForFlow).toHaveBeenCalledWith(expect.anything(), expect.anything(), ORG, FLOW_ID, revertedGraph, ACTOR, { isFirstPublish: false });
  });

  it.each(['publish', 'revert'] as const)('the first %s says so to the triggers (svc-115-07)', async (action) => {
    const flow = buildFlow({ publishedVersionId: null, draftVersionId: DRAFT_VERSION_ID });
    const { sut, em, triggerSync } = build(flow);
    const version = buildVersion({ flowVersionId: DRAFT_VERSION_ID });
    em.findOne.mockImplementation((cls) => Promise.resolve(cls === FlowVersion ? version : flow));
    await (action === 'publish' ? sut.publish(ORG, FLOW_ID, ACTOR) : sut.revert(ORG, FLOW_ID, DRAFT_VERSION_ID, ACTOR));
    expect(triggerSync.rebuildForFlow).toHaveBeenCalledWith(expect.anything(), expect.anything(), ORG, FLOW_ID, version.data, ACTOR, { isFirstPublish: true });
  });

  it('refuses a version with a schedule that cannot run, like publish (svc-924-05)', async () => {
    const flow = buildFlow({ publishedVersionId: PUB_VERSION_ID, draftVersionId: DRAFT_VERSION_ID });
    const { sut, em, triggerSync, events } = build(flow);
    em.findOne.mockImplementation((cls) => Promise.resolve(cls === FlowVersion ? buildVersion({ flowVersionId: 'old-version-id' }) : flow));
    triggerSync.rebuildForFlow.mockResolvedValue({ secrets: [], events: [], invalidSchedules: [{ vertexId: 'v1', message: 'too often' }], switchedOff: [] });
    await expect(sut.revert(ORG, FLOW_ID, 'old-version-id', ACTOR)).rejects.toMatchObject({ status: 422, response: { errors: [{ code: 'INVALID_SCHEDULE', nodeId: 'v1', message: 'too often' }] } });
    expect(events.sendMessage).not.toHaveBeenCalled();
  });

  it('SVC-BUG-003: threads triggerSecrets from rebuildForFlow into the revert result (one-time reveal, mirrors update())', async () => {
    const flow = buildFlow({ publishedVersionId: PUB_VERSION_ID, draftVersionId: DRAFT_VERSION_ID });
    const targetVersionId = 'old-version-id';
    const targetVersion = buildVersion({ flowVersionId: targetVersionId, versionNumber: 1 });

    const { sut, em, triggerSync } = build(flow);
    em.findOne.mockImplementation((cls) => {
      if (cls === FlowVersion) return Promise.resolve(targetVersion);
      return Promise.resolve(flow);
    });
    triggerSync.rebuildForFlow.mockResolvedValue({ secrets: [{ vertexId: 'v1', signingSecret: 'whsec_reveal_once' }], events: [], invalidSchedules: [], switchedOff: [] });

    const result = await sut.revert(ORG, FLOW_ID, targetVersionId, ACTOR);

    expect(result.triggerSecrets).toEqual([{ vertexId: 'v1', signingSecret: 'whsec_reveal_once' }]);
  });

  it('SVC-BUG-003: revert result carries an empty triggerSecrets array when no new trigger rows are introduced', async () => {
    const flow = buildFlow({ publishedVersionId: PUB_VERSION_ID, draftVersionId: DRAFT_VERSION_ID });
    const targetVersionId = 'old-version-id';
    const targetVersion = buildVersion({ flowVersionId: targetVersionId, versionNumber: 1 });

    const { sut, em } = build(flow);
    em.findOne.mockImplementation((cls) => {
      if (cls === FlowVersion) return Promise.resolve(targetVersion);
      return Promise.resolve(flow);
    });

    const result = await sut.revert(ORG, FLOW_ID, targetVersionId, ACTOR);

    expect(result.triggerSecrets).toEqual([]);
  });
});

// ─── Existing tests (disable / enable / listForOrg) ──────────────────────────

describe('FlowService.disable', () => {
  it('flips isActive to false and emits flow.disabled', async () => {
    const activeFlow = buildFlow({ isActive: true });
    const disabledFlow = buildFlow({ isActive: false });
    const { dataSource, em } = makeDataSource(activeFlow);
    em.findOne.mockResolvedValue(activeFlow);
    em.save.mockResolvedValue(disabledFlow);
    const flowReadRepo = { findOne: jest.fn().mockResolvedValue(activeFlow), find: jest.fn(), findBy: jest.fn() };
    const validator = { validate: jest.fn().mockResolvedValue([]) };
    const events = { sendMessage: jest.fn().mockResolvedValue(undefined) };
    const flowVersionService = { lastStoredSteps: jest.fn().mockResolvedValue([]), createNewVersion: jest.fn() };
    const triggerSyncStub = { rebuildForFlow: jest.fn().mockResolvedValue({ secrets: [], events: [], invalidSchedules: [], switchedOff: [] }) };
    const sut = new FlowService(
      flowReadRepo as unknown as Repository<Flow>,
      {} as unknown as Repository<FlowVersion>,
      dataSource,
      validator as unknown as FlowGraphValidator,
      events as unknown as KFEventEmitterV2,
      flowVersionService as unknown as FlowVersionService,
      mockArtifactValidation,
      triggerSyncStub as unknown as TriggerSyncService,
      { validateForPublish: jest.fn().mockResolvedValue([]) },
      secretRefsWith(dataSource),
    );

    const result = await sut.disable(ORG, FLOW_ID, ACTOR);

    expect(result.isActive).toBe(false);
    expect(events.sendMessage).toHaveBeenCalledWith('flow.disabled', expect.objectContaining({ flowId: FLOW_ID }));
  });

  it('is idempotent on already-disabled flow', async () => {
    const disabledFlow = buildFlow({ isActive: false });
    const { dataSource, em } = makeDataSource(disabledFlow);
    em.findOne.mockResolvedValue(disabledFlow);
    const flowReadRepo = { findOne: jest.fn().mockResolvedValue(disabledFlow), find: jest.fn(), findBy: jest.fn() };
    const validator = { validate: jest.fn().mockResolvedValue([]) };
    const events = { sendMessage: jest.fn().mockResolvedValue(undefined) };
    const flowVersionService = { lastStoredSteps: jest.fn().mockResolvedValue([]), createNewVersion: jest.fn() };
    const triggerSyncStub = { rebuildForFlow: jest.fn().mockResolvedValue({ secrets: [], events: [], invalidSchedules: [], switchedOff: [] }) };
    const sut = new FlowService(
      flowReadRepo as unknown as Repository<Flow>,
      {} as unknown as Repository<FlowVersion>,
      dataSource,
      validator as unknown as FlowGraphValidator,
      events as unknown as KFEventEmitterV2,
      flowVersionService as unknown as FlowVersionService,
      mockArtifactValidation,
      triggerSyncStub as unknown as TriggerSyncService,
      { validateForPublish: jest.fn().mockResolvedValue([]) },
      secretRefsWith(dataSource),
    );

    const result = await sut.disable(ORG, FLOW_ID, ACTOR);

    expect(result.isActive).toBe(false);
    expect(events.sendMessage).not.toHaveBeenCalledWith('flow.disabled', expect.anything());
  });
});

describe('FlowService.enable', () => {
  it('flips isActive to true and emits flow.enabled', async () => {
    const disabledFlow = buildFlow({ isActive: false });
    const enabledFlow = buildFlow({ isActive: true });
    const { dataSource, em } = makeDataSource(disabledFlow);
    em.findOne.mockResolvedValue(disabledFlow);
    em.save.mockResolvedValue(enabledFlow);
    const flowReadRepo = { findOne: jest.fn().mockResolvedValue(disabledFlow), find: jest.fn(), findBy: jest.fn() };
    const validator = { validate: jest.fn().mockResolvedValue([]) };
    const events = { sendMessage: jest.fn().mockResolvedValue(undefined) };
    const flowVersionService = { lastStoredSteps: jest.fn().mockResolvedValue([]), createNewVersion: jest.fn() };
    const triggerSyncStub = { rebuildForFlow: jest.fn().mockResolvedValue({ secrets: [], events: [], invalidSchedules: [], switchedOff: [] }) };
    const sut = new FlowService(
      flowReadRepo as unknown as Repository<Flow>,
      {} as unknown as Repository<FlowVersion>,
      dataSource,
      validator as unknown as FlowGraphValidator,
      events as unknown as KFEventEmitterV2,
      flowVersionService as unknown as FlowVersionService,
      mockArtifactValidation,
      triggerSyncStub as unknown as TriggerSyncService,
      { validateForPublish: jest.fn().mockResolvedValue([]) },
      secretRefsWith(dataSource),
    );

    const result = await sut.enable(ORG, FLOW_ID, ACTOR);

    expect(result.isActive).toBe(true);
    expect(events.sendMessage).toHaveBeenCalledWith('flow.enabled', expect.objectContaining({ flowId: FLOW_ID }));
  });
});

// ─── FlowService flowFailureContact ──────────────────────────────────────────

describe('FlowService flowFailureContact', () => {
  it('persists flowFailureContact value on create', async () => {
    const flow = buildFlow({ flowFailureContact: 'owner@acme.com' });
    const { sut, em } = build(flow);

    const dto: CreateFlowDTO = { name: 'Test', flowFailureContact: 'owner@acme.com' };
    await sut.create(ORG, dto, ACTOR, true);

    expect(em.save).toHaveBeenCalledWith(Flow, expect.objectContaining({ flowFailureContact: 'owner@acme.com' }));
  });

  it('defaults flowFailureContact to null when omitted on create', async () => {
    const flow = buildFlow({ flowFailureContact: null });
    const { sut, em } = build(flow);

    await sut.create(ORG, { name: 'Test' }, ACTOR, true);

    expect(em.save).toHaveBeenCalledWith(Flow, expect.objectContaining({ flowFailureContact: null }));
  });

  it('updates flowFailureContact value via scalar patch', async () => {
    const flow = buildFlow({ flowFailureContact: null });
    const { sut, em } = build(flow);

    await sut.update(ORG, FLOW_ID, { flowFailureContact: 'new@acme.com' }, ACTOR);

    const savedFlow = em.save.mock.calls[0][1] as Partial<Flow>;
    expect(savedFlow.flowFailureContact).toBe('new@acme.com');
  });

  it('clears flowFailureContact when patch sends null', async () => {
    const flow = buildFlow({ flowFailureContact: 'old@acme.com' });
    const { sut, em } = build(flow);

    await sut.update(ORG, FLOW_ID, { flowFailureContact: null }, ACTOR);

    const savedFlow = em.save.mock.calls[0][1] as Partial<Flow>;
    expect(savedFlow.flowFailureContact).toBeNull();
  });

  it('leaves flowFailureContact unchanged when patch omits the field', async () => {
    const flow = buildFlow({ flowFailureContact: 'keep@acme.com' });
    const { sut, em } = build(flow);

    await sut.update(ORG, FLOW_ID, { name: 'Renamed' }, ACTOR);

    const savedFlow = em.save.mock.calls[0][1] as Partial<Flow>;
    expect(savedFlow.flowFailureContact).toBe('keep@acme.com');
  });
});

// ─── FlowService autoDiagnose fields (AUTODIAG T8 gap) ────────────────────────

describe('FlowService autoDiagnose fields', () => {
  it('updates autoDiagnoseEnabled via scalar patch', async () => {
    const flow = buildFlow({ autoDiagnoseEnabled: false });
    const { sut, em } = build(flow);

    await sut.update(ORG, FLOW_ID, { autoDiagnoseEnabled: true }, ACTOR);

    const savedFlow = em.save.mock.calls[0][1] as Partial<Flow>;
    expect(savedFlow.autoDiagnoseEnabled).toBe(true);
  });

  it('updates autoDiagnoseCooldownHours via scalar patch', async () => {
    const flow = buildFlow({ autoDiagnoseCooldownHours: 1 });
    const { sut, em } = build(flow);

    await sut.update(ORG, FLOW_ID, { autoDiagnoseCooldownHours: 24 }, ACTOR);

    const savedFlow = em.save.mock.calls[0][1] as Partial<Flow>;
    expect(savedFlow.autoDiagnoseCooldownHours).toBe(24);
  });

  it('leaves autoDiagnoseEnabled and autoDiagnoseCooldownHours unchanged when patch omits both', async () => {
    const flow = buildFlow({ autoDiagnoseEnabled: true, autoDiagnoseCooldownHours: 6 });
    const { sut, em } = build(flow);

    await sut.update(ORG, FLOW_ID, { name: 'Renamed' }, ACTOR);

    const savedFlow = em.save.mock.calls[0][1] as Partial<Flow>;
    expect(savedFlow.autoDiagnoseEnabled).toBe(true);
    expect(savedFlow.autoDiagnoseCooldownHours).toBe(6);
  });
});

describe('FlowService.listForOrg', () => {
  // What the database makes of the drafts is in flow.service.roulette.int-spec.ts.
  it('returns slim row metadata and never loads a graph (svc-058-06)', async () => {
    const flowA = buildFlow({ flowId: 'flow-a', name: 'A', description: null });
    const flowB = buildFlow({ flowId: 'flow-b', name: 'B', description: 'desc', draftVersionId: null });
    const { sut, owningOrgQb, versionRead } = build(flowA);
    const updatedText = '2024-01-02T00:00:00.000000Z';
    owningOrgQb.getRawAndEntities.mockResolvedValue({
      entities: [flowA, flowB],
      raw: [
        { updatedText, componentIds: ['http.request', 'slack.postMessage'] },
        { updatedText, componentIds: null },
      ],
    });

    const { items, nextCursor } = await sut.listForOrg(ORG);

    expect(owningOrgQb.where).toHaveBeenCalledWith('f.organizationId = :organizationId', { organizationId: ORG });
    expect(owningOrgQb.orderBy).toHaveBeenCalledWith('f."updatedDate"', 'DESC');
    expect(owningOrgQb.addOrderBy).toHaveBeenCalledWith('f."flowId"', 'DESC');
    expect(versionRead.find).not.toHaveBeenCalled();
    expect(nextCursor).toBeNull();
    expect(items.map((r) => [r.name, r.description, r.componentIds])).toEqual([
      ['A', null, ['http.request', 'slack.postMessage']],
      ['B', 'desc', []],
    ]);
    expect(items[0].isActive).toBe(true);
    expect('data' in items[0]).toBe(false);
  });
});

// ─── FlowService.update — triggerSecrets envelope ────────────────────────────

describe('FlowService.update — triggerSecrets', () => {
  it('returns triggerSecrets reported by TriggerSyncService for graph saves', async () => {
    const flow = buildFlow();
    const { sut, triggerSync } = build(flow);
    const secret = 'a'.repeat(64);
    triggerSync.rebuildForFlow.mockResolvedValueOnce({ secrets: [{ vertexId: 'wh1', signingSecret: secret }], events: [] });

    const graph: FlowGraph = {
      nodes: [{ id: 'wh1', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'generic.webhook_trigger' } }] as FlowGraph['nodes'],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const result = await sut.update(ORG, FLOW_ID, { data: graph }, ACTOR);
    expect(result.flow.flowId).toBe(FLOW_ID);
    expect(result.triggerSecrets).toEqual([{ vertexId: 'wh1', signingSecret: secret }]);
  });

  it('returns empty triggerSecrets for metadata-only patch', async () => {
    const flow = buildFlow();
    const { sut, triggerSync } = build(flow);

    const result = await sut.update(ORG, FLOW_ID, { name: 'renamed' }, ACTOR);
    expect(result.triggerSecrets).toEqual([]);
    expect(triggerSync.rebuildForFlow).not.toHaveBeenCalled();
  });

  it('returns empty triggerSecrets when TriggerSyncService reports no new vertices', async () => {
    const flow = buildFlow();
    const { sut, triggerSync } = build(flow);
    triggerSync.rebuildForFlow.mockResolvedValueOnce({ secrets: [], events: [] });

    const graph: FlowGraph = {
      nodes: [{ id: 'wh1', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'generic.webhook_trigger' } }] as FlowGraph['nodes'],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const result = await sut.update(ORG, FLOW_ID, { data: graph }, ACTOR);
    expect(result.triggerSecrets).toEqual([]);
    expect(triggerSync.rebuildForFlow).toHaveBeenCalledTimes(1);
  });
});

// ─── FlowService.getOwningOrgId ───────────────────────────────────────────────

describe('FlowService.getOwningOrgId', () => {
  it('returns the organizationId for an existing flow', async () => {
    const flow = buildFlow({ flowId: FLOW_ID, organizationId: ORG });
    const { sut } = build(flow);
    const result = await sut.getOwningOrgId(FLOW_ID);
    expect(result).toBe(ORG);
  });

  it('returns null when the flow does not exist', async () => {
    const flow = buildFlow();
    const { sut, owningOrgQb } = build(flow);
    owningOrgQb.getRawOne.mockResolvedValueOnce(undefined);
    const result = await sut.getOwningOrgId('nonexistent-id');
    expect(result).toBeNull();
  });

  it('marks the cross-org resolve with the @cross-org comment (opts out of the MissingOrgFilter guard)', async () => {
    const flow = buildFlow();
    const { sut, owningOrgQb } = build(flow);
    await sut.getOwningOrgId(FLOW_ID);
    expect(owningOrgQb.comment).toHaveBeenCalledWith('@cross-org: resolving org from flowId');
  });
});

// ─── FlowService.deleteFlow ───────────────────────────────────────────────────

describe('FlowService.deleteFlow', () => {
  it('sets deletedDate and deletedByUserId then emits flow.deleted', async () => {
    const { dataSource, em } = makeDeleteDataSource(1);
    const events = { sendMessage: jest.fn().mockResolvedValue(undefined), emit: jest.fn().mockReturnValue(true) };
    const flowReadRepo = { findOne: jest.fn(), find: jest.fn(), findBy: jest.fn() };
    const validator = { validate: jest.fn(), validateStructure: jest.fn(), validateCompleteness: jest.fn(), sanitizeForTemplate: jest.fn() };
    const flowVersionService = { lastStoredSteps: jest.fn().mockResolvedValue([]), createNewVersion: jest.fn() };
    const triggerSync = { rebuildForFlow: jest.fn().mockResolvedValue({ secrets: [], events: [], invalidSchedules: [], switchedOff: [] }) };
    const sut = new FlowService(
      flowReadRepo as unknown as Repository<Flow>,
      {} as unknown as Repository<FlowVersion>,
      dataSource,
      validator as unknown as FlowGraphValidator,
      events as unknown as KFEventEmitterV2,
      flowVersionService as unknown as FlowVersionService,
      mockArtifactValidation,
      triggerSync as unknown as TriggerSyncService,
      { validateForPublish: jest.fn().mockResolvedValue([]) },
      secretRefsWith(dataSource),
    );

    await sut.deleteFlow(ORG, FLOW_ID, ACTOR);

    expect(events.sendMessage).toHaveBeenCalledWith(
      'flow.deleted',
      expect.objectContaining({
        flowId: FLOW_ID,
        organizationId: ORG,
        deletedByUserId: ACTOR,
      }),
    );
    // In the transaction of the deletion, or a server that stops leaves them waiting (svc-924-01).
    expect(em.query).toHaveBeenCalledWith(expect.stringContaining(`"status" = 'CANCELLED'`), [FLOW_ID, ORG]);
  });

  it('throws NotFoundException when no row is affected (already deleted or not found)', async () => {
    const { dataSource } = makeDeleteDataSource(0);
    const events = { sendMessage: jest.fn(), emit: jest.fn() };
    const flowReadRepo = { findOne: jest.fn(), find: jest.fn(), findBy: jest.fn() };
    const validator = {};
    const flowVersionService = {};
    const triggerSync = { rebuildForFlow: jest.fn().mockResolvedValue({ secrets: [], events: [], invalidSchedules: [], switchedOff: [] }) };
    const sut = new FlowService(
      flowReadRepo as unknown as Repository<Flow>,
      {} as unknown as Repository<FlowVersion>,
      dataSource,
      validator as unknown as FlowGraphValidator,
      events as unknown as KFEventEmitterV2,
      flowVersionService as unknown as FlowVersionService,
      mockArtifactValidation,
      triggerSync as unknown as TriggerSyncService,
      { validateForPublish: jest.fn().mockResolvedValue([]) },
      secretRefsWith(dataSource),
    );

    await expect(sut.deleteFlow(ORG, FLOW_ID, ACTOR)).rejects.toBeInstanceOf(NotFoundException);
    expect(events.sendMessage).not.toHaveBeenCalledWith('flow.deleted', expect.anything());
  });

  it('throws NotFoundException on a second call (idempotent from caller POV)', async () => {
    // First call succeeds (1 affected), second call fails (0 affected)
    const qb = {
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      execute: jest.fn().mockResolvedValueOnce({ affected: 1 }).mockResolvedValueOnce({ affected: 0 }),
    };
    const { dataSource, em } = makeDataSource(buildFlow());
    (em as unknown as { createQueryBuilder: jest.Mock }).createQueryBuilder.mockReturnValue(qb);

    const events = { sendMessage: jest.fn().mockResolvedValue(undefined), emit: jest.fn() };
    const flowReadRepo = { findOne: jest.fn(), find: jest.fn(), findBy: jest.fn() };
    const validator = {};
    const flowVersionService = {};
    const triggerSync = { rebuildForFlow: jest.fn().mockResolvedValue({ secrets: [], events: [], invalidSchedules: [], switchedOff: [] }) };
    const sut = new FlowService(
      flowReadRepo as unknown as Repository<Flow>,
      {} as unknown as Repository<FlowVersion>,
      dataSource,
      validator as unknown as FlowGraphValidator,
      events as unknown as KFEventEmitterV2,
      flowVersionService as unknown as FlowVersionService,
      mockArtifactValidation,
      triggerSync as unknown as TriggerSyncService,
      { validateForPublish: jest.fn().mockResolvedValue([]) },
      secretRefsWith(dataSource),
    );

    await sut.deleteFlow(ORG, FLOW_ID, ACTOR);
    await expect(sut.deleteFlow(ORG, FLOW_ID, ACTOR)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('throws NotFoundException when cross-org (0 affected because WHERE includes orgId)', async () => {
    const { dataSource } = makeDeleteDataSource(0);
    const events = { sendMessage: jest.fn(), emit: jest.fn() };
    const flowReadRepo = { findOne: jest.fn(), find: jest.fn(), findBy: jest.fn() };
    const validator = {};
    const flowVersionService = {};
    const triggerSync = { rebuildForFlow: jest.fn().mockResolvedValue({ secrets: [], events: [], invalidSchedules: [], switchedOff: [] }) };
    const sut = new FlowService(
      flowReadRepo as unknown as Repository<Flow>,
      {} as unknown as Repository<FlowVersion>,
      dataSource,
      validator as unknown as FlowGraphValidator,
      events as unknown as KFEventEmitterV2,
      flowVersionService as unknown as FlowVersionService,
      mockArtifactValidation,
      triggerSync as unknown as TriggerSyncService,
      { validateForPublish: jest.fn().mockResolvedValue([]) },
      secretRefsWith(dataSource),
    );

    const OTHER_ORG = '12345678-1234-1234-1234-123456789012';
    await expect(sut.deleteFlow(OTHER_ORG, FLOW_ID, ACTOR)).rejects.toBeInstanceOf(NotFoundException);
  });
});

// ─── Read filter: deletedDate @DeleteDateColumn auto-filter on every read path (N3) ───

describe('read paths rely on the deletedDate auto-filter (N3)', () => {
  it('findOne relies on the deletedDate auto-filter (N3)', async () => {
    const flow = buildFlow();
    const { sut, flowReadRepo } = build(flow);

    await sut.findOne(ORG, FLOW_ID);

    const findOneArg = (flowReadRepo.findOne.mock.calls as Array<[{ where?: Record<string, unknown> }]>)[0][0];
    expect(findOneArg.where).not.toHaveProperty('deletedAt');
  });

  it('listForOrg relies on the deletedDate auto-filter (N3) and never opts into soft-deleted rows', async () => {
    // roulette-F4: listForOrg reads via a QueryBuilder. TypeORM applies the
    // @DeleteDateColumn soft-delete filter automatically on a QB unless
    // .withDeleted() is called — assert we never call it, and never add a manual
    // deletedDate predicate, so the auto-filter holds.
    const flow = buildFlow();
    const { sut, owningOrgQb } = build(flow);

    await sut.listForOrg(ORG);

    expect((owningOrgQb as Record<string, unknown>).withDeleted).toBeUndefined();
    // The only where/andWhere predicates are the org scope + (when a cursor is
    // supplied) the keyset tuple — never a deletedDate/deletedAt clause.
    const whereClauses = [owningOrgQb.where, owningOrgQb.andWhere].flatMap((m) => (m.mock.calls as unknown[][]).map((c) => String(c[0])));
    for (const clause of whereClauses) {
      expect(clause).not.toMatch(/deleted/i);
    }
  });

  it('getOwningOrgId relies on the deletedDate auto-filter (N3) and never opts into soft-deleted rows', async () => {
    // getOwningOrgId reads via a QueryBuilder so it can carry the @cross-org comment.
    // TypeORM applies the @DeleteDateColumn soft-delete filter automatically on a QB
    // unless .withDeleted() is called — assert we never call it, so the auto-filter holds.
    const flow = buildFlow();
    const { sut, owningOrgQb } = build(flow);

    await sut.getOwningOrgId(FLOW_ID);

    expect((owningOrgQb as Record<string, unknown>).withDeleted).toBeUndefined();
    expect(owningOrgQb.where).toHaveBeenCalledWith('f.flowId = :flowId', { flowId: FLOW_ID });
  });

  it('update (em.findOne) relies on the deletedDate auto-filter (N3)', async () => {
    const flow = buildFlow();
    const { sut, em } = build(flow);

    await sut.update(ORG, FLOW_ID, { name: 'renamed' }, ACTOR);

    {
      const arg = em.findOne.mock.calls.find((c) => c[0] === Flow);
      expect(arg).toBeDefined();
      expect(arg![1]?.where).not.toHaveProperty('deletedAt');
    }
  });

  it('disable (em.findOne) relies on the deletedDate auto-filter (N3)', async () => {
    const activeFlow = buildFlow({ isActive: true });
    const { dataSource, em } = makeDataSource(activeFlow);
    em.findOne.mockResolvedValue(activeFlow);
    em.save.mockResolvedValue(buildFlow({ isActive: false }));
    const flowReadRepo = { findOne: jest.fn(), find: jest.fn(), findBy: jest.fn() };
    const events = { sendMessage: jest.fn().mockResolvedValue(undefined), emit: jest.fn() };
    const flowVersionService = { lastStoredSteps: jest.fn().mockResolvedValue([]), createNewVersion: jest.fn() };
    const triggerSync = { rebuildForFlow: jest.fn().mockResolvedValue({ secrets: [], events: [], invalidSchedules: [], switchedOff: [] }) };
    const sut = new FlowService(
      flowReadRepo as unknown as Repository<Flow>,
      {} as unknown as Repository<FlowVersion>,
      dataSource,
      { validate: jest.fn() } as unknown as FlowGraphValidator,
      events as unknown as KFEventEmitterV2,
      flowVersionService as unknown as FlowVersionService,
      mockArtifactValidation,
      triggerSync as unknown as TriggerSyncService,
      { validateForPublish: jest.fn().mockResolvedValue([]) },
      secretRefsWith(dataSource),
    );

    await sut.disable(ORG, FLOW_ID, ACTOR);

    {
      const arg = em.findOne.mock.calls.find((c) => c[0] === Flow);
      expect(arg).toBeDefined();
      expect(arg![1]?.where).not.toHaveProperty('deletedAt');
    }
  });

  it('enable (em.findOne) relies on the deletedDate auto-filter (N3)', async () => {
    const disabledFlow = buildFlow({ isActive: false });
    const { dataSource, em } = makeDataSource(disabledFlow);
    em.findOne.mockResolvedValue(disabledFlow);
    em.save.mockResolvedValue(buildFlow({ isActive: true }));
    const flowReadRepo = { findOne: jest.fn(), find: jest.fn(), findBy: jest.fn() };
    const events = { sendMessage: jest.fn().mockResolvedValue(undefined), emit: jest.fn() };
    const flowVersionService = { lastStoredSteps: jest.fn().mockResolvedValue([]), createNewVersion: jest.fn() };
    const triggerSync = { rebuildForFlow: jest.fn().mockResolvedValue({ secrets: [], events: [], invalidSchedules: [], switchedOff: [] }) };
    const sut = new FlowService(
      flowReadRepo as unknown as Repository<Flow>,
      {} as unknown as Repository<FlowVersion>,
      dataSource,
      { validate: jest.fn() } as unknown as FlowGraphValidator,
      events as unknown as KFEventEmitterV2,
      flowVersionService as unknown as FlowVersionService,
      mockArtifactValidation,
      triggerSync as unknown as TriggerSyncService,
      { validateForPublish: jest.fn().mockResolvedValue([]) },
      secretRefsWith(dataSource),
    );

    await sut.enable(ORG, FLOW_ID, ACTOR);

    {
      const arg = em.findOne.mock.calls.find((c) => c[0] === Flow);
      expect(arg).toBeDefined();
      expect(arg![1]?.where).not.toHaveProperty('deletedAt');
    }
  });
});

// ─── FlowService.getVersionInterface ─────────────────────────────────────────

describe('getVersionInterface', () => {
  it('returns the published version interface', async () => {
    const flow = buildFlow({ publishedVersionId: PUB_VERSION_ID });
    const { sut, flowReadRepo, versionRead } = build(flow);
    flowReadRepo.findOne.mockResolvedValue(flow);
    versionRead.findOne.mockResolvedValue(
      buildVersion({
        flowVersionId: PUB_VERSION_ID,
        flowInterface: { inputs: [], outputs: [], hash: 'h', callable: true },
      }),
    );

    const r = await sut.getVersionInterface(ORG, FLOW_ID);

    expect(r.callable).toBe(true);
  });

  it('throws 422 when not callable', async () => {
    const flow = buildFlow({ publishedVersionId: PUB_VERSION_ID });
    const { sut, flowReadRepo, versionRead } = build(flow);
    flowReadRepo.findOne.mockResolvedValue(flow);
    versionRead.findOne.mockResolvedValue(
      buildVersion({
        flowVersionId: PUB_VERSION_ID,
        flowInterface: { inputs: [], outputs: [], hash: 'h', callable: false },
      }),
    );

    await expect(sut.getVersionInterface(ORG, FLOW_ID)).rejects.toMatchObject({ status: 422, response: { code: 'FLOW_NOT_CALLABLE' } });
  });

  it('throws 404 cross-org / not found', async () => {
    const { sut, flowReadRepo } = build(buildFlow());
    flowReadRepo.findOne.mockResolvedValue(null);

    await expect(sut.getVersionInterface(ORG, FLOW_ID)).rejects.toThrow();
  });

  // FLOWIO-TYPES (reader-side): legacy rows stamped before the normalizer carry
  // lowercase/alias types. The READ path canonicalizes them as a projection —
  // never mutating, never persisting, never throwing on unmappable stored data.
  describe('legacy field-type normalization (FLOWIO-TYPES)', () => {
    function withInterface(iface: unknown) {
      const flow = buildFlow({ publishedVersionId: PUB_VERSION_ID });
      const { sut, flowReadRepo, versionRead } = build(flow);
      flowReadRepo.findOne.mockResolvedValue(flow);
      versionRead.findOne.mockResolvedValue(buildVersion({ flowVersionId: PUB_VERSION_ID, flowInterface: iface as FlowVersion['flowInterface'] }));
      return sut;
    }

    it('normalizes a legacy lowercase "string" input and "json" output to STRING / OBJECT', async () => {
      const sut = withInterface({
        inputs: [{ name: 'associateOid', type: 'string', required: true }],
        outputs: [{ name: 'payload', type: 'json', required: false }],
        hash: 'legacy-hash',
        callable: true,
      });

      const r = await sut.getVersionInterface(ORG, FLOW_ID);

      expect(r.inputs[0].type).toBe(FlowIoTypeENUM.STRING);
      expect(r.outputs[0].type).toBe(FlowIoTypeENUM.OBJECT);
      // projection only — the stored hash is passed through untouched
      expect(r.hash).toBe('legacy-hash');
    });

    it('preserves the rest of each field (name/required/description/default/enumValues)', async () => {
      const sut = withInterface({
        inputs: [{ name: 'mode', type: 'enum', required: true, description: 'run mode', default: 'fast', enumValues: ['fast', 'slow'] }],
        outputs: [],
        hash: 'h',
        callable: true,
      });

      const r = await sut.getVersionInterface(ORG, FLOW_ID);

      expect(r.inputs[0]).toEqual({ name: 'mode', type: FlowIoTypeENUM.ENUM, required: true, description: 'run mode', default: 'fast', enumValues: ['fast', 'slow'] });
    });

    it('passes an unmappable legacy type through verbatim without throwing (reads never 500 on bad stored data)', async () => {
      const sut = withInterface({
        inputs: [
          { name: 'x', type: 'banana', required: true },
          { name: 'y', type: 'text', required: false },
        ],
        outputs: [],
        hash: 'h',
        callable: true,
      });

      const r = await sut.getVersionInterface(ORG, FLOW_ID);

      expect(r.inputs[0].type).toBe('banana');
      // an unmappable neighbour does not stop the mappable ones
      expect(r.inputs[1].type).toBe(FlowIoTypeENUM.STRING);
    });

    it('leaves an already-canonical interface unchanged', async () => {
      const inputs = [{ name: 'a', type: FlowIoTypeENUM.STRING, required: true }];
      const outputs = [{ name: 'b', type: FlowIoTypeENUM.NUMBER, required: false }];
      const sut = withInterface({ inputs, outputs, hash: 'h', callable: true });

      const r = await sut.getVersionInterface(ORG, FLOW_ID);

      expect(r.inputs).toEqual(inputs);
      expect(r.outputs).toEqual(outputs);
      // untouched entries are returned by identity — no gratuitous object churn
      expect(r.inputs[0]).toBe(inputs[0]);
    });

    it('does not mutate or persist the stored interface object', async () => {
      const stored = { inputs: [{ name: 'a', type: 'string', required: true }], outputs: [], hash: 'h', callable: true };
      const sut = withInterface(stored);

      await sut.getVersionInterface(ORG, FLOW_ID);

      expect(stored.inputs[0].type).toBe('string');
    });
  });
});

// ─── FlowService.collectReadiness ────────────────────────────────────────────

describe('FlowService.collectReadiness', () => {
  it('delegates to the validator on the read replica and returns its errors without throwing', async () => {
    const { sut, validator, flowReadRepo } = build(buildFlow());
    const MANAGER = { __isManager: true } as unknown as EntityManager;
    (flowReadRepo as unknown as { manager: EntityManager }).manager = MANAGER;
    const errors = [{ code: 'MISSING_REQUIRED_INPUT', nodeId: 'n1', inputName: 'channel' }];
    validator.validate.mockResolvedValueOnce(errors);

    const graph = { nodes: [], edges: [] } as unknown as FlowGraph;
    const result = await sut.collectReadiness(ORG, graph);

    expect(validator.validate).toHaveBeenCalledWith(graph, ORG, MANAGER);
    expect(result).toEqual(errors);
  });

  it('says that a tier cannot be used, as publishing does', async () => {
    const { sut, flowReadRepo, staticNeedValidation } = build(buildFlow());
    const MANAGER = { __isManager: true } as unknown as EntityManager;
    (flowReadRepo as unknown as { manager: EntityManager }).manager = MANAGER;
    const error = { code: 'TIER_NOT_AVAILABLE' as const, nodeId: 'llm-1', tierKey: 'FOCUS', tierVersion: null, message: 'not published' };
    staticNeedValidation.validateForPublish.mockResolvedValueOnce([error]);
    const graph = { nodes: [], edges: [] } as unknown as FlowGraph;

    expect(await sut.collectReadiness(ORG, graph)).toEqual([error]);
    expect(staticNeedValidation.validateForPublish).toHaveBeenCalledWith(graph, ORG, MANAGER);
  });
});

// ─── FlowService.rebuildBindings — event emission ────────────────────────────

const SECRET_REF_ID = '11111111-1111-1111-1111-111111111111';
const NODE_ID = 'node-secret-1';
/** The version id the mocked FlowVersionService.createNewVersion returns. */
const NEW_VERSION_ID = 'new-version-id';

let bindingSeq = 0;
/** A persisted FlowSecretBinding row (DTO-ARCH-002 — rows are version-scoped). */
function buildBinding(overrides: Partial<FlowSecretBinding> = {}): FlowSecretBinding {
  return {
    flowSecretBindingId: `binding-${++bindingSeq}`,
    organizationId: ORG,
    flowId: FLOW_ID,
    flowVersionId: DRAFT_VERSION_ID,
    nodeId: NODE_ID,
    secretRefId: SECRET_REF_ID,
    fieldPath: `data.${FAKE_SECRET_INPUT_NAME}`,
    ...overrides,
  } as FlowSecretBinding;
}

/** A one-node graph wiring FAKE_SECRET_INPUT_NAME to `secretRefId`. */
function secretGraph(nodeId = NODE_ID, secretRefId = SECRET_REF_ID): FlowGraph {
  return {
    nodes: [
      {
        id: nodeId,
        type: 'component',
        position: { x: 0, y: 0 },
        data: { componentId: FAKE_COMPONENT_ID, [FAKE_SECRET_INPUT_NAME]: secretRefId },
      },
    ] as FlowGraph['nodes'],
    edges: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  };
}

/** The FlowSecretBinding ids passed to every em.delete(FlowSecretBinding, …) call. */
function deletedBindingIds(em: MockEntityManager): string[] {
  const ids: string[] = [];
  for (const call of em.delete.mock.calls) {
    if (call[0] !== FlowSecretBinding) continue;
    const where = call[1] as { flowSecretBindingId?: { _value?: string[] } };
    ids.push(...(where.flowSecretBindingId?._value ?? []));
  }
  return ids;
}

/** The rows passed to every em.insert(FlowSecretBinding, …) call. */
function insertedBindingRows(em: MockEntityManager): Array<{ flowVersionId: string; nodeId: string; secretRefId: string; fieldPath: string }> {
  const rows: Array<{ flowVersionId: string; nodeId: string; secretRefId: string; fieldPath: string }> = [];
  for (const call of em.insert.mock.calls) {
    if (call[0] !== FlowSecretBinding) continue;
    rows.push(...(call[1] as Array<{ flowVersionId: string; nodeId: string; secretRefId: string; fieldPath: string }>));
  }
  return rows;
}

describe('FlowService.rebuildBindings event emission', () => {
  it('emits flow_secret_binding.created for each newly added binding', async () => {
    const flow = buildFlow();
    const { sut, em, events } = build(flow);

    // No pre-existing bindings for this flow; SECRET_REF_ID is a valid active ref
    // in this org (so the svc-flows-runs-3 membership check passes).
    em.find.mockImplementation((cls: unknown) => {
      if (cls === SecretRef) return Promise.resolve([{ secretRefId: SECRET_REF_ID }]);
      return Promise.resolve([]); // FlowSecretBinding: no pre-existing bindings
    });

    // Graph contains a node using the fake manifest component with a SECRET input
    // wired to SECRET_REF_ID. rebuildBindings should detect this as a new binding
    // (not present in the empty existing set) and emit the created event.
    const graph: FlowGraph = {
      nodes: [
        {
          id: NODE_ID,
          type: 'component',
          position: { x: 0, y: 0 },
          data: {
            componentId: FAKE_COMPONENT_ID,
            [FAKE_SECRET_INPUT_NAME]: SECRET_REF_ID,
          },
        },
      ] as FlowGraph['nodes'],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };

    await sut.update(ORG, FLOW_ID, { data: graph }, ACTOR);

    expect(events.emit).toHaveBeenCalledWith(
      'flow_secret_binding.created',
      expect.objectContaining({
        actorUserId: ACTOR,
        organizationId: ORG,
        flowId: FLOW_ID,
        // DTO-ARCH-002: the row (and the event) names the version it belongs to —
        // here the NEW draft version update() just minted.
        flowVersionId: NEW_VERSION_ID,
        nodeId: NODE_ID,
        secretRefId: SECRET_REF_ID,
        fieldPath: `data.${FAKE_SECRET_INPUT_NAME}`,
      }),
    );
  });

  it('emits flow_secret_binding.deleted for each removed binding', async () => {
    const flow = buildFlow();
    const { sut, em, events } = build(flow);

    // Pre-existing binding that will NOT appear in the new (empty) graph. It is
    // the OLD draft version's row, so the new draft supersedes it outright.
    const existingBinding = buildBinding({ flowVersionId: DRAFT_VERSION_ID });
    em.find.mockResolvedValue([existingBinding]);

    // Empty graph — no SECRET nodes, so the existing binding becomes deleted.
    await sut.update(ORG, FLOW_ID, { data: EMPTY_GRAPH }, ACTOR);

    expect(events.emit).toHaveBeenCalledWith(
      'flow_secret_binding.deleted',
      expect.objectContaining({
        organizationId: ORG,
        flowId: FLOW_ID,
        nodeId: NODE_ID,
        secretRefId: SECRET_REF_ID,
        fieldPath: `data.${FAKE_SECRET_INPUT_NAME}`,
      }),
    );
  });

  it('emits no binding events when the binding CONTENT is unchanged, even though the rows move to the new draft version', async () => {
    const flow = buildFlow();
    const { sut, em, events } = build(flow);

    // Pre-existing binding identical (in content) to what the graph produces,
    // carried by the version this save supersedes.
    const existingBinding = buildBinding({ flowVersionId: DRAFT_VERSION_ID });
    em.find.mockImplementation((cls: unknown) => {
      if (cls === SecretRef) return Promise.resolve([{ secretRefId: SECRET_REF_ID }]);
      return Promise.resolve([existingBinding]);
    });

    await sut.update(ORG, FLOW_ID, { data: secretGraph() }, ACTOR);

    // Events are FLOW-level (version-blind): the same secret is still bound at the
    // same node/field, so a save that only mints a new version must stay silent —
    // otherwise every save would emit a full delete+create storm to the audit trail.
    expect(events.emit).not.toHaveBeenCalledWith('flow_secret_binding.created', expect.anything());
    expect(events.emit).not.toHaveBeenCalledWith('flow_secret_binding.deleted', expect.anything());

    // The ROWS still move: the superseded version's row is GC'd and the new draft
    // version gets its own. That is the version-scoping, and it is not optional.
    expect(deletedBindingIds(em)).toEqual([existingBinding.flowSecretBindingId]);
    expect(insertedBindingRows(em)).toEqual([expect.objectContaining({ flowVersionId: NEW_VERSION_ID, secretRefId: SECRET_REF_ID })]);
  });

  it('short-circuits the FlowSecretBinding delete+insert when the SAME version is rebuilt with an unchanged set (revert)', async () => {
    // update() always mints a new version, so the no-op short-circuit is only
    // reachable when a version is rebuilt in place — revert() to the version that
    // is already both pointers, with rows that already match its graph.
    const flow = buildFlow({ publishedVersionId: DRAFT_VERSION_ID, draftVersionId: DRAFT_VERSION_ID });
    const { sut, em } = build(flow);
    const graph = secretGraph();
    em.findOne.mockImplementation((cls: unknown) => {
      if (cls === FlowVersion) return Promise.resolve(buildVersion({ flowVersionId: DRAFT_VERSION_ID, data: graph }));
      return Promise.resolve(flow);
    });
    em.find.mockImplementation((cls: unknown) => {
      if (cls === SecretRef) return Promise.resolve([{ secretRefId: SECRET_REF_ID }]);
      return Promise.resolve([buildBinding({ flowVersionId: DRAFT_VERSION_ID })]);
    });

    await sut.revert(ORG, FLOW_ID, DRAFT_VERSION_ID, ACTOR);

    // No FlowSecretBinding write churn when nothing changed.
    const bindingDeletes = em.delete.mock.calls.filter((c) => c[0] === FlowSecretBinding);
    const bindingInserts = em.insert.mock.calls.filter((c) => c[0] === FlowSecretBinding);
    expect(bindingDeletes).toHaveLength(0);
    expect(bindingInserts).toHaveLength(0);
  });

  it('throws 422 and does NOT insert when a node references a secretRefId not in this org (svc-flows-runs-3)', async () => {
    const flow = buildFlow();
    const { sut, em } = build(flow);

    // The org owns NO active SecretRef matching SECRET_REF_ID (cross-org / deleted).
    em.find.mockImplementation((cls: unknown) => {
      if (cls === SecretRef) return Promise.resolve([]); // membership check finds nothing
      return Promise.resolve([]); // no pre-existing bindings
    });

    const graph: FlowGraph = {
      nodes: [
        {
          id: NODE_ID,
          type: 'component',
          position: { x: 0, y: 0 },
          data: {
            componentId: FAKE_COMPONENT_ID,
            [FAKE_SECRET_INPUT_NAME]: SECRET_REF_ID,
          },
        },
      ] as FlowGraph['nodes'],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };

    await expect(sut.update(ORG, FLOW_ID, { data: graph }, ACTOR)).rejects.toBeInstanceOf(UnprocessableEntityException);

    // Fail-closed: no binding insert happened.
    const bindingInserts = em.insert.mock.calls.filter((c) => c[0] === FlowSecretBinding);
    expect(bindingInserts).toHaveLength(0);
  });

  it('scopes the membership check to organizationId + isActive (cannot match another org or a soft-deleted ref)', async () => {
    const flow = buildFlow();
    const { sut, em } = build(flow);

    em.find.mockImplementation((cls: unknown) => {
      if (cls === SecretRef) return Promise.resolve([{ secretRefId: SECRET_REF_ID }]);
      return Promise.resolve([]);
    });

    const graph: FlowGraph = {
      nodes: [
        {
          id: NODE_ID,
          type: 'component',
          position: { x: 0, y: 0 },
          data: { componentId: FAKE_COMPONENT_ID, [FAKE_SECRET_INPUT_NAME]: SECRET_REF_ID },
        },
      ] as FlowGraph['nodes'],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };

    await sut.update(ORG, FLOW_ID, { data: graph }, ACTOR);

    const secretRefFind = em.find.mock.calls.find((c) => c[0] === SecretRef);
    expect(secretRefFind).toBeDefined();
    const where = (secretRefFind?.[1] as { where?: Record<string, unknown> } | undefined)?.where ?? {};
    expect(where.organizationId).toBe(ORG);
    expect(where.isActive).toBe(true);
    expect(where.secretRefId).toEqual(In([SECRET_REF_ID]));
  });
});

// ─── Version-scoped bindings (DTO-ARCH-002 / SVC-BUG-289 schema root) ────────

describe('FlowService — version-scoped FlowSecretBindings', () => {
  const PUBLISHED_NODE_ID = 'node-published-1';
  const OTHER_SECRET_REF_ID = '22222222-2222-2222-2222-222222222222';

  it('a draft edit that drops the secret does NOT delete the PUBLISHED version binding (the delete-protection row)', async () => {
    const flow = buildFlow({ publishedVersionId: PUB_VERSION_ID, draftVersionId: DRAFT_VERSION_ID });
    const { sut, em, events } = build(flow);

    const publishedRow = buildBinding({ flowVersionId: PUB_VERSION_ID });
    const draftRow = buildBinding({ flowVersionId: DRAFT_VERSION_ID });
    em.find.mockImplementation((cls: unknown) => {
      if (cls === SecretRef) return Promise.resolve([{ secretRefId: SECRET_REF_ID }]);
      return Promise.resolve([publishedRow, draftRow]);
    });

    // The FLOW_EDIT user removes the secret-bearing node from the DRAFT and saves
    // WITHOUT publishing — the exact sequence behind SVC-BUG-289.
    await sut.update(ORG, FLOW_ID, { data: EMPTY_GRAPH }, ACTOR);

    const deleted = deletedBindingIds(em);
    expect(deleted).toContain(draftRow.flowSecretBindingId);
    expect(deleted).not.toContain(publishedRow.flowSecretBindingId);

    // bindingCount stays > 0 for this secret, so SecretRefService.softDelete keeps
    // refusing to hard-delete it (and the RESTRICT FK still bites). No flow-level
    // "unbound" event either — the published version still binds it.
    expect(events.emit).not.toHaveBeenCalledWith('flow_secret_binding.deleted', expect.anything());
  });

  it('garbage-collects rows for a version that is neither published nor draft, and reports the content that left', async () => {
    const flow = buildFlow({ publishedVersionId: PUB_VERSION_ID, draftVersionId: DRAFT_VERSION_ID });
    const { sut, em, events } = build(flow);

    const publishedRow = buildBinding({ flowVersionId: PUB_VERSION_ID });
    // A superseded version's leftovers, binding a DIFFERENT secret so its content
    // genuinely leaves the flow when the row goes.
    const orphanRow = buildBinding({ flowVersionId: 'superseded-version-id', nodeId: 'node-gone', secretRefId: OTHER_SECRET_REF_ID });
    em.find.mockImplementation((cls: unknown) => {
      if (cls === SecretRef) return Promise.resolve([{ secretRefId: SECRET_REF_ID }]);
      return Promise.resolve([publishedRow, orphanRow]);
    });

    await sut.update(ORG, FLOW_ID, { data: EMPTY_GRAPH }, ACTOR);

    expect(deletedBindingIds(em)).toContain(orphanRow.flowSecretBindingId);
    expect(deletedBindingIds(em)).not.toContain(publishedRow.flowSecretBindingId);
    expect(events.emit).toHaveBeenCalledWith('flow_secret_binding.deleted', expect.objectContaining({ flowVersionId: 'superseded-version-id', nodeId: 'node-gone', secretRefId: OTHER_SECRET_REF_ID }));
  });

  it('backfills the published version bindings from its stored graph when it has none (1780520000000 self-heal)', async () => {
    const flow = buildFlow({ publishedVersionId: PUB_VERSION_ID, draftVersionId: DRAFT_VERSION_ID });
    const { sut, em, events } = build(flow);

    // Only the draft version has rows — the state the migration leaves behind for
    // a flow whose published and draft versions had diverged.
    em.find.mockImplementation((cls: unknown) => {
      if (cls === SecretRef) return Promise.resolve([{ secretRefId: SECRET_REF_ID }]);
      return Promise.resolve([buildBinding({ flowVersionId: DRAFT_VERSION_ID })]);
    });
    em.findOne.mockImplementation((cls: unknown, opts?: FindOneArg) => {
      if (cls === FlowVersion && opts?.where?.['flowVersionId'] === PUB_VERSION_ID) {
        return Promise.resolve(buildVersion({ flowVersionId: PUB_VERSION_ID, data: secretGraph(PUBLISHED_NODE_ID) }));
      }
      if (cls === FlowVersion) return Promise.resolve(buildVersion());
      return Promise.resolve(flow);
    });

    await sut.update(ORG, FLOW_ID, { data: EMPTY_GRAPH }, ACTOR);

    expect(insertedBindingRows(em)).toEqual([expect.objectContaining({ flowVersionId: PUB_VERSION_ID, nodeId: PUBLISHED_NODE_ID, secretRefId: SECRET_REF_ID })]);
    // The re-materialized row is a real insert, so the audit trail hears about it.
    expect(events.emit).toHaveBeenCalledWith('flow_secret_binding.created', expect.objectContaining({ flowVersionId: PUB_VERSION_ID, nodeId: PUBLISHED_NODE_ID }));
  });

  it('publish() prunes the bindings of the version it supersedes (they no longer protect anything live)', async () => {
    const newDraftVersionId = 'new-draft-version-id';
    const flow = buildFlow({ publishedVersionId: PUB_VERSION_ID, draftVersionId: newDraftVersionId });
    const { sut, em, events } = build(flow);
    em.findOne.mockImplementation((cls: unknown) => {
      if (cls === FlowVersion) return Promise.resolve(buildVersion({ flowVersionId: newDraftVersionId, versionNumber: 2 }));
      return Promise.resolve(flow);
    });

    // The outgoing published version binds a secret the incoming one does not.
    const outgoingRow = buildBinding({ flowVersionId: PUB_VERSION_ID, nodeId: 'node-outgoing', secretRefId: OTHER_SECRET_REF_ID });
    const incomingRow = buildBinding({ flowVersionId: newDraftVersionId });
    em.find.mockResolvedValue([outgoingRow, incomingRow]);

    await sut.publish(ORG, FLOW_ID, ACTOR);

    expect(deletedBindingIds(em)).toEqual([outgoingRow.flowSecretBindingId]);
    expect(events.emit).toHaveBeenCalledWith('flow_secret_binding.deleted', expect.objectContaining({ flowVersionId: PUB_VERSION_ID, nodeId: 'node-outgoing', secretRefId: OTHER_SECRET_REF_ID }));
    // The newly-published version keeps its own rows — publish() rebuilds nothing.
    expect(insertedBindingRows(em)).toHaveLength(0);
  });
});

// ─── roulette-F1: lenient bindings for trusted stored graphs ─────────────────

describe('FlowService — F1: trusted-graph callers drop (not 422) inactive secret refs', () => {
  it('duplicate() of a flow referencing a soft-deleted (inactive) secret SUCCEEDS, dropping the inactive ref', async () => {
    // The source graph wires a node to SECRET_REF_ID, but that ref was soft-deleted
    // (isActive=false) after authoring — the org owns no ACTIVE match. duplicate()
    // copies a trusted, already-persisted graph, so it must drop+log the ref, not
    // 422 the copy (which was the bug: rebuildBindings threw on every path).
    const source = buildFlow({ draftVersion: buildVersion({ data: secretGraph() }) });
    const { sut, em } = build(source);
    em.find.mockImplementation((cls: unknown) => {
      if (cls === SecretRef) return Promise.resolve([]); // ref inactive → membership check finds nothing
      return Promise.resolve([]); // no pre-existing bindings
    });

    await expect(sut.duplicate(ORG, FLOW_ID, ACTOR)).resolves.toBeDefined();

    // Non-vacuous: the membership check DID run (the graph derived a secret row),
    // yet the ref was dropped — no 422, no binding insert.
    expect(em.find.mock.calls.find((c) => c[0] === SecretRef)).toBeDefined();
    expect(em.insert.mock.calls.filter((c) => c[0] === FlowSecretBinding)).toHaveLength(0);
  });

  it('revert() to a version referencing a soft-deleted (inactive) secret SUCCEEDS, dropping the inactive ref', async () => {
    const flow = buildFlow({ publishedVersionId: PUB_VERSION_ID, draftVersionId: DRAFT_VERSION_ID });
    const targetVersionId = 'old-version-id';
    const targetVersion = buildVersion({ flowVersionId: targetVersionId, data: secretGraph() });
    const { sut, em } = build(flow);
    em.findOne.mockImplementation((cls: unknown) => {
      if (cls === FlowVersion) return Promise.resolve(targetVersion);
      return Promise.resolve(flow);
    });
    em.find.mockImplementation((cls: unknown) => {
      if (cls === SecretRef) return Promise.resolve([]); // inactive
      return Promise.resolve([]); // no pre-existing bindings
    });

    await expect(sut.revert(ORG, FLOW_ID, targetVersionId, ACTOR)).resolves.toBeDefined();

    expect(em.find.mock.calls.find((c) => c[0] === SecretRef)).toBeDefined();
    expect(em.insert.mock.calls.filter((c) => c[0] === FlowSecretBinding)).toHaveLength(0);
  });

  it('NEGATIVE CONTROL: a user update() referencing an inactive/unknown ref still 422s (strict path unchanged)', async () => {
    const flow = buildFlow();
    const { sut, em } = build(flow);
    em.find.mockImplementation((cls: unknown) => {
      if (cls === SecretRef) return Promise.resolve([]); // not found
      return Promise.resolve([]);
    });

    await expect(sut.update(ORG, FLOW_ID, { data: secretGraph() }, ACTOR)).rejects.toBeInstanceOf(UnprocessableEntityException);
    expect(em.insert.mock.calls.filter((c) => c[0] === FlowSecretBinding)).toHaveLength(0);
  });
});

// ─── roulette-F2: events emit ONLY after the transaction commits ─────────────

describe('FlowService — F2: no event fires when the transaction rolls back', () => {
  /** Make the end-of-update reload (findOne Flow WITH relations) reject. */
  function rejectReload(em: MockEntityManager, flow: Flow): void {
    em.findOne.mockImplementation((cls: unknown, opts?: FindOneArg) => {
      if (cls === Flow && opts?.relations) return Promise.reject(new Error('reload boom'));
      if (cls === Flow) return Promise.resolve(flow);
      return Promise.resolve(buildVersion());
    });
  }

  it('update: a throwing post-write reload flushes ZERO events (domain + header + binding all suppressed)', async () => {
    const flow = buildFlow({ publishedVersionId: PUB_VERSION_ID });
    const { sut, em, events } = build(flow);
    // A valid active ref so a binding.created is COLLECTED inside the txn — it must
    // still not reach the emitter once the txn rolls back.
    em.find.mockImplementation((cls: unknown) => {
      if (cls === SecretRef) return Promise.resolve([{ secretRefId: SECRET_REF_ID }]);
      return Promise.resolve([]); // no pre-existing bindings
    });
    rejectReload(em, flow);

    await expect(sut.update(ORG, FLOW_ID, { name: 'renamed', data: secretGraph() }, ACTOR)).rejects.toThrow('reload boom');

    // Old behavior emitted flow.draft.updated / flow.updated / flow_secret_binding.*
    // INSIDE the txn, before the reload throw. Post-fix, nothing is flushed.
    expect(events.emit).not.toHaveBeenCalled();
    expect(events.sendMessage).not.toHaveBeenCalled();
  });

  it('update: on success the collected events DO flush post-commit with unchanged payloads', async () => {
    const flow = buildFlow({ publishedVersionId: PUB_VERSION_ID });
    const { sut, events } = build(flow);

    await sut.update(ORG, FLOW_ID, { name: 'renamed', data: EMPTY_GRAPH }, ACTOR);

    // Same payload shapes as before the hoist — the txn committed, so they fire.
    expect(events.emit).toHaveBeenCalledWith('flow.draft.updated', expect.objectContaining({ flowId: FLOW_ID, organizationId: ORG }));
    expect(events.sendMessage).toHaveBeenCalledWith('flow.updated', expect.objectContaining({ flowId: FLOW_ID, organizationId: ORG, actorUserId: ACTOR }));
  });
});

// ─── FlowService.listForOrg — keyset pagination (roulette-F4) ────────────────

describe('FlowService.listForOrg keyset pagination (roulette-F4)', () => {
  const CURSOR_ID = '11111111-1111-4111-8111-111111111111';
  const U1 = new Date('2024-03-01T10:00:00.000Z');
  const U2 = new Date('2024-03-01T09:00:00.000Z');
  const U3 = new Date('2024-03-01T08:00:00.000Z');

  /** A flow row carrying a distinct (updatedDate, flowId) for keyset assertions. */
  function listFlow(flowId: string, updatedDate: Date): Flow {
    return buildFlow({ flowId, standardFields: { createdDate: updatedDate, updatedDate } } as Partial<Flow>);
  }

  function makeListBuild(flowRows: Flow[]) {
    const { sut, owningOrgQb } = build(buildFlow());
    owningOrgQb.getMany.mockResolvedValue(flowRows);
    return { sut, owningOrgQb };
  }

  it('passes take+1 to the QB, orders by (updatedDate DESC, flowId DESC), and adds NO keyset predicate when no cursor supplied', async () => {
    const { sut, owningOrgQb } = makeListBuild([]);
    await sut.listForOrg(ORG);
    expect(owningOrgQb.take).toHaveBeenCalledWith(201); // 200 + 1 (hasMore probe)
    expect(owningOrgQb.orderBy).toHaveBeenCalledWith('f."updatedDate"', 'DESC');
    expect(owningOrgQb.addOrderBy).toHaveBeenCalledWith('f."flowId"', 'DESC');
    // First page: only the org-scope WHERE, no keyset andWhere.
    expect(owningOrgQb.andWhere).not.toHaveBeenCalled();
  });

  it('caps take at 200 even when caller requests more', async () => {
    const { sut, owningOrgQb } = makeListBuild([]);
    await sut.listForOrg(ORG, 9999);
    expect(owningOrgQb.take).toHaveBeenCalledWith(201); // cap=200 + 1
  });

  it('returns nextCursor=null when result fits in one page', async () => {
    const { sut } = makeListBuild([listFlow('id-1', U1)]); // 1 row < take=200+1
    const result = await sut.listForOrg(ORG);
    expect(result.nextCursor).toBeNull();
    expect(result.items).toHaveLength(1);
  });

  it('returns a nextCursor encoding the LAST page row and trims items to the page', async () => {
    // 3 rows returned when take=3 (limit=2 → take=3 for the hasMore probe).
    const rows = [listFlow('id-1', U1), listFlow('id-2', U2), listFlow('id-3', U3)];
    const { sut } = makeListBuild(rows);
    const result = await sut.listForOrg(ORG, 2);
    expect(result.items).toHaveLength(2); // sliced to the page
    expect(result.items.map((r) => r.flowId)).toEqual(['id-1', 'id-2']);
    expect(result.nextCursor).not.toBeNull();
    // The cursor encodes the LAST PAGE ROW's (updatedDate, flowId) — id-2/U2,
    // NOT the probe row id-3. This is the seek key the next page continues after.
    const decoded = JSON.parse(Buffer.from(result.nextCursor!, 'base64').toString('utf8')) as { u: string; id: string };
    expect(decoded).toEqual({ u: U2.toISOString(), id: 'id-2' });
  });

  it('decodes a supplied cursor into the (updatedDate, flowId) keyset predicate', async () => {
    const cursor = Buffer.from(JSON.stringify({ u: U2.toISOString(), id: CURSOR_ID }), 'utf8').toString('base64');
    const { sut, owningOrgQb } = makeListBuild([]);
    await sut.listForOrg(ORG, 10, cursor);
    // Seek predicate: strictly-smaller tuple under the DESC order = the rows that
    // follow the cursor. Passed as a Postgres row-value comparison with the
    // decoded Date + uuid bound as params.
    const keysetCall = (owningOrgQb.andWhere.mock.calls as Array<[string, Record<string, unknown>]>).find((c) => c[0].includes('<'));
    expect(keysetCall).toBeDefined();
    expect(String(keysetCall![0])).toContain('(f."updatedDate", f."flowId") <');
    const params = keysetCall![1] as { cursorUpdated: string; cursorId: string };
    expect(params.cursorUpdated).toBe(U2.toISOString());
    expect(params.cursorId).toBe(CURSOR_ID);
  });

  const cursorOf = (value: unknown) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
  it.each<[string, string]>([
    ['no JSON', 'not-valid-base64-json!!'],
    ['nothing in it', cursorOf(null)],
    ...['2026', '1', '2026-02-30T10:00:00.000000Z', '0000-01-01T10:00:00.000000Z', '2026-13-01T10:00:00.000000Z', '2026-01-01T10:00:00.000000+99:00', ''].map((u): [string, string] => [`the time ${u}`, cursorOf({ u, id: CURSOR_ID })]),
    ['an id that is none', cursorOf({ u: U2.toISOString(), id: 'x' })],
  ])('answers 400 to a cursor that it has not made: %s (svc-058-05)', async (_what, cursor) => {
    const { sut, owningOrgQb } = makeListBuild([]);
    await expect(sut.listForOrg(ORG, 10, cursor)).rejects.toMatchObject({ status: 400 });
    expect(owningOrgQb.getMany).not.toHaveBeenCalled();
  });

  it('a cursor edited between pages does NOT duplicate or skip the moved row (keyset stability)', async () => {
    // Page 1 ends on (U2, id-2). Its cursor seeks strictly after that tuple.
    // Between pages, id-1 (U1, above the cursor) is edited so its updatedDate
    // jumps to U0 (even newer) — under OFFSET paging that shift would slide a
    // fresh row into the skip window and duplicate/skip a row. Under keyset, the
    // WHERE (updatedDate, flowId) < (U2, id-2) excludes anything at/above the
    // cursor tuple regardless of edits above it, so id-1 can never reappear on
    // page 2. We assert the emitted predicate is anchored to the cursor tuple.
    const page1Cursor = Buffer.from(JSON.stringify({ u: U2.toISOString(), id: CURSOR_ID }), 'utf8').toString('base64');
    const { sut, owningOrgQb } = makeListBuild([listFlow('id-3', U3)]);
    const result = await sut.listForOrg(ORG, 2, page1Cursor);
    const keysetCall = (owningOrgQb.andWhere.mock.calls as Array<[string, Record<string, unknown>]>).find((c) => c[0].includes('<'))!;
    const params = keysetCall[1] as { cursorUpdated: string; cursorId: string };
    // The seek is anchored to the page-1 boundary, independent of any row edited
    // above it — that is what makes an interleaved edit non-duplicating.
    expect(params.cursorUpdated).toBe(U2.toISOString());
    expect(params.cursorId).toBe(CURSOR_ID);
    expect(result.items.map((r) => r.flowId)).toEqual(['id-3']);
  });

  it('returns empty items and null nextCursor for an org with no flows', async () => {
    const { sut } = makeListBuild([]);
    const result = await sut.listForOrg(ORG);
    expect(result.items).toEqual([]);
    expect(result.nextCursor).toBeNull();
  });
});

// ─── FlowService.updateData ───────────────────────────────────────────────────

describe('FlowService.updateData', () => {
  it('updateData returns the new version and the trigger secrets of update', async () => {
    const secrets = [{ vertexId: 'v1', signingSecret: 's1' }];
    const flow = buildFlow();
    const { sut } = build(flow);
    jest.spyOn(sut, 'update').mockResolvedValue({ flow: { draftVersionId: 'v2' } as Flow, triggerSecrets: secrets });
    const result = await sut.updateData('org1', 'flow1', { nodes: [], edges: [] }, 'u1');
    expect(result).toEqual({ flowVersionId: 'v2', triggerSecrets: secrets });
  });
});
