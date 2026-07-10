import { Test, TestingModule } from '@nestjs/testing';
import { Reflector } from '@nestjs/core';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { PermissionENUM, Template, TemplateAttributionENUM, TemplateReviewStatusENUM, TemplateScopeENUM, TemplateStatusENUM, type MyCommunityTemplateRowDTO, type PublishCommunityTemplateDTO } from '@kineticflux/shared-dto';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator.js';
import { REQUIRES_CONSENT_KEY } from '../../consent/decorators/consent.decorators.js';
import { CommunityTemplateService } from '../services/communityTemplate.service.js';
import { CommunityTemplateController } from './communityTemplate.controller.js';

// ─── Fixtures ──────────────────────────────────────────────────────────────────

const ACTOR_ID = '00000000-0000-0000-0000-000000000001';
const ORG_ID = '00000000-0000-0000-0000-000000000010';
const TEMPLATE_ID = '00000000-0000-0000-0000-000000000002';
const FLOW_ID = '00000000-0000-0000-0000-000000000003';

function makeTemplate(overrides: Partial<Template> = {}): Template {
  return {
    templateId: TEMPLATE_ID,
    scope: TemplateScopeENUM.COMMUNITY,
    name: 'Community Template',
    organizationId: ORG_ID,
    description: null,
    icon: null,
    gradient: null,
    nodes: [],
    edges: [],
    categories: [],
    status: TemplateStatusENUM.ACTIVE,
    aiSummary: null,
    aiUsageNotes: null,
    lockVersion: 1,
    createdBy: ACTOR_ID,
    updatedBy: ACTOR_ID,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
    publishedByUserId: ACTOR_ID,
    attribution: TemplateAttributionENUM.ANONYMOUS,
    reviewStatus: TemplateReviewStatusENUM.SCANNING,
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
  } as unknown as Template;
}

const USER: RequestUser = { sub: ACTOR_ID, username: 'tester', tokenVersion: 1, userPermissions: [] };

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

// ─── CommunityTemplateController ──────────────────────────────────────────────

describe('CommunityTemplateController', () => {
  let controller: CommunityTemplateController;
  let service: {
    publish: jest.Mock;
    publishUpdate: jest.Mock;
    archive: jest.Mock;
    listMine: jest.Mock;
  };
  let reflector: Reflector;

  beforeEach(async () => {
    service = {
      publish: jest.fn(),
      publishUpdate: jest.fn(),
      archive: jest.fn(),
      listMine: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [CommunityTemplateController],
      providers: [{ provide: CommunityTemplateService, useValue: service }, Reflector],
    }).compile();

    controller = module.get(CommunityTemplateController);
    reflector = module.get(Reflector);
  });

  // ─── route metadata ────────────────────────────────────────────────────────

  describe('route metadata', () => {
    const proto = CommunityTemplateController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;

    it('POST / (publish) requires TEMPLATE_CREATE_ORG and COMMUNITY_TEMPLATES consent', () => {
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.publish);
      expect(perms).toContain(PermissionENUM.TEMPLATE_CREATE_ORG);
      expect(reflector.get(REQUIRES_CONSENT_KEY, proto.publish)).toBe('COMMUNITY_TEMPLATES');
    });

    it('GET /mine requires TEMPLATE_CREATE_ORG and carries NO consent requirement', () => {
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.listMine);
      expect(perms).toContain(PermissionENUM.TEMPLATE_CREATE_ORG);
      expect(reflector.get(REQUIRES_CONSENT_KEY, proto.listMine)).toBeUndefined();
    });

    it('POST /:templateId/publish-update requires TEMPLATE_CREATE_ORG and COMMUNITY_TEMPLATES consent', () => {
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.publishUpdate);
      expect(perms).toContain(PermissionENUM.TEMPLATE_CREATE_ORG);
      expect(reflector.get(REQUIRES_CONSENT_KEY, proto.publishUpdate)).toBe('COMMUNITY_TEMPLATES');
    });

    it('POST /:templateId/archive requires TEMPLATE_CREATE_ORG and carries NO consent requirement', () => {
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.archive);
      expect(perms).toContain(PermissionENUM.TEMPLATE_CREATE_ORG);
      expect(reflector.get(REQUIRES_CONSENT_KEY, proto.archive)).toBeUndefined();
    });
  });

  // ─── publish() ───────────────────────────────────────────────────────────

  describe('publish()', () => {
    it('delegates to service.publish(orgId, user.sub, dto) and maps the result to TemplateRowDTO', async () => {
      const saved = makeTemplate();
      service.publish.mockResolvedValue(saved);
      const dto = makeDTO();

      const result = await controller.publish(ORG_ID, dto, USER);

      expect(service.publish).toHaveBeenCalledWith(ORG_ID, ACTOR_ID, dto);
      expect(result).toEqual(
        expect.objectContaining({
          templateId: saved.templateId,
          scope: saved.scope,
          organizationId: saved.organizationId,
          name: saved.name,
        }),
      );
      // TemplateRowDTO must not leak community-only fields such as reviewStatus.
      expect(result).not.toHaveProperty('reviewStatus');
    });

    it('propagates ConflictException from the service', async () => {
      service.publish.mockRejectedValue(new ConflictException());
      await expect(controller.publish(ORG_ID, makeDTO(), USER)).rejects.toBeInstanceOf(ConflictException);
    });
  });

  // ─── listMine() ──────────────────────────────────────────────────────────

  describe('listMine()', () => {
    it('delegates to service.listMine(orgId) and returns its result verbatim', async () => {
      const rows: MyCommunityTemplateRowDTO[] = [
        {
          templateId: TEMPLATE_ID,
          name: 'X',
          description: null,
          status: TemplateStatusENUM.ACTIVE,
          reviewStatus: TemplateReviewStatusENUM.LIVE,
          pendingReviewStatus: null,
          reviewNote: null,
          attribution: TemplateAttributionENUM.ANONYMOUS,
          installCount: 0,
          reportCount: 0,
          thumbsUpCount: 0,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ];
      service.listMine.mockResolvedValue(rows);

      const result = await controller.listMine(ORG_ID);

      expect(service.listMine).toHaveBeenCalledWith(ORG_ID);
      expect(result).toEqual(rows);
    });
  });

  // ─── publishUpdate() ─────────────────────────────────────────────────────

  describe('publishUpdate()', () => {
    it('delegates to service.publishUpdate(orgId, user.sub, templateId, dto) and maps the result to TemplateRowDTO', async () => {
      const saved = makeTemplate({ reviewStatus: TemplateReviewStatusENUM.SCANNING });
      service.publishUpdate.mockResolvedValue(saved);
      const dto = makeDTO({ name: 'Updated' });

      const result = await controller.publishUpdate(ORG_ID, TEMPLATE_ID, dto, USER);

      expect(service.publishUpdate).toHaveBeenCalledWith(ORG_ID, ACTOR_ID, TEMPLATE_ID, dto);
      expect(result).toEqual(expect.objectContaining({ templateId: saved.templateId, name: saved.name }));
    });

    it('propagates NotFoundException from the service', async () => {
      service.publishUpdate.mockRejectedValue(new NotFoundException());
      await expect(controller.publishUpdate(ORG_ID, TEMPLATE_ID, makeDTO(), USER)).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  // ─── archive() ───────────────────────────────────────────────────────────

  describe('archive()', () => {
    it('delegates to service.archive(orgId, user.sub, templateId) and returns void', async () => {
      service.archive.mockResolvedValue(undefined);

      const result = await controller.archive(ORG_ID, TEMPLATE_ID, USER);

      expect(service.archive).toHaveBeenCalledWith(ORG_ID, ACTOR_ID, TEMPLATE_ID);
      expect(result).toBeUndefined();
    });

    it('propagates NotFoundException from the service', async () => {
      service.archive.mockRejectedValue(new NotFoundException());
      await expect(controller.archive(ORG_ID, TEMPLATE_ID, USER)).rejects.toBeInstanceOf(NotFoundException);
    });
  });
});
