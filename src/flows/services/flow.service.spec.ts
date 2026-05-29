import { ConflictException, NotFoundException, PayloadTooLargeException, UnprocessableEntityException } from '@nestjs/common';
import { CreateFlowDTO, Flow, FlowSecretBinding, FlowVersion, InputTypeENUM, UpdateFlowDTO, type FlowGraph } from '@kineticflux/shared-dto';
import { DataSource, EntityManager, In, IsNull } from 'typeorm';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { TriggerSyncService } from '../../triggers/services/triggerSync.service.js';
import type { FlowGraphValidator } from './flowGraph.validator.js';
import type { FlowVersionService } from './flowVersion.service.js';
import type { ArtifactValidationService } from '../../artifacts/services/artifact-validation.service.js';

// Inject a fake manifest with a SECRET input so the unit test can exercise the
// rebuildBindings event-emission path without depending on runner's real manifests.
// Under ESM, jest.unstable_mockModule must precede the dynamic import of the SUT.
jest.unstable_mockModule('@kineticflux/runner', () => ({
  ALL_MANIFESTS: [
    {
      componentId: 'test-component.with-secret',
      inputs: [
        { name: 'apiKey', type: 'SECRET' },
      ],
    },
  ],
}));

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
    standardFields: { createdDate: new Date('2024-01-01'), updatedDate: new Date('2024-01-02') } as any,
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
    standardFields: {} as any,
    ...overrides,
  } as FlowVersion;
}

function makeDataSource(savedEntity: Flow): {
  dataSource: DataSource;
  em: EntityManager;
} {
  const em = {
    save: jest.fn().mockResolvedValue(savedEntity),
    findOne: jest.fn().mockResolvedValue(savedEntity),
    find: jest.fn().mockResolvedValue([]),
    delete: jest.fn().mockResolvedValue(undefined),
    insert: jest.fn().mockResolvedValue(undefined),
    update: jest.fn().mockResolvedValue(undefined),
    query: jest.fn().mockResolvedValue([{ next: 2 }]),
    create: jest.fn().mockImplementation((_cls, data) => data),
  } as unknown as EntityManager;

  const dataSource = {
    transaction: jest.fn().mockImplementation((fn: (em: EntityManager) => Promise<unknown>) => fn(em)),
    getRepository: jest.fn(),
  } as unknown as DataSource;

  return { dataSource, em };
}

/**
 * Builds a DataSource mock whose getRepository(Flow).createQueryBuilder() chain
 * can be configured with a pre-set `affected` count for deleteFlow tests.
 */
function makeDeleteDataSource(affected: number): { dataSource: DataSource; em: EntityManager } {
  const { dataSource, em } = makeDataSource(buildFlow());

  const qb = {
    update: jest.fn().mockReturnThis(),
    set: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    execute: jest.fn().mockResolvedValue({ affected }),
  };
  (dataSource.getRepository as jest.Mock).mockReturnValue({ createQueryBuilder: () => qb });

  return { dataSource, em };
}

function build(savedEntity: Flow, draftVersion?: FlowVersion) {
  const { dataSource, em } = makeDataSource(savedEntity);
  const flowReadRepo = {
    findOne: jest.fn().mockResolvedValue(savedEntity),
    find: jest.fn().mockResolvedValue([savedEntity]),
    findBy: jest.fn().mockResolvedValue(draftVersion ? [draftVersion] : []),
  };
  const versionWrite = {
    findOne: jest.fn().mockResolvedValue(draftVersion ?? buildVersion()),
  };
  const versionRead = {
    findOne: jest.fn().mockResolvedValue(draftVersion ?? buildVersion()),
    findBy: jest.fn().mockResolvedValue(draftVersion ? [draftVersion] : []),
  };
  const validator = {
    validate: jest.fn().mockResolvedValue([]),
    validateStructure: jest.fn().mockReturnValue([]),
    validateCompleteness: jest.fn().mockResolvedValue([]),
    sanitizeForTemplate: jest.fn().mockImplementation((d) => d),
  } as unknown as FlowGraphValidator;
  const events = {
    sendMessage: jest.fn().mockResolvedValue(undefined),
    emit: jest.fn().mockReturnValue(true),
  } as unknown as KFEventEmitterV2;

  const newVersion = buildVersion({ flowVersionId: 'new-version-id', versionNumber: 2 });
  const flowVersionService = {
    createNewVersion: jest.fn().mockResolvedValue(newVersion),
  } as unknown as FlowVersionService;

  const triggerSync = {
    rebuildForFlow: jest.fn().mockResolvedValue([]),
  } as unknown as TriggerSyncService;

  const sut = new FlowService(flowReadRepo as never, versionWrite as never, versionRead as never, dataSource, validator, events, flowVersionService, mockArtifactValidation, triggerSync);

  return { sut, dataSource, em, flowReadRepo, events, validator, flowVersionService, triggerSync };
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

    const result = await sut.create(ORG, dto, ACTOR);

    expect(em.save).toHaveBeenCalledWith(Flow, expect.objectContaining({ basedOnTemplateId: TEMPLATE_ID }));
    expect(result.basedOnTemplateId).toBe(TEMPLATE_ID);
  });

  it('creates v1 FlowVersion and wires both pointers', async () => {
    const flow = buildFlow();
    const { sut, flowVersionService, em } = build(flow);

    await sut.create(ORG, { name: 'Test' }, ACTOR);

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

  it('emits flow.created event', async () => {
    const flow = buildFlow();
    const { sut, events } = build(flow);

    await sut.create(ORG, { name: 'Test' }, ACTOR);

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
    const savedArg = (em.save as jest.Mock).mock.calls[0][1] as Partial<Flow>;
    expect(savedArg.draftVersionId).toBe('new-version-id');
  });

  it('leaves publishedVersionId unchanged when saving draft', async () => {
    const flow = buildFlow({ publishedVersionId: PUB_VERSION_ID, draftVersionId: DRAFT_VERSION_ID });
    const { sut, em } = build(flow);

    await sut.update(ORG, FLOW_ID, { data: EMPTY_GRAPH }, ACTOR);

    const savedArg = (em.save as jest.Mock).mock.calls[0][1] as Partial<Flow>;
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

    const versionLookup = (em.findOne as jest.Mock).mock.calls.find(([cls, opts]) => cls === FlowVersion && opts?.where?.flowVersionId === DRAFT_VERSION_ID);
    expect(versionLookup).toBeDefined();
    expect(versionLookup![1].where).toMatchObject({ flowVersionId: DRAFT_VERSION_ID, organizationId: ORG });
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

    const reloadCall = (em.findOne as jest.Mock).mock.calls.find(([, opts]) => opts?.relations?.draftVersion === true && opts.relations.publishedVersion === true);
    expect(reloadCall).toBeDefined();
  });

  it('throws NotFoundException when flow does not exist', async () => {
    const { em, dataSource } = makeDataSource(buildFlow());
    (em.findOne as jest.Mock).mockResolvedValue(null);
    const flowReadRepo = { findOne: jest.fn().mockResolvedValue(null), find: jest.fn(), findBy: jest.fn() };
    const validator = { validate: jest.fn().mockResolvedValue([]) } as unknown as FlowGraphValidator;
    const events = { sendMessage: jest.fn() } as unknown as KFEventEmitterV2;
    const flowVersionService = { createNewVersion: jest.fn() } as unknown as FlowVersionService;
    const triggerSync = { rebuildForFlow: jest.fn().mockResolvedValue([]) } as unknown as TriggerSyncService;

    const sut = new FlowService(flowReadRepo as never, {} as never, {} as never, dataSource, validator, events, flowVersionService, mockArtifactValidation, triggerSync);

    await expect(sut.update(ORG, FLOW_ID, { name: 'x' }, ACTOR)).rejects.toBeInstanceOf(NotFoundException);
  });
});

// ─── FlowService.publish ──────────────────────────────────────────────────────

describe('FlowService.publish', () => {
  it('flips publishedVersionId to draftVersionId and stamps publishedAt', async () => {
    const newDraftVersionId = 'new-draft-version-id';
    const flow = buildFlow({ publishedVersionId: PUB_VERSION_ID, draftVersionId: newDraftVersionId });
    const { sut, em } = build(flow);
    // findOne for the version
    (em.findOne as jest.Mock).mockImplementation((cls, where) => {
      if (cls === FlowVersion) {
        return Promise.resolve(buildVersion({ flowVersionId: newDraftVersionId, versionNumber: 2 }));
      }
      return Promise.resolve(flow);
    });

    const result = await sut.publish(ORG, FLOW_ID, ACTOR);

    expect(em.update).toHaveBeenCalledWith(Flow, { flowId: FLOW_ID, organizationId: ORG }, { publishedVersionId: newDraftVersionId });
    expect(em.update).toHaveBeenCalledWith(FlowVersion, { flowVersionId: newDraftVersionId }, expect.objectContaining({ publishedAt: expect.any(Date) }));
    expect(result.publishedVersionId).toBe(newDraftVersionId);
    expect(result.publishedVersionNumber).toBe(2);
  });

  it('is idempotent when draft === published', async () => {
    const flow = buildFlow({ publishedVersionId: DRAFT_VERSION_ID, draftVersionId: DRAFT_VERSION_ID });
    const { sut, em, events } = build(flow);
    (em.findOne as jest.Mock).mockImplementation((cls) => {
      if (cls === FlowVersion) return Promise.resolve(buildVersion({ versionNumber: 1 }));
      return Promise.resolve(flow);
    });

    await sut.publish(ORG, FLOW_ID, ACTOR);

    // Should NOT update the flow row (idempotent path)
    expect(em.update).not.toHaveBeenCalled();
    expect(events.sendMessage).not.toHaveBeenCalledWith('flow.published', expect.anything());
  });

  it('throws BadRequestException with NO_DRAFT_TO_PUBLISH when no draft', async () => {
    const flow = buildFlow({ draftVersionId: null });
    const { sut, em } = build(flow);
    (em.findOne as jest.Mock).mockResolvedValue(flow);

    await expect(sut.publish(ORG, FLOW_ID, ACTOR)).rejects.toMatchObject(expect.objectContaining({ status: 400 }));
  });

  it('scopes the idempotent-publish FlowVersion lookup by organizationId (audit svc-Vuln-2)', async () => {
    // Idempotent path at flow.service.ts:305 reads FlowVersion by PK to
    // populate the response — must be org-scoped.
    const flow = buildFlow({ publishedVersionId: DRAFT_VERSION_ID, draftVersionId: DRAFT_VERSION_ID });
    const { sut, em } = build(flow);
    (em.findOne as jest.Mock).mockImplementation((cls) => {
      if (cls === FlowVersion) return Promise.resolve(buildVersion({ versionNumber: 1 }));
      return Promise.resolve(flow);
    });

    await sut.publish(ORG, FLOW_ID, ACTOR);

    const versionLookup = (em.findOne as jest.Mock).mock.calls.find(([cls, opts]) => cls === FlowVersion && opts?.where?.flowVersionId === DRAFT_VERSION_ID);
    expect(versionLookup).toBeDefined();
    expect(versionLookup![1].where).toMatchObject({ flowVersionId: DRAFT_VERSION_ID, organizationId: ORG });
  });

  it('scopes the post-publish reload FlowVersion lookup by organizationId (audit svc-Vuln-2)', async () => {
    // Post-publish reload at flow.service.ts:331 reads FlowVersion by PK to
    // emit the versionNumber in the response/event — must be org-scoped.
    // We assert EVERY FlowVersion lookup during publish() carries organizationId
    // so the predicate at line 331 cannot regress without tripping this test.
    const newDraftVersionId = 'new-draft-version-id';
    const flow = buildFlow({ publishedVersionId: PUB_VERSION_ID, draftVersionId: newDraftVersionId });
    const { sut, em } = build(flow);
    (em.findOne as jest.Mock).mockImplementation((cls) => {
      if (cls === FlowVersion) return Promise.resolve(buildVersion({ flowVersionId: newDraftVersionId, versionNumber: 2 }));
      return Promise.resolve(flow);
    });

    await sut.publish(ORG, FLOW_ID, ACTOR);

    const versionLookups = (em.findOne as jest.Mock).mock.calls.filter(([cls]) => cls === FlowVersion);
    expect(versionLookups.length).toBeGreaterThan(0);
    for (const [, opts] of versionLookups) {
      expect(opts.where).toMatchObject({ organizationId: ORG });
    }
  });
});

// ─── FlowService.revert ───────────────────────────────────────────────────────

describe('FlowService.revert', () => {
  it('flips publishedVersionId to target version; draft unchanged', async () => {
    const flow = buildFlow({ publishedVersionId: PUB_VERSION_ID, draftVersionId: DRAFT_VERSION_ID });
    const targetVersionId = 'old-version-id';
    const targetVersion = buildVersion({ flowVersionId: targetVersionId, versionNumber: 1 });

    const { sut, em, events } = build(flow);
    (em.findOne as jest.Mock).mockImplementation((cls, where) => {
      if (cls === FlowVersion) return Promise.resolve(targetVersion);
      return Promise.resolve(flow);
    });

    const result = await sut.revert(ORG, FLOW_ID, targetVersionId, ACTOR);

    expect(em.update).toHaveBeenCalledWith(Flow, { flowId: FLOW_ID, organizationId: ORG }, { publishedVersionId: targetVersionId });
    expect(em.update).toHaveBeenCalledWith(FlowVersion, { flowVersionId: targetVersionId }, expect.objectContaining({ publishedAt: expect.any(Date) }));
    // draft pointer NOT touched
    const draftCalls = (em.update as jest.Mock).mock.calls.filter((c) => c[2]?.draftVersionId !== undefined);
    expect(draftCalls).toHaveLength(0);
    expect(result.publishedVersionId).toBe(targetVersionId);
    expect(events.sendMessage).toHaveBeenCalledWith(
      'flow.reverted',
      expect.objectContaining({
        toVersionId: targetVersionId,
      }),
    );
  });

  it('throws NotFoundException for an unknown versionId', async () => {
    const flow = buildFlow();
    const { sut, em } = build(flow);
    (em.findOne as jest.Mock).mockImplementation((cls) => {
      if (cls === FlowVersion) return Promise.resolve(null);
      return Promise.resolve(flow);
    });

    await expect(sut.revert(ORG, FLOW_ID, 'unknown-version', ACTOR)).rejects.toBeInstanceOf(NotFoundException);
  });
});

// ─── Existing tests (disable / enable / listForOrg) ──────────────────────────

describe('FlowService.disable', () => {
  it('flips isActive to false and emits flow.disabled', async () => {
    const activeFlow = buildFlow({ isActive: true });
    const disabledFlow = buildFlow({ isActive: false });
    const { dataSource, em } = makeDataSource(activeFlow);
    (em.findOne as jest.Mock).mockResolvedValue(activeFlow);
    (em.save as jest.Mock).mockResolvedValue(disabledFlow);
    const flowReadRepo = { findOne: jest.fn().mockResolvedValue(activeFlow), find: jest.fn(), findBy: jest.fn() };
    const validator = { validate: jest.fn().mockResolvedValue([]) } as unknown as FlowGraphValidator;
    const events = { sendMessage: jest.fn().mockResolvedValue(undefined) } as unknown as KFEventEmitterV2;
    const flowVersionService = { createNewVersion: jest.fn() } as unknown as FlowVersionService;
    const triggerSyncStub = { rebuildForFlow: jest.fn().mockResolvedValue([]) } as unknown as TriggerSyncService;
    const sut = new FlowService(flowReadRepo as never, {} as never, {} as never, dataSource, validator, events, flowVersionService, mockArtifactValidation, triggerSyncStub);

    const result = await sut.disable(ORG, FLOW_ID, ACTOR);

    expect(result.isActive).toBe(false);
    expect(events.sendMessage).toHaveBeenCalledWith('flow.disabled', expect.objectContaining({ flowId: FLOW_ID }));
  });

  it('is idempotent on already-disabled flow', async () => {
    const disabledFlow = buildFlow({ isActive: false });
    const { dataSource, em } = makeDataSource(disabledFlow);
    (em.findOne as jest.Mock).mockResolvedValue(disabledFlow);
    const flowReadRepo = { findOne: jest.fn().mockResolvedValue(disabledFlow), find: jest.fn(), findBy: jest.fn() };
    const validator = { validate: jest.fn().mockResolvedValue([]) } as unknown as FlowGraphValidator;
    const events = { sendMessage: jest.fn().mockResolvedValue(undefined) } as unknown as KFEventEmitterV2;
    const flowVersionService = { createNewVersion: jest.fn() } as unknown as FlowVersionService;
    const triggerSyncStub = { rebuildForFlow: jest.fn().mockResolvedValue([]) } as unknown as TriggerSyncService;
    const sut = new FlowService(flowReadRepo as never, {} as never, {} as never, dataSource, validator, events, flowVersionService, mockArtifactValidation, triggerSyncStub);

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
    (em.findOne as jest.Mock).mockResolvedValue(disabledFlow);
    (em.save as jest.Mock).mockResolvedValue(enabledFlow);
    const flowReadRepo = { findOne: jest.fn().mockResolvedValue(disabledFlow), find: jest.fn(), findBy: jest.fn() };
    const validator = { validate: jest.fn().mockResolvedValue([]) } as unknown as FlowGraphValidator;
    const events = { sendMessage: jest.fn().mockResolvedValue(undefined) } as unknown as KFEventEmitterV2;
    const flowVersionService = { createNewVersion: jest.fn() } as unknown as FlowVersionService;
    const triggerSyncStub = { rebuildForFlow: jest.fn().mockResolvedValue([]) } as unknown as TriggerSyncService;
    const sut = new FlowService(flowReadRepo as never, {} as never, {} as never, dataSource, validator, events, flowVersionService, mockArtifactValidation, triggerSyncStub);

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
    await sut.create(ORG, dto, ACTOR);

    expect(em.save).toHaveBeenCalledWith(Flow, expect.objectContaining({ flowFailureContact: 'owner@acme.com' }));
  });

  it('defaults flowFailureContact to null when omitted on create', async () => {
    const flow = buildFlow({ flowFailureContact: null });
    const { sut, em } = build(flow);

    await sut.create(ORG, { name: 'Test' }, ACTOR);

    expect(em.save).toHaveBeenCalledWith(Flow, expect.objectContaining({ flowFailureContact: null }));
  });

  it('updates flowFailureContact value via scalar patch', async () => {
    const flow = buildFlow({ flowFailureContact: null });
    const { sut, em } = build(flow);

    await sut.update(ORG, FLOW_ID, { flowFailureContact: 'new@acme.com' }, ACTOR);

    const savedFlow = (em.save as jest.Mock).mock.calls[0][1] as any;
    expect(savedFlow.flowFailureContact).toBe('new@acme.com');
  });

  it('clears flowFailureContact when patch sends null', async () => {
    const flow = buildFlow({ flowFailureContact: 'old@acme.com' });
    const { sut, em } = build(flow);

    await sut.update(ORG, FLOW_ID, { flowFailureContact: null }, ACTOR);

    const savedFlow = (em.save as jest.Mock).mock.calls[0][1] as any;
    expect(savedFlow.flowFailureContact).toBeNull();
  });

  it('leaves flowFailureContact unchanged when patch omits the field', async () => {
    const flow = buildFlow({ flowFailureContact: 'keep@acme.com' });
    const { sut, em } = build(flow);

    await sut.update(ORG, FLOW_ID, { name: 'Renamed' }, ACTOR);

    const savedFlow = (em.save as jest.Mock).mock.calls[0][1] as any;
    expect(savedFlow.flowFailureContact).toBe('keep@acme.com');
  });
});

describe('FlowService.listForOrg', () => {
  it('returns slim row metadata without data jsonb, uses draft version for componentIds', async () => {
    const flowA = buildFlow({ flowId: 'flow-a', name: 'A', description: null, draftVersionId: DRAFT_VERSION_ID });
    const flowB = buildFlow({ flowId: 'flow-b', name: 'B', description: 'desc', draftVersionId: null });
    const draftV = buildVersion({
      flowVersionId: DRAFT_VERSION_ID,
      data: {
        nodes: [
          { id: 'v1', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'http.request' } },
          { id: 'v2', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'slack.postMessage' } },
          { id: 'v3', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'http.request' } },
        ],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      },
    });

    const { dataSource } = makeDataSource(flowA);
    const flowReadRepo = {
      findOne: jest.fn().mockResolvedValue(flowA),
      find: jest.fn().mockResolvedValue([flowA, flowB]),
      findBy: jest.fn().mockResolvedValue([draftV]),
    };
    const versionRead = {
      findBy: jest.fn().mockResolvedValue([draftV]),
    };
    const validator = { validate: jest.fn().mockResolvedValue([]) } as unknown as FlowGraphValidator;
    const events = { sendMessage: jest.fn() } as unknown as KFEventEmitterV2;
    const flowVersionService = { createNewVersion: jest.fn() } as unknown as FlowVersionService;
    const triggerSync = { rebuildForFlow: jest.fn().mockResolvedValue([]) } as unknown as TriggerSyncService;

    const sut = new FlowService(flowReadRepo as never, {} as never, versionRead as never, dataSource, validator, events, flowVersionService, mockArtifactValidation, triggerSync);

    const rows = await sut.listForOrg(ORG);

    // The `select` clause MUST include draftVersionId — otherwise TypeORM
    // returns it as undefined at runtime and componentIds is always [].
    expect(flowReadRepo.find).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ organizationId: ORG, deletedAt: IsNull() }),
        select: expect.objectContaining({ draftVersionId: true }),
      }),
    );
    expect(versionRead.findBy).toHaveBeenCalledWith({ flowVersionId: In([DRAFT_VERSION_ID]) });
    expect(rows).toHaveLength(2);

    const a = rows.find((r) => r.name === 'A')!;
    expect(a.description).toBeNull();
    expect(a.isActive).toBe(true);
    expect('data' in a).toBe(false);
    expect(a.componentIds.sort()).toEqual(['http.request', 'slack.postMessage']);

    const b = rows.find((r) => r.name === 'B')!;
    expect(b.componentIds).toEqual([]);
  });
});

// ─── FlowService.update — triggerSecrets envelope ────────────────────────────

describe('FlowService.update — triggerSecrets', () => {
  it('returns triggerSecrets reported by TriggerSyncService for graph saves', async () => {
    const flow = buildFlow();
    const { sut, triggerSync } = build(flow);
    const secret = 'a'.repeat(64);
    (triggerSync.rebuildForFlow as jest.Mock).mockResolvedValueOnce([{ vertexId: 'wh1', signingSecret: secret }]);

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
    (triggerSync.rebuildForFlow as jest.Mock).mockResolvedValueOnce([]);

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
    const { sut, flowReadRepo } = build(flow);
    (flowReadRepo.findOne as jest.Mock).mockResolvedValueOnce(null);
    const result = await sut.getOwningOrgId('nonexistent-id');
    expect(result).toBeNull();
  });
});

// ─── FlowService.deleteFlow ───────────────────────────────────────────────────

describe('FlowService.deleteFlow', () => {
  it('sets deletedAt and deletedByUserId then emits flow.deleted', async () => {
    const { dataSource } = makeDeleteDataSource(1);
    const events = { sendMessage: jest.fn().mockResolvedValue(undefined), emit: jest.fn().mockReturnValue(true) } as unknown as KFEventEmitterV2;
    const flowReadRepo = { findOne: jest.fn(), find: jest.fn(), findBy: jest.fn() };
    const validator = { validate: jest.fn(), validateStructure: jest.fn(), validateCompleteness: jest.fn(), sanitizeForTemplate: jest.fn() } as unknown as FlowGraphValidator;
    const flowVersionService = { createNewVersion: jest.fn() } as unknown as FlowVersionService;
    const triggerSync = { rebuildForFlow: jest.fn().mockResolvedValue([]) } as unknown as TriggerSyncService;
    const sut = new FlowService(flowReadRepo as never, {} as never, {} as never, dataSource, validator, events, flowVersionService, mockArtifactValidation, triggerSync);

    await sut.deleteFlow(ORG, FLOW_ID, ACTOR);

    expect(events.sendMessage).toHaveBeenCalledWith(
      'flow.deleted',
      expect.objectContaining({
        flowId: FLOW_ID,
        organizationId: ORG,
        deletedByUserId: ACTOR,
      }),
    );
  });

  it('throws NotFoundException when no row is affected (already deleted or not found)', async () => {
    const { dataSource } = makeDeleteDataSource(0);
    const events = { sendMessage: jest.fn(), emit: jest.fn() } as unknown as KFEventEmitterV2;
    const flowReadRepo = { findOne: jest.fn(), find: jest.fn(), findBy: jest.fn() };
    const validator = {} as unknown as FlowGraphValidator;
    const flowVersionService = {} as unknown as FlowVersionService;
    const triggerSync = { rebuildForFlow: jest.fn().mockResolvedValue([]) } as unknown as TriggerSyncService;
    const sut = new FlowService(flowReadRepo as never, {} as never, {} as never, dataSource, validator, events, flowVersionService, mockArtifactValidation, triggerSync);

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
    (dataSource.getRepository as jest.Mock).mockReturnValue({ createQueryBuilder: () => qb });

    const events = { sendMessage: jest.fn().mockResolvedValue(undefined), emit: jest.fn() } as unknown as KFEventEmitterV2;
    const flowReadRepo = { findOne: jest.fn(), find: jest.fn(), findBy: jest.fn() };
    const validator = {} as unknown as FlowGraphValidator;
    const flowVersionService = {} as unknown as FlowVersionService;
    const triggerSync = { rebuildForFlow: jest.fn().mockResolvedValue([]) } as unknown as TriggerSyncService;
    const sut = new FlowService(flowReadRepo as never, {} as never, {} as never, dataSource, validator, events, flowVersionService, mockArtifactValidation, triggerSync);

    await sut.deleteFlow(ORG, FLOW_ID, ACTOR);
    await expect(sut.deleteFlow(ORG, FLOW_ID, ACTOR)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('throws NotFoundException when cross-org (0 affected because WHERE includes orgId)', async () => {
    const { dataSource } = makeDeleteDataSource(0);
    const events = { sendMessage: jest.fn(), emit: jest.fn() } as unknown as KFEventEmitterV2;
    const flowReadRepo = { findOne: jest.fn(), find: jest.fn(), findBy: jest.fn() };
    const validator = {} as unknown as FlowGraphValidator;
    const flowVersionService = {} as unknown as FlowVersionService;
    const triggerSync = { rebuildForFlow: jest.fn().mockResolvedValue([]) } as unknown as TriggerSyncService;
    const sut = new FlowService(flowReadRepo as never, {} as never, {} as never, dataSource, validator, events, flowVersionService, mockArtifactValidation, triggerSync);

    const OTHER_ORG = '12345678-1234-1234-1234-123456789012';
    await expect(sut.deleteFlow(OTHER_ORG, FLOW_ID, ACTOR)).rejects.toBeInstanceOf(NotFoundException);
  });
});

// ─── Read filter: deletedAt IS NULL on every read path ───────────────────────

describe('read paths include deletedAt: IsNull() filter', () => {
  it('findOne queries with deletedAt: IsNull()', async () => {
    const flow = buildFlow();
    const { sut, flowReadRepo } = build(flow);

    await sut.findOne(ORG, FLOW_ID);

    expect(flowReadRepo.findOne).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ deletedAt: IsNull() }),
      }),
    );
  });

  it('listForOrg queries with deletedAt: IsNull()', async () => {
    const flow = buildFlow();
    const { sut, flowReadRepo } = build(flow);

    await sut.listForOrg(ORG);

    expect(flowReadRepo.find).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ deletedAt: IsNull() }),
      }),
    );
  });

  it('getOwningOrgId queries with deletedAt: IsNull()', async () => {
    const flow = buildFlow();
    const { sut, flowReadRepo } = build(flow);

    await sut.getOwningOrgId(FLOW_ID);

    expect(flowReadRepo.findOne).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ deletedAt: IsNull() }),
      }),
    );
  });

  it('update (em.findOne) queries with deletedAt: IsNull()', async () => {
    const flow = buildFlow();
    const { sut, em } = build(flow);

    await sut.update(ORG, FLOW_ID, { name: 'renamed' }, ACTOR);

    expect(em.findOne).toHaveBeenCalledWith(
      Flow,
      expect.objectContaining({
        where: expect.objectContaining({ deletedAt: IsNull() }),
      }),
    );
  });

  it('disable (em.findOne) queries with deletedAt: IsNull()', async () => {
    const activeFlow = buildFlow({ isActive: true });
    const { dataSource, em } = makeDataSource(activeFlow);
    (em.findOne as jest.Mock).mockResolvedValue(activeFlow);
    (em.save as jest.Mock).mockResolvedValue(buildFlow({ isActive: false }));
    const flowReadRepo = { findOne: jest.fn(), find: jest.fn(), findBy: jest.fn() };
    const events = { sendMessage: jest.fn().mockResolvedValue(undefined), emit: jest.fn() } as unknown as KFEventEmitterV2;
    const flowVersionService = { createNewVersion: jest.fn() } as unknown as FlowVersionService;
    const triggerSync = { rebuildForFlow: jest.fn().mockResolvedValue([]) } as unknown as TriggerSyncService;
    const sut = new FlowService(flowReadRepo as never, {} as never, {} as never, dataSource, { validate: jest.fn() } as unknown as FlowGraphValidator, events, flowVersionService, mockArtifactValidation, triggerSync);

    await sut.disable(ORG, FLOW_ID, ACTOR);

    expect(em.findOne).toHaveBeenCalledWith(
      Flow,
      expect.objectContaining({
        where: expect.objectContaining({ deletedAt: IsNull() }),
      }),
    );
  });

  it('enable (em.findOne) queries with deletedAt: IsNull()', async () => {
    const disabledFlow = buildFlow({ isActive: false });
    const { dataSource, em } = makeDataSource(disabledFlow);
    (em.findOne as jest.Mock).mockResolvedValue(disabledFlow);
    (em.save as jest.Mock).mockResolvedValue(buildFlow({ isActive: true }));
    const flowReadRepo = { findOne: jest.fn(), find: jest.fn(), findBy: jest.fn() };
    const events = { sendMessage: jest.fn().mockResolvedValue(undefined), emit: jest.fn() } as unknown as KFEventEmitterV2;
    const flowVersionService = { createNewVersion: jest.fn() } as unknown as FlowVersionService;
    const triggerSync = { rebuildForFlow: jest.fn().mockResolvedValue([]) } as unknown as TriggerSyncService;
    const sut = new FlowService(flowReadRepo as never, {} as never, {} as never, dataSource, { validate: jest.fn() } as unknown as FlowGraphValidator, events, flowVersionService, mockArtifactValidation, triggerSync);

    await sut.enable(ORG, FLOW_ID, ACTOR);

    expect(em.findOne).toHaveBeenCalledWith(
      Flow,
      expect.objectContaining({
        where: expect.objectContaining({ deletedAt: IsNull() }),
      }),
    );
  });
});

// ─── FlowService.rebuildBindings — event emission ────────────────────────────

const SECRET_REF_ID = '11111111-1111-1111-1111-111111111111';
const NODE_ID = 'node-secret-1';

describe('FlowService.rebuildBindings event emission', () => {
  it('emits flow_secret_binding.created for each newly added binding', async () => {
    const flow = buildFlow();
    const { sut, em, events } = build(flow);

    // No pre-existing bindings for this flow.
    (em.find as jest.Mock).mockResolvedValue([]);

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
        organizationId: ORG,
        flowId: FLOW_ID,
        nodeId: NODE_ID,
        secretRefId: SECRET_REF_ID,
        fieldPath: `data.${FAKE_SECRET_INPUT_NAME}`,
      }),
    );
  });

  it('emits flow_secret_binding.deleted for each removed binding', async () => {
    const flow = buildFlow();
    const { sut, em, events } = build(flow);

    // Pre-existing binding that will NOT appear in the new (empty) graph.
    const existingBinding = {
      nodeId: NODE_ID,
      secretRefId: SECRET_REF_ID,
      fieldPath: `data.${FAKE_SECRET_INPUT_NAME}`,
    } as FlowSecretBinding;
    (em.find as jest.Mock).mockResolvedValue([existingBinding]);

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

  it('emits no binding events when the binding set is unchanged', async () => {
    const flow = buildFlow();
    const { sut, em, events } = build(flow);

    // Pre-existing binding identical to what the graph will produce.
    const existingBinding = {
      nodeId: NODE_ID,
      secretRefId: SECRET_REF_ID,
      fieldPath: `data.${FAKE_SECRET_INPUT_NAME}`,
    } as FlowSecretBinding;
    (em.find as jest.Mock).mockResolvedValue([existingBinding]);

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

    expect(events.emit).not.toHaveBeenCalledWith('flow_secret_binding.created', expect.anything());
    expect(events.emit).not.toHaveBeenCalledWith('flow_secret_binding.deleted', expect.anything());
  });
});
