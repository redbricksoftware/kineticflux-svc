import 'reflect-metadata';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants.js';
import { ConflictException, NotFoundException, RequestMethod } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { Reflector } from '@nestjs/core';
import {
  PermissionENUM,
  TemplateAttributionENUM,
  TemplateReportReasonENUM,
  TemplateReportStatusENUM,
  TemplateReviewStatusENUM,
  TemplateScopeENUM,
  TemplateStatusENUM,
  type AdminCommunityTemplateRowDTO,
  type Template,
  type TemplateReportRowDTO,
} from '@kineticflux/shared-dto';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator.js';
import { REQUIRES_CONSENT_KEY } from '../../consent/decorators/consent.decorators.js';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';
import { CommunityTemplateReviewService } from '../services/communityTemplateReview.service.js';
import { CommunityTemplateAdminController } from './communityTemplateAdmin.controller.js';

const ADMIN_ID = '00000000-0000-0000-0000-000000000001';
const TPL_ID = '00000000-0000-0000-0000-000000000002';
const ORG_ID = '00000000-0000-0000-0000-000000000003';
const REPORT_ID = '00000000-0000-0000-0000-000000000004';
const PUBLISHER_ID = '00000000-0000-0000-0000-000000000005';

function makeUser(userId = ADMIN_ID): RequestUser {
  return { sub: userId, username: 'admin', tokenVersion: 1, userPermissions: [], mustChangePassword: false };
}

function makeAdminRow(overrides: Partial<AdminCommunityTemplateRowDTO> = {}): AdminCommunityTemplateRowDTO {
  return {
    templateId: TPL_ID,
    name: 'Community Template',
    description: null,
    organizationId: ORG_ID,
    organizationName: 'Acme Rockets',
    publishedByUserId: PUBLISHER_ID,
    attribution: TemplateAttributionENUM.ANONYMOUS,
    reviewStatus: TemplateReviewStatusENUM.PENDING_REVIEW,
    pendingReviewStatus: null,
    scanVerdict: null,
    pendingScanVerdict: null,
    pendingMetadata: null,
    reviewNote: null,
    installCount: 0,
    reportCount: 0,
    openReportOrgCount: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeTemplate(overrides: Partial<Template> = {}): Template {
  return {
    templateId: TPL_ID,
    scope: TemplateScopeENUM.COMMUNITY,
    organizationId: ORG_ID,
    organization: null,
    name: 'Community Template',
    description: null,
    icon: null,
    gradient: null,
    nodes: [],
    edges: [],
    createdBy: PUBLISHER_ID,
    updatedBy: null,
    status: TemplateStatusENUM.ACTIVE,
    categories: [],
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
    lockVersion: 1,
    aiSummary: null,
    aiUsageNotes: null,
    publishedByUserId: PUBLISHER_ID,
    attribution: TemplateAttributionENUM.ANONYMOUS,
    reviewStatus: TemplateReviewStatusENUM.LIVE,
    scanVerdict: null,
    sourceFlowId: 'flow-1',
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

function makeReportRow(overrides: Partial<TemplateReportRowDTO> = {}): TemplateReportRowDTO {
  return {
    reportId: REPORT_ID,
    templateId: TPL_ID,
    reportedByUserId: 'reporter-1',
    organizationId: ORG_ID,
    reason: TemplateReportReasonENUM.MALICIOUS,
    note: null,
    status: TemplateReportStatusENUM.OPEN,
    resolvedByUserId: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

interface ReviewServiceMock {
  listQueue: jest.Mock;
  approve: jest.Mock;
  reject: jest.Mock;
  suspend: jest.Mock;
  reinstate: jest.Mock;
  listReports: jest.Mock;
  resolveReport: jest.Mock;
}

describe('CommunityTemplateAdminController', () => {
  let controller: CommunityTemplateAdminController;
  let service: ReviewServiceMock;
  let reflector: Reflector;

  beforeEach(async () => {
    service = {
      listQueue: jest.fn(),
      approve: jest.fn(),
      reject: jest.fn(),
      suspend: jest.fn(),
      reinstate: jest.fn(),
      listReports: jest.fn(),
      resolveReport: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [CommunityTemplateAdminController],
      providers: [{ provide: CommunityTemplateReviewService, useValue: service }, Reflector],
    }).compile();

    controller = module.get(CommunityTemplateAdminController);
    reflector = module.get(Reflector);
  });

  describe('permissions metadata', () => {
    it('requires PLATFORM_ADMIN on the whole controller (class-level @RequirePermissions)', () => {
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, CommunityTemplateAdminController);
      expect(perms).toEqual([PermissionENUM.PLATFORM_ADMIN]);
    });

    it('carries no @RequiresConsent metadata — /admin/* routes have no :orgId for the consent guard to gate on', () => {
      const consentKey = Reflect.getMetadata(REQUIRES_CONSENT_KEY, CommunityTemplateAdminController) as unknown;
      expect(consentKey).toBeUndefined();
    });
  });

  describe('route inventory', () => {
    const EXPECTED: Array<{ method: RequestMethod; path: string }> = [
      { method: RequestMethod.GET, path: '/' },
      { method: RequestMethod.POST, path: ':templateId/approve' },
      { method: RequestMethod.POST, path: ':templateId/reject' },
      { method: RequestMethod.POST, path: ':templateId/suspend' },
      { method: RequestMethod.POST, path: ':templateId/reinstate' },
      { method: RequestMethod.GET, path: ':templateId/reports' },
      { method: RequestMethod.POST, path: 'reports/:reportId/resolve' },
    ];

    it('mounts at admin/templates/review (no :orgId segment)', () => {
      const base = Reflect.getMetadata(PATH_METADATA, CommunityTemplateAdminController) as string;
      expect(base).toBe('admin/templates/review');
    });

    it('registers exactly the expected method+path pairs', () => {
      const proto = CommunityTemplateAdminController.prototype as unknown as Record<string, unknown>;
      const handlerNames = Object.getOwnPropertyNames(proto).filter((n) => n !== 'constructor');
      const actual = handlerNames.map((name) => {
        const handler = proto[name] as object;
        return { method: Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod, path: Reflect.getMetadata(PATH_METADATA, handler) as string };
      });

      expect(actual).toHaveLength(EXPECTED.length);
      for (const expected of EXPECTED) {
        expect(actual).toContainEqual(expected);
      }
    });
  });

  describe('list()', () => {
    it('delegates to service.listQueue()', async () => {
      const rows = [makeAdminRow()];
      service.listQueue.mockResolvedValue(rows);

      const result = await controller.list();

      expect(service.listQueue).toHaveBeenCalledWith();
      expect(result).toEqual(rows);
    });
  });

  describe('approve()', () => {
    it('delegates to service.approve(templateId, user.sub)', async () => {
      const saved = makeTemplate({ reviewStatus: TemplateReviewStatusENUM.LIVE });
      service.approve.mockResolvedValue(saved);

      const result = await controller.approve(TPL_ID, makeUser());

      expect(service.approve).toHaveBeenCalledWith(TPL_ID, ADMIN_ID);
      expect(result).toEqual(saved);
    });

    it('propagates ConflictException from the service', async () => {
      service.approve.mockRejectedValue(new ConflictException());
      await expect(controller.approve(TPL_ID, makeUser())).rejects.toThrow(ConflictException);
    });

    it('propagates NotFoundException from the service', async () => {
      service.approve.mockRejectedValue(new NotFoundException());
      await expect(controller.approve(TPL_ID, makeUser())).rejects.toThrow(NotFoundException);
    });
  });

  describe('reject()', () => {
    it('delegates to service.reject(templateId, user.sub, body.reason)', async () => {
      const saved = makeTemplate({ reviewStatus: TemplateReviewStatusENUM.REJECTED, reviewNote: 'bad flow' });
      service.reject.mockResolvedValue(saved);

      const result = await controller.reject(TPL_ID, { reason: 'bad flow' }, makeUser());

      expect(service.reject).toHaveBeenCalledWith(TPL_ID, ADMIN_ID, 'bad flow');
      expect(result).toEqual(saved);
    });

    it('propagates ConflictException from the service', async () => {
      service.reject.mockRejectedValue(new ConflictException());
      await expect(controller.reject(TPL_ID, { reason: 'x' }, makeUser())).rejects.toThrow(ConflictException);
    });
  });

  describe('suspend()', () => {
    it('delegates to service.suspend(templateId, user.sub)', async () => {
      const saved = makeTemplate({ reviewStatus: TemplateReviewStatusENUM.SUSPENDED });
      service.suspend.mockResolvedValue(saved);

      const result = await controller.suspend(TPL_ID, makeUser());

      expect(service.suspend).toHaveBeenCalledWith(TPL_ID, ADMIN_ID);
      expect(result).toEqual(saved);
    });

    it('propagates ConflictException from the service', async () => {
      service.suspend.mockRejectedValue(new ConflictException());
      await expect(controller.suspend(TPL_ID, makeUser())).rejects.toThrow(ConflictException);
    });
  });

  describe('reinstate()', () => {
    it('delegates to service.reinstate(templateId, user.sub)', async () => {
      const saved = makeTemplate({ reviewStatus: TemplateReviewStatusENUM.LIVE });
      service.reinstate.mockResolvedValue(saved);

      const result = await controller.reinstate(TPL_ID, makeUser());

      expect(service.reinstate).toHaveBeenCalledWith(TPL_ID, ADMIN_ID);
      expect(result).toEqual(saved);
    });

    it('propagates ConflictException from the service', async () => {
      service.reinstate.mockRejectedValue(new ConflictException());
      await expect(controller.reinstate(TPL_ID, makeUser())).rejects.toThrow(ConflictException);
    });
  });

  describe('listReports()', () => {
    it('delegates to service.listReports(templateId)', async () => {
      const rows = [makeReportRow()];
      service.listReports.mockResolvedValue(rows);

      const result = await controller.listReports(TPL_ID);

      expect(service.listReports).toHaveBeenCalledWith(TPL_ID);
      expect(result).toEqual(rows);
    });
  });

  describe('resolveReport()', () => {
    it('delegates to service.resolveReport(reportId, user.sub)', async () => {
      const resolved = makeReportRow({ status: TemplateReportStatusENUM.RESOLVED, resolvedByUserId: ADMIN_ID });
      service.resolveReport.mockResolvedValue(resolved);

      const result = await controller.resolveReport(REPORT_ID, makeUser());

      expect(service.resolveReport).toHaveBeenCalledWith(REPORT_ID, ADMIN_ID);
      expect(result).toEqual(resolved);
    });

    it('propagates NotFoundException from the service', async () => {
      service.resolveReport.mockRejectedValue(new NotFoundException());
      await expect(controller.resolveReport(REPORT_ID, makeUser())).rejects.toThrow(NotFoundException);
    });
  });
});
