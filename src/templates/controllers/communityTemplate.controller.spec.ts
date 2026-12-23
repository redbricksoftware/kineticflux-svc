import { Test, TestingModule } from '@nestjs/testing';
import { Reflector } from '@nestjs/core';
import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { HTTP_CODE_METADATA } from '@nestjs/common/constants.js';
import {
  PermissionENUM,
  Template,
  TemplateAttributionENUM,
  TemplateReportReasonENUM,
  TemplateReviewStatusENUM,
  TemplateScopeENUM,
  TemplateStatusENUM,
  type CommunityTemplateDetailDTO,
  type CommunityTemplateListResponseDTO,
  type MyCommunityTemplateRowDTO,
  type PublishCommunityTemplateDTO,
  type ReportTemplateDTO,
} from '@kineticflux/shared-dto';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';
import { NO_PERMISSION_CHECK_KEY, PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator.js';
import { REQUIRES_CONSENT_KEY } from '../../consent/decorators/consent.decorators.js';
import { CommunityTemplateService } from '../services/communityTemplate.service.js';
import { TemplateRatingService } from '../services/templateRating.service.js';
import { TemplateReportService } from '../services/templateReport.service.js';
import { CommunityTemplateController } from './communityTemplate.controller.js';
import type { AuthedRequest } from './buildTemplateCaller.js';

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
    pendingMetadata: null,
    pendingReviewStatus: null,
    approvedAt: null,
    ...overrides,
  } as unknown as Template;
}

const BLANKED = [{ nodeId: 'n1', fieldName: 'apiKey' }];
const requestOf = (permission: PermissionENUM) => ({ user: { sub: ACTOR_ID, userPermissions: [{ organizationId: ORG_ID, permissions: [permission] }] } }) as unknown as AuthedRequest;
const USER: RequestUser = { sub: ACTOR_ID, username: 'tester', tokenVersion: 1, userPermissions: [], mustChangePassword: false };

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

function makeAuthedReq(userId = ACTOR_ID): AuthedRequest {
  return { user: { sub: userId, userPermissions: [] } } as unknown as AuthedRequest;
}

// ─── CommunityTemplateController ──────────────────────────────────────────────

describe('CommunityTemplateController', () => {
  let controller: CommunityTemplateController;
  let service: {
    publish: jest.Mock;
    publishUpdate: jest.Mock;
    archive: jest.Mock;
    listMine: jest.Mock;
    listCommunity: jest.Mock;
    getDetail: jest.Mock;
  };
  let ratingService: {
    rate: jest.Mock;
    unrate: jest.Mock;
  };
  let reportService: {
    report: jest.Mock;
  };
  let reflector: Reflector;

  beforeEach(async () => {
    service = {
      publish: jest.fn(),
      publishUpdate: jest.fn(),
      archive: jest.fn(),
      listMine: jest.fn(),
      listCommunity: jest.fn(),
      getDetail: jest.fn(),
    };
    ratingService = {
      rate: jest.fn(),
      unrate: jest.fn(),
    };
    reportService = {
      report: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [CommunityTemplateController],
      providers: [{ provide: CommunityTemplateService, useValue: service }, { provide: TemplateRatingService, useValue: ratingService }, { provide: TemplateReportService, useValue: reportService }, Reflector],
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

    it("GET '' (list, catalog) carries @NoPermissionCheck() (audited) and requires COMMUNITY_TEMPLATES consent — no @RequirePermissions (gated by service-level membership assertion instead)", () => {
      expect(reflector.get(NO_PERMISSION_CHECK_KEY, proto.list)).toBe(true);
      expect(reflector.get(REQUIRES_CONSENT_KEY, proto.list)).toBe('COMMUNITY_TEMPLATES');
      expect(reflector.get(PERMISSIONS_KEY, proto.list)).toBeUndefined();
    });

    it('GET /:templateId (detail, catalog) carries @NoPermissionCheck() (audited) and requires COMMUNITY_TEMPLATES consent — no @RequirePermissions', () => {
      expect(reflector.get(NO_PERMISSION_CHECK_KEY, proto.detail)).toBe(true);
      expect(reflector.get(REQUIRES_CONSENT_KEY, proto.detail)).toBe('COMMUNITY_TEMPLATES');
      expect(reflector.get(PERMISSIONS_KEY, proto.detail)).toBeUndefined();
    });

    it('PUT /:templateId/rating carries @NoPermissionCheck() (audited) and requires COMMUNITY_TEMPLATES consent — no @RequirePermissions (gated by service-level membership assertion)', () => {
      expect(reflector.get(NO_PERMISSION_CHECK_KEY, proto.rate)).toBe(true);
      expect(reflector.get(REQUIRES_CONSENT_KEY, proto.rate)).toBe('COMMUNITY_TEMPLATES');
      expect(reflector.get(PERMISSIONS_KEY, proto.rate)).toBeUndefined();
      expect(reflector.get(HTTP_CODE_METADATA, proto.rate)).toBe(204);
    });

    it('DELETE /:templateId/rating carries @NoPermissionCheck() (audited) and requires COMMUNITY_TEMPLATES consent — no @RequirePermissions', () => {
      expect(reflector.get(NO_PERMISSION_CHECK_KEY, proto.unrate)).toBe(true);
      expect(reflector.get(REQUIRES_CONSENT_KEY, proto.unrate)).toBe('COMMUNITY_TEMPLATES');
      expect(reflector.get(PERMISSIONS_KEY, proto.unrate)).toBeUndefined();
      expect(reflector.get(HTTP_CODE_METADATA, proto.unrate)).toBe(204);
    });

    it('POST /:templateId/report carries @NoPermissionCheck() (audited) and requires COMMUNITY_TEMPLATES consent — no @RequirePermissions', () => {
      expect(reflector.get(NO_PERMISSION_CHECK_KEY, proto.reportTemplate)).toBe(true);
      expect(reflector.get(REQUIRES_CONSENT_KEY, proto.reportTemplate)).toBe('COMMUNITY_TEMPLATES');
      expect(reflector.get(PERMISSIONS_KEY, proto.reportTemplate)).toBeUndefined();
      expect(reflector.get(HTTP_CODE_METADATA, proto.reportTemplate)).toBe(201);
    });
  });

  // ─── publish() ───────────────────────────────────────────────────────────

  describe('publish()', () => {
    it('delegates to service.publish(orgId, user.sub, dto) and maps the result to TemplateRowDTO', async () => {
      const saved = makeTemplate();
      service.publish.mockResolvedValue({ ...saved, blankedFields: BLANKED });
      const dto = makeDTO();

      const result = await controller.publish(ORG_ID, dto, USER, requestOf(PermissionENUM.FLOW_EDIT));

      expect(service.publish).toHaveBeenCalledWith(ORG_ID, ACTOR_ID, dto, true);
      expect(result.blankedFields).toEqual(BLANKED);
      await controller.publish(ORG_ID, dto, USER, requestOf(PermissionENUM.FLOW_READ));
      expect(service.publish).toHaveBeenLastCalledWith(ORG_ID, ACTOR_ID, dto, false);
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
      await expect(controller.publish(ORG_ID, makeDTO(), USER, requestOf(PermissionENUM.FLOW_EDIT))).rejects.toBeInstanceOf(ConflictException);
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
      service.publishUpdate.mockResolvedValue({ ...saved, blankedFields: BLANKED });
      const dto = makeDTO({ name: 'Updated' });

      const result = await controller.publishUpdate(ORG_ID, TEMPLATE_ID, dto, USER, requestOf(PermissionENUM.FLOW_EDIT));

      expect(service.publishUpdate).toHaveBeenCalledWith(ORG_ID, ACTOR_ID, TEMPLATE_ID, dto, true);
      expect(result.blankedFields).toEqual(BLANKED);
      await controller.publishUpdate(ORG_ID, TEMPLATE_ID, dto, USER, requestOf(PermissionENUM.FLOW_READ));
      expect(service.publishUpdate).toHaveBeenLastCalledWith(ORG_ID, ACTOR_ID, TEMPLATE_ID, dto, false);
      expect(result).toEqual(expect.objectContaining({ templateId: saved.templateId, name: saved.name }));
    });

    it('propagates NotFoundException from the service', async () => {
      service.publishUpdate.mockRejectedValue(new NotFoundException());
      await expect(controller.publishUpdate(ORG_ID, TEMPLATE_ID, makeDTO(), USER, requestOf(PermissionENUM.FLOW_EDIT))).rejects.toBeInstanceOf(NotFoundException);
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

  // ─── list() ──────────────────────────────────────────────────────────────

  describe('list()', () => {
    it('delegates to service.listCommunity(orgId, caller, limit, cursor) and returns its result verbatim', async () => {
      const response: CommunityTemplateListResponseDTO = { items: [], nextCursor: null };
      service.listCommunity.mockResolvedValue(response);
      const req = makeAuthedReq(ACTOR_ID);

      const result = await controller.list(ORG_ID, req, { limit: 10, cursor: 'abc' });

      expect(service.listCommunity).toHaveBeenCalledWith(ORG_ID, expect.objectContaining({ userId: ACTOR_ID }), 10, 'abc');
      expect(result).toEqual(response);
    });

    it('propagates ForbiddenException from the service (non-member org)', async () => {
      service.listCommunity.mockRejectedValue(new ForbiddenException());
      await expect(controller.list(ORG_ID, makeAuthedReq(), {})).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  // ─── detail() ────────────────────────────────────────────────────────────

  describe('detail()', () => {
    it('delegates to service.getDetail(orgId, caller, templateId) and returns its result verbatim', async () => {
      const detail: CommunityTemplateDetailDTO = {
        templateId: TEMPLATE_ID,
        name: 'X',
        description: null,
        icon: null,
        gradient: null,
        categories: [],
        attributionLabel: null,
        installCount: 0,
        thumbsUpCount: 0,
        viewerHasThumbsUp: false,
        approvedAt: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        nodes: [],
        edges: [],
      };
      service.getDetail.mockResolvedValue(detail);
      const req = makeAuthedReq(ACTOR_ID);

      const result = await controller.detail(ORG_ID, TEMPLATE_ID, req);

      expect(service.getDetail).toHaveBeenCalledWith(ORG_ID, expect.objectContaining({ userId: ACTOR_ID }), TEMPLATE_ID);
      expect(result).toEqual(detail);
    });

    it('propagates NotFoundException from the service (not LIVE / missing)', async () => {
      service.getDetail.mockRejectedValue(new NotFoundException());
      await expect(controller.detail(ORG_ID, TEMPLATE_ID, makeAuthedReq())).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  // ─── rate() ──────────────────────────────────────────────────────────────

  describe('rate()', () => {
    it('delegates to ratingService.rate(orgId, caller, templateId) and returns void', async () => {
      ratingService.rate.mockResolvedValue(undefined);
      const req = makeAuthedReq(ACTOR_ID);

      const result = await controller.rate(ORG_ID, TEMPLATE_ID, req);

      expect(ratingService.rate).toHaveBeenCalledWith(ORG_ID, expect.objectContaining({ userId: ACTOR_ID }), TEMPLATE_ID);
      expect(result).toBeUndefined();
    });

    it('propagates ForbiddenException from the service (non-member org)', async () => {
      ratingService.rate.mockRejectedValue(new ForbiddenException());
      await expect(controller.rate(ORG_ID, TEMPLATE_ID, makeAuthedReq())).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('propagates NotFoundException from the service (not a LIVE community template)', async () => {
      ratingService.rate.mockRejectedValue(new NotFoundException());
      await expect(controller.rate(ORG_ID, TEMPLATE_ID, makeAuthedReq())).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  // ─── unrate() ────────────────────────────────────────────────────────────

  describe('unrate()', () => {
    it('delegates to ratingService.unrate(orgId, caller, templateId) and returns void', async () => {
      ratingService.unrate.mockResolvedValue(undefined);
      const req = makeAuthedReq(ACTOR_ID);

      const result = await controller.unrate(ORG_ID, TEMPLATE_ID, req);

      expect(ratingService.unrate).toHaveBeenCalledWith(ORG_ID, expect.objectContaining({ userId: ACTOR_ID }), TEMPLATE_ID);
      expect(result).toBeUndefined();
    });

    it('propagates ForbiddenException from the service (non-member org)', async () => {
      ratingService.unrate.mockRejectedValue(new ForbiddenException());
      await expect(controller.unrate(ORG_ID, TEMPLATE_ID, makeAuthedReq())).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  // ─── reportTemplate() ────────────────────────────────────────────────────

  describe('reportTemplate()', () => {
    function makeReportDTO(overrides: Partial<ReportTemplateDTO> = {}): ReportTemplateDTO {
      return { reason: TemplateReportReasonENUM.MALICIOUS, note: 'sketchy', ...overrides };
    }

    it('delegates to reportService.report(orgId, caller, templateId, dto) and returns void', async () => {
      reportService.report.mockResolvedValue(undefined);
      const req = makeAuthedReq(ACTOR_ID);
      const dto = makeReportDTO();

      const result = await controller.reportTemplate(ORG_ID, TEMPLATE_ID, dto, req);

      expect(reportService.report).toHaveBeenCalledWith(ORG_ID, expect.objectContaining({ userId: ACTOR_ID }), TEMPLATE_ID, dto);
      expect(result).toBeUndefined();
    });

    it('propagates ForbiddenException from the service (non-member org)', async () => {
      reportService.report.mockRejectedValue(new ForbiddenException());
      await expect(controller.reportTemplate(ORG_ID, TEMPLATE_ID, makeReportDTO(), makeAuthedReq())).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('propagates NotFoundException from the service (not a LIVE community template)', async () => {
      reportService.report.mockRejectedValue(new NotFoundException());
      await expect(controller.reportTemplate(ORG_ID, TEMPLATE_ID, makeReportDTO(), makeAuthedReq())).rejects.toBeInstanceOf(NotFoundException);
    });

    it('propagates ConflictException from the service (duplicate open report)', async () => {
      reportService.report.mockRejectedValue(new ConflictException());
      await expect(controller.reportTemplate(ORG_ID, TEMPLATE_ID, makeReportDTO(), makeAuthedReq())).rejects.toBeInstanceOf(ConflictException);
    });
  });
});
