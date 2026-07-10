import { jest as jestEsm } from '@jest/globals';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { In, QueryFailedError, Relation, Repository } from 'typeorm';
import type { Category, Flow, FlowVersion, Organization, PublishCommunityTemplateDTO, StandardFields, Template, User } from '@kineticflux/shared-dto';
import { TemplateAttributionENUM, TemplateReviewStatusENUM, TemplateScopeENUM, TemplateStatusENUM } from '@kineticflux/shared-dto';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { CommunityTemplateService as CommunityTemplateServiceType } from './communityTemplate.service.js';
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

// ─── Test suite ───────────────────────────────────────────────────────────────

interface MockTemplateWrite {
  findOne: jest.Mock;
  save: jest.Mock;
}
interface MockTemplateRead {
  find: jest.Mock;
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
  let events: MockEvents;

  beforeEach(() => {
    applyBlanking.mockReset();
    applyBlanking.mockImplementation((nodes: unknown) => nodes);

    templateWrite = { findOne: jest.fn(), save: jest.fn() };
    templateRead = { find: jest.fn() };
    flowRead = { findOne: jest.fn().mockResolvedValue(makeFlow()) };
    flowVersionRead = { findOne: jest.fn().mockResolvedValue(makeFlowVersion()) };
    categoryRead = { findBy: jest.fn().mockResolvedValue([]) };
    events = { sendMessage: jest.fn().mockResolvedValue(undefined) };

    service = new CommunityTemplateService(
      templateWrite as unknown as Repository<Template>,
      templateRead as unknown as Repository<Template>,
      flowRead as unknown as Repository<Flow>,
      flowVersionRead as unknown as Repository<FlowVersion>,
      categoryRead as unknown as Repository<Category>,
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

      expect(applyBlanking).toHaveBeenCalledWith(sourceNodes, dto.blankedFields);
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

    it('LIVE row: stages blanked pendingNodes/pendingEdges, pendingReviewStatus=SCANNING, pendingScanVerdict=null; applies metadata immediately; emits {mode: UPDATE}', async () => {
      const live = makeTemplate({ reviewStatus: TemplateReviewStatusENUM.LIVE, pendingReviewStatus: null, name: 'Old Name' });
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
      expect(result.name).toBe('Updated Name');
      expect(result.description).toBe('new desc');
      expect(result.icon).toBe('new-icon');
      expect(result.gradient).toBe('2');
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
  });
});
