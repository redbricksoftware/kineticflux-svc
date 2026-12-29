import { Test, TestingModule } from '@nestjs/testing';
import { Reflector } from '@nestjs/core';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { PermissionENUM, Template, TemplateScopeENUM, TemplateStatusENUM } from '@kineticflux/shared-dto';
import type { Request as ExpressRequest } from 'express';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator.js';
import { TemplateService, type TemplateCaller } from '../services/template.service.js';
import { OrgTemplateController } from './orgTemplate.controller.js';

// ─── Fixtures ──────────────────────────────────────────────────────────────────

const ACTOR_ID = '00000000-0000-0000-0000-000000000001';
const ORG_ID = '00000000-0000-0000-0000-000000000010';
const OTHER_ORG_ID = '00000000-0000-0000-0000-000000000099';
const TEMPLATE_ID = '00000000-0000-0000-0000-000000000002';
const FLOW_ID = '00000000-0000-0000-0000-000000000003';

function makeTemplate(overrides: Partial<Template> = {}): Template {
  return {
    templateId: TEMPLATE_ID,
    scope: TemplateScopeENUM.ORG,
    name: 'Org Template',
    organizationId: ORG_ID,
    description: null,
    icon: null,
    gradient: null,
    nodes: [],
    edges: [],
    categories: [],
    status: TemplateStatusENUM.ACTIVE,
    createdBy: ACTOR_ID,
    updatedBy: ACTOR_ID,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
    ...overrides,
  } as unknown as Template;
}

type AuthedRequest = ExpressRequest & {
  user: { sub: string; userPermissions?: Array<{ organizationId: string | null; permissions: PermissionENUM[] }> };
};

function makeAuthedReq(userId = ACTOR_ID, perms: Array<{ organizationId: string | null; permissions: PermissionENUM[] }> = []): AuthedRequest {
  return { user: { sub: userId, userPermissions: perms } } as unknown as AuthedRequest;
}

const ORG_MEMBER_REQ = makeAuthedReq(ACTOR_ID, [
  {
    organizationId: ORG_ID,
    permissions: [PermissionENUM.TEMPLATE_CREATE_ORG, PermissionENUM.FLOW_EDIT, PermissionENUM.TEMPLATE_EDIT],
  },
]);

// ─── OrgTemplateController ────────────────────────────────────────────────────

describe('OrgTemplateController', () => {
  let controller: OrgTemplateController;
  let service: {
    list: jest.Mock;
    get: jest.Mock;
    create: jest.Mock<Promise<Template>, [unknown, TemplateCaller]>;
    update: jest.Mock;
    patch: jest.Mock;
    archive: jest.Mock;
    unarchive: jest.Mock;
    delete: jest.Mock;
  };
  let reflector: Reflector;

  beforeEach(async () => {
    service = {
      list: jest.fn(),
      get: jest.fn(),
      create: jest.fn<Promise<Template>, [unknown, TemplateCaller]>(),
      update: jest.fn(),
      patch: jest.fn(),
      archive: jest.fn(),
      unarchive: jest.fn(),
      delete: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [OrgTemplateController],
      providers: [{ provide: TemplateService, useValue: service }, Reflector],
    }).compile();

    controller = module.get(OrgTemplateController);
    reflector = module.get(Reflector);
  });

  // ─── Permissions metadata ─────────────────────────────────────────────────

  describe('permissions metadata', () => {
    it('POST /organizations/:orgId/templates requires TEMPLATE_CREATE_ORG', () => {
      const proto = OrgTemplateController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.createOrg);
      expect(perms).toContain(PermissionENUM.TEMPLATE_CREATE_ORG);
    });
  });

  // ─── createOrg() ──────────────────────────────────────────────────────────

  describe('createOrg()', () => {
    const validBody = {
      sourceFlowId: FLOW_ID,
      name: 'Org Template',
      scope: TemplateScopeENUM.ORG,
    };

    it('delegates to service.create with ORG scope and orgId from path', async () => {
      const saved = makeTemplate();
      service.create.mockResolvedValue(saved);

      const result = await controller.createOrg(ORG_ID, validBody, ORG_MEMBER_REQ);

      expect(service.create).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: TemplateScopeENUM.ORG,
          organizationId: ORG_ID,
        }),
        expect.objectContaining({ userId: ACTOR_ID }),
      );
      expect(result).toEqual(saved);
    });

    it('accepts body.organizationId matching path :orgId', async () => {
      const saved = makeTemplate();
      service.create.mockResolvedValue(saved);

      await controller.createOrg(ORG_ID, { ...validBody, organizationId: ORG_ID }, ORG_MEMBER_REQ);

      expect(service.create).toHaveBeenCalledWith(expect.objectContaining({ organizationId: ORG_ID }), expect.anything());
    });

    it('throws BadRequestException when scope is not ORG', async () => {
      await expect(controller.createOrg(ORG_ID, { ...validBody, scope: TemplateScopeENUM.PLATFORM }, ORG_MEMBER_REQ)).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException when body.organizationId does not match path :orgId', async () => {
      await expect(controller.createOrg(ORG_ID, { ...validBody, organizationId: OTHER_ORG_ID }, ORG_MEMBER_REQ)).rejects.toThrow(BadRequestException);
    });

    it('propagates ForbiddenException from service', async () => {
      service.create.mockRejectedValue(new ForbiddenException());
      await expect(controller.createOrg(ORG_ID, validBody, ORG_MEMBER_REQ)).rejects.toThrow(ForbiddenException);
    });
  });

  // ─── buildTemplateCaller integration ──────────────────────────────────────

  describe('buildTemplateCaller (via createOrg)', () => {
    it('sets membershipOrgIds from req.user.userPermissions', async () => {
      service.create.mockImplementation((_dto, caller) => {
        expect(caller.membershipOrgIds).toContain(ORG_ID);
        return Promise.resolve(makeTemplate());
      });

      await controller.createOrg(ORG_ID, { sourceFlowId: FLOW_ID, name: 'T', scope: TemplateScopeENUM.ORG }, ORG_MEMBER_REQ);
    });

    it('has the rights of the target during impersonation, under the id of the administrator (svc-1003-02)', async () => {
      const req = makeAuthedReq(ACTOR_ID, [{ organizationId: null, permissions: [PermissionENUM.PLATFORM_ADMIN] }]);
      const impersonation = { effectiveUserId: 'target', effectiveUserPermissions: [{ organizationId: ORG_ID, permissions: [PermissionENUM.TEMPLATE_CREATE_ORG] }] };
      service.create.mockResolvedValue(makeTemplate());
      await controller.createOrg(ORG_ID, { sourceFlowId: FLOW_ID, name: 'T', scope: TemplateScopeENUM.ORG }, Object.assign(req, { impersonation }) as never);
      const caller = service.create.mock.calls[0][1];
      expect([caller.userId, caller.actingUserId, caller.hasPlatformPermission(PermissionENUM.PLATFORM_ADMIN), caller.membershipOrgIds]).toEqual([ACTOR_ID, 'target', false, [ORG_ID]]);
    });

    it('hasPlatformPermission returns true for platform-level permission', async () => {
      const adminReq = makeAuthedReq(ACTOR_ID, [{ organizationId: null, permissions: [PermissionENUM.PLATFORM_ADMIN] }]);

      service.create.mockImplementation((_dto, caller) => {
        expect(caller.hasPlatformPermission(PermissionENUM.PLATFORM_ADMIN)).toBe(true);
        expect(caller.hasPlatformPermission(PermissionENUM.TEMPLATE_CREATE_ORG)).toBe(false);
        return Promise.resolve(makeTemplate());
      });

      // Force scope to pass the guard — set body to ORG, admin may still hold membership check later
      // This is testing the caller construction, not service auth logic
      await controller.createOrg(ORG_ID, { sourceFlowId: FLOW_ID, name: 'T', scope: TemplateScopeENUM.ORG }, adminReq);
    });
  });
});
