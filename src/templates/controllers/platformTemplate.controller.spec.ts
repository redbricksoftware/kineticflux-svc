import { Test, TestingModule } from '@nestjs/testing';
import { Reflector } from '@nestjs/core';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { PermissionENUM, Template, TemplateScopeENUM, TemplateStatusENUM } from '@kineticflux/shared-dto';
import type { Request as ExpressRequest } from 'express';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator.js';
import { TemplateService } from '../services/template.service.js';
import { PlatformTemplateController } from './platformTemplate.controller.js';
import { PlatformTemplateReadController } from './platformTemplateRead.controller.js';

// ─── Fixtures ──────────────────────────────────────────────────────────────────

const ACTOR_ID = '00000000-0000-0000-0000-000000000001';
const ORG_ID = '00000000-0000-0000-0000-000000000010';
const TEMPLATE_ID = '00000000-0000-0000-0000-000000000002';
const FLOW_ID = '00000000-0000-0000-0000-000000000003';

function makeTemplate(overrides: Partial<Template> = {}): Template {
  return {
    templateId: TEMPLATE_ID,
    scope: TemplateScopeENUM.PLATFORM,
    name: 'My Template',
    organizationId: null,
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
    ...overrides,
  } as unknown as Template;
}

type AuthedRequest = ExpressRequest & {
  user: { sub: string; userPermissions?: Array<{ organizationId: string | null; permissions: PermissionENUM[] }> };
};

function makeAuthedReq(userId = ACTOR_ID, perms: Array<{ organizationId: string | null; permissions: PermissionENUM[] }> = []): AuthedRequest {
  return { user: { sub: userId, userPermissions: perms } } as unknown as AuthedRequest;
}

const PLATFORM_ADMIN_REQ = makeAuthedReq(ACTOR_ID, [{ organizationId: null, permissions: [PermissionENUM.PLATFORM_ADMIN, PermissionENUM.TEMPLATE_CREATE_PLATFORM] }]);

// Plain-jest.Mock per method so `expect(service.x)` does not trip unbound-method
// (jest.Mocked<T> carries the class's `this`-typing). Cast to TemplateService only
// at the DI `useValue` boundary.
type MockedTemplateService = Record<keyof TemplateService, jest.Mock>;
function makeServiceMock(): MockedTemplateService {
  return {
    list: jest.fn(),
    get: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
    patch: jest.fn(),
    archive: jest.fn(),
    unarchive: jest.fn(),
    delete: jest.fn(),
  } as MockedTemplateService;
}

// ─── PlatformTemplateController (write routes) ─────────────────────────────────

describe('PlatformTemplateController (write routes)', () => {
  let controller: PlatformTemplateController;
  let service: MockedTemplateService;
  let reflector: Reflector;

  beforeEach(async () => {
    service = makeServiceMock();

    const module: TestingModule = await Test.createTestingModule({
      controllers: [PlatformTemplateController],
      providers: [{ provide: TemplateService, useValue: service }, Reflector],
    }).compile();

    controller = module.get(PlatformTemplateController);
    reflector = module.get(Reflector);
  });

  // ─── Permissions metadata ──────────────────────────────────────────────────

  describe('permissions metadata', () => {
    // Read route-decorator metadata off the prototype via an index-typed view so
    // the method reference doesn't carry `this` (avoids unbound-method).
    const proto = PlatformTemplateController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;

    it('POST /templates requires TEMPLATE_CREATE_PLATFORM', () => {
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.createPlatform);
      expect(perms).toContain(PermissionENUM.TEMPLATE_CREATE_PLATFORM);
    });

    it('PUT /templates/:templateId requires TEMPLATE_EDIT', () => {
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.update);
      expect(perms).toContain(PermissionENUM.TEMPLATE_EDIT);
    });

    it('PATCH /templates/:templateId requires TEMPLATE_EDIT', () => {
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.patch);
      expect(perms).toContain(PermissionENUM.TEMPLATE_EDIT);
    });

    it('POST /templates/:templateId/archive requires TEMPLATE_EDIT', () => {
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.archive);
      expect(perms).toContain(PermissionENUM.TEMPLATE_EDIT);
    });

    it('POST /templates/:templateId/unarchive requires TEMPLATE_EDIT', () => {
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.unarchive);
      expect(perms).toContain(PermissionENUM.TEMPLATE_EDIT);
    });

    it('DELETE /templates/:templateId requires TEMPLATE_DELETE', () => {
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.delete);
      expect(perms).toContain(PermissionENUM.TEMPLATE_DELETE);
    });
  });

  // ─── createPlatform() ─────────────────────────────────────────────────────

  describe('createPlatform()', () => {
    const validBody = {
      sourceFlowId: FLOW_ID,
      name: 'My Template',
      scope: TemplateScopeENUM.PLATFORM,
    };

    it('delegates to service.create with PLATFORM scope and no organizationId', async () => {
      const saved = makeTemplate();
      service.create.mockResolvedValue(saved);

      const result = await controller.createPlatform(validBody, PLATFORM_ADMIN_REQ);

      expect(service.create).toHaveBeenCalledWith(expect.objectContaining({ scope: TemplateScopeENUM.PLATFORM, organizationId: undefined }), expect.objectContaining({ userId: ACTOR_ID }));
      expect(result).toEqual(saved);
    });

    it('throws BadRequestException when scope is not PLATFORM', async () => {
      await expect(controller.createPlatform({ ...validBody, scope: TemplateScopeENUM.ORG }, PLATFORM_ADMIN_REQ)).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException when organizationId is supplied', async () => {
      await expect(controller.createPlatform({ ...validBody, organizationId: ORG_ID }, PLATFORM_ADMIN_REQ)).rejects.toThrow(BadRequestException);
    });

    it('propagates ForbiddenException from service', async () => {
      service.create.mockRejectedValue(new ForbiddenException());
      await expect(controller.createPlatform(validBody, PLATFORM_ADMIN_REQ)).rejects.toThrow(ForbiddenException);
    });
  });

  // ─── update() ─────────────────────────────────────────────────────────────

  describe('update()', () => {
    const dto = { sourceFlowId: FLOW_ID, name: 'Updated', lockVersion: 1 };

    it('delegates to service.update with templateId, body, and caller', async () => {
      const saved = makeTemplate({ name: 'Updated' });
      service.update.mockResolvedValue(saved);

      const result = await controller.update(TEMPLATE_ID, dto, PLATFORM_ADMIN_REQ);

      expect(service.update).toHaveBeenCalledWith(TEMPLATE_ID, dto, expect.objectContaining({ userId: ACTOR_ID }));
      expect(result).toEqual(saved);
    });

    it('propagates NotFoundException from service', async () => {
      service.update.mockRejectedValue(new NotFoundException());
      await expect(controller.update(TEMPLATE_ID, dto, PLATFORM_ADMIN_REQ)).rejects.toThrow(NotFoundException);
    });
  });

  // ─── patch() ──────────────────────────────────────────────────────────────

  describe('patch()', () => {
    it('delegates to service.patch with templateId, body, and caller', async () => {
      const saved = makeTemplate({ name: 'Patched' });
      service.patch.mockResolvedValue(saved);

      const result = await controller.patch(TEMPLATE_ID, { name: 'Patched' }, PLATFORM_ADMIN_REQ);

      expect(service.patch).toHaveBeenCalledWith(TEMPLATE_ID, { name: 'Patched' }, expect.objectContaining({ userId: ACTOR_ID }));
      expect(result).toEqual(saved);
    });
  });

  // ─── archive() ────────────────────────────────────────────────────────────

  describe('archive()', () => {
    it('delegates to service.archive with templateId and caller', async () => {
      const saved = makeTemplate({ status: TemplateStatusENUM.ARCHIVED });
      service.archive.mockResolvedValue(saved);

      const result = await controller.archive(TEMPLATE_ID, PLATFORM_ADMIN_REQ);

      expect(service.archive).toHaveBeenCalledWith(TEMPLATE_ID, expect.objectContaining({ userId: ACTOR_ID }));
      expect(result).toEqual(saved);
    });
  });

  // ─── unarchive() ──────────────────────────────────────────────────────────

  describe('unarchive()', () => {
    it('delegates to service.unarchive with templateId and caller', async () => {
      const saved = makeTemplate({ status: TemplateStatusENUM.ACTIVE });
      service.unarchive.mockResolvedValue(saved);

      const result = await controller.unarchive(TEMPLATE_ID, PLATFORM_ADMIN_REQ);

      expect(service.unarchive).toHaveBeenCalledWith(TEMPLATE_ID, expect.objectContaining({ userId: ACTOR_ID }));
      expect(result).toEqual(saved);
    });
  });

  // ─── delete() ─────────────────────────────────────────────────────────────

  describe('delete()', () => {
    it('delegates to service.delete with templateId and caller, returns void', async () => {
      service.delete.mockResolvedValue(undefined);

      const result = await controller.delete(TEMPLATE_ID, PLATFORM_ADMIN_REQ);

      expect(service.delete).toHaveBeenCalledWith(TEMPLATE_ID, expect.objectContaining({ userId: ACTOR_ID }));
      expect(result).toBeUndefined();
    });

    it('propagates ConflictException from service', async () => {
      service.delete.mockRejectedValue(new ConflictException({ message: 'Referenced', referencingFlowIds: [FLOW_ID] }));
      await expect(controller.delete(TEMPLATE_ID, PLATFORM_ADMIN_REQ)).rejects.toThrow(ConflictException);
    });
  });
});

// ─── PlatformTemplateReadController (GET routes) ──────────────────────────────

describe('PlatformTemplateReadController (GET routes)', () => {
  let readController: PlatformTemplateReadController;
  let service: MockedTemplateService;

  beforeEach(async () => {
    service = makeServiceMock();

    const module: TestingModule = await Test.createTestingModule({
      controllers: [PlatformTemplateReadController],
      providers: [{ provide: TemplateService, useValue: service }],
    }).compile();

    readController = module.get(PlatformTemplateReadController);
  });

  it('list() delegates to service.list with query args and caller', async () => {
    const rows = [makeTemplate()];
    service.list.mockResolvedValue(rows);

    const query = { scope: TemplateScopeENUM.PLATFORM };
    const result = await readController.list(query, PLATFORM_ADMIN_REQ);

    expect(service.list).toHaveBeenCalledWith(expect.objectContaining({ scope: TemplateScopeENUM.PLATFORM }), expect.objectContaining({ userId: ACTOR_ID }));
    // list() returns TemplateRowDTO — nodes/edges are Detail-only and must not leak here.
    expect(result).toEqual(rows.map(({ nodes: _nodes, edges: _edges, organization: _organization, deletedDate: _deletedDate, ...rest }) => rest));
  });

  it('get() delegates to service.get with templateId and caller', async () => {
    const template = makeTemplate();
    service.get.mockResolvedValue(template);

    const result = await readController.get(TEMPLATE_ID, PLATFORM_ADMIN_REQ);

    expect(service.get).toHaveBeenCalledWith(TEMPLATE_ID, expect.objectContaining({ userId: ACTOR_ID }));
    expect(result).toEqual(template);
  });

  it('get() propagates NotFoundException from service', async () => {
    service.get.mockRejectedValue(new NotFoundException());
    await expect(readController.get(TEMPLATE_ID, PLATFORM_ADMIN_REQ)).rejects.toThrow(NotFoundException);
  });
});
