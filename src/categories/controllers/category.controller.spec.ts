import { Test, TestingModule } from '@nestjs/testing';
import { Reflector } from '@nestjs/core';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { Category, CategoryRowDTO, PermissionENUM } from '@kineticflux/shared-dto';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator.js';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';
import { CategoryService } from '../services/category.service.js';
import { CategoryController } from './category.controller.js';
import { CategoryReadController } from './category-read.controller.js';

const ACTOR_ID = '00000000-0000-0000-0000-000000000001';
const CAT_ID = '00000000-0000-0000-0000-000000000002';

function makeCategory(overrides: Partial<Category> = {}): Category {
  return {
    categoryId: CAT_ID,
    name: 'Automation',
    icon: 'zap',
    color: 'BLUE',
    description: null,
    createdBy: ACTOR_ID,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
    ...overrides,
  };
}

// svc-09-F5: controller now receives a RequestUser from the @CurrentUser() decorator.
function makeUser(userId = ACTOR_ID): RequestUser {
  return { sub: userId, username: 'test', tokenVersion: 1, userPermissions: [], mustChangePassword: false };
}

interface CategoryServiceMock {
  list: jest.Mock;
  create: jest.Mock;
  update: jest.Mock;
  delete: jest.Mock;
}

describe('CategoryController (write routes)', () => {
  let controller: CategoryController;
  let service: CategoryServiceMock;
  let reflector: Reflector;

  beforeEach(async () => {
    service = {
      list: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [CategoryController],
      providers: [{ provide: CategoryService, useValue: service }, Reflector],
    }).compile();

    controller = module.get(CategoryController);
    reflector = module.get(Reflector);
  });

  describe('permissions metadata', () => {
    // Route handlers are read off the prototype as plain values so the
    // reflector-metadata read is not treated as an unbound-method reference.
    const handlers = CategoryController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;

    it('POST /categories requires CATEGORY_MANAGE', () => {
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, handlers.create);
      expect(perms).toContain(PermissionENUM.CATEGORY_MANAGE);
    });

    it('PATCH /categories/:categoryId requires CATEGORY_MANAGE', () => {
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, handlers.update);
      expect(perms).toContain(PermissionENUM.CATEGORY_MANAGE);
    });

    it('DELETE /categories/:categoryId requires CATEGORY_MANAGE', () => {
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, handlers.delete);
      expect(perms).toContain(PermissionENUM.CATEGORY_MANAGE);
    });
  });

  describe('create()', () => {
    it('delegates to service.create with body and actorUserId from @CurrentUser()', async () => {
      const dto = { name: 'Automation', icon: 'zap', color: 'BLUE' as const };
      const saved = makeCategory();
      service.create.mockResolvedValue(saved);

      const result = await controller.create(dto, makeUser());

      expect(service.create).toHaveBeenCalledWith(dto, ACTOR_ID);
      expect(result).toEqual(saved);
    });

    it('propagates ConflictException from service', async () => {
      service.create.mockRejectedValue(new ConflictException('A category with that name already exists'));

      await expect(controller.create({ name: 'X', icon: 'x', color: 'BLUE' }, makeUser())).rejects.toThrow(ConflictException);
    });
  });

  describe('update()', () => {
    it('delegates to service.update with categoryId, body, and actorUserId', async () => {
      const saved = makeCategory({ name: 'New Name' });
      service.update.mockResolvedValue(saved);

      const result = await controller.update(CAT_ID, { name: 'New Name' }, makeUser());

      expect(service.update).toHaveBeenCalledWith(CAT_ID, { name: 'New Name' }, ACTOR_ID);
      expect(result).toEqual(saved);
    });

    it('propagates NotFoundException from service', async () => {
      service.update.mockRejectedValue(new NotFoundException());

      await expect(controller.update(CAT_ID, {}, makeUser())).rejects.toThrow(NotFoundException);
    });
  });

  describe('delete()', () => {
    it('delegates to service.delete with categoryId and actorUserId, returns void', async () => {
      service.delete.mockResolvedValue(undefined);

      const result = await controller.delete(CAT_ID, makeUser());

      expect(service.delete).toHaveBeenCalledWith(CAT_ID, ACTOR_ID);
      expect(result).toBeUndefined();
    });

    it('propagates NotFoundException from service', async () => {
      service.delete.mockRejectedValue(new NotFoundException());

      await expect(controller.delete(CAT_ID, makeUser())).rejects.toThrow(NotFoundException);
    });
  });
});

describe('CategoryReadController (GET list)', () => {
  let readController: CategoryReadController;
  let service: CategoryServiceMock;

  beforeEach(async () => {
    service = {
      list: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [CategoryReadController],
      providers: [{ provide: CategoryService, useValue: service }],
    }).compile();

    readController = module.get(CategoryReadController);
  });

  it('delegates to service.list and returns result', async () => {
    const rows = [makeCategory()] as unknown as CategoryRowDTO[];
    service.list.mockResolvedValue([makeCategory()]);

    const result = await readController.list();

    expect(service.list).toHaveBeenCalled();
    expect(result).toEqual(rows);
  });
});
