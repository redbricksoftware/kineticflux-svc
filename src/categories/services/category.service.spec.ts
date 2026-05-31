import { ConflictException, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { QueryFailedError } from 'typeorm';
import { Category } from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { CATEGORY_CREATED, CATEGORY_DELETED, CATEGORY_UPDATED } from '../events/category.events.js';
import { CategoryService } from './category.service.js';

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

function makeQueryFailedError(message: string): QueryFailedError {
  const err = new QueryFailedError('SELECT 1', [], new Error(message));
  // override message since QueryFailedError wraps it
  Object.defineProperty(err, 'message', { value: message });
  return err;
}

// Plain jest.Mock per method so `expect(repo.x)` does not trip unbound-method
// (jest.Mocked<T> carries the class's `this`-typing). Cast at the DI boundary.
type CategoryRepoMock = { create: jest.Mock; save: jest.Mock; findOne: jest.Mock; delete: jest.Mock };
type CategoryReadRepoMock = { find: jest.Mock };
type EventsMock = { sendMessage: jest.Mock };

describe('CategoryService', () => {
  let service: CategoryService;
  let repo: CategoryRepoMock;
  let readRepo: CategoryReadRepoMock;
  let events: EventsMock;

  beforeEach(async () => {
    repo = {
      create: jest.fn(),
      save: jest.fn(),
      findOne: jest.fn(),
      delete: jest.fn(),
    };

    readRepo = {
      find: jest.fn(),
    };

    events = {
      sendMessage: jest.fn().mockResolvedValue(undefined),
    };

    const moduleRef = await Test.createTestingModule({
      providers: [CategoryService, { provide: getRepositoryToken(Category), useValue: repo }, { provide: getRepositoryToken(Category, 'read'), useValue: readRepo }, { provide: KFEventEmitterV2, useValue: events }],
    }).compile();

    service = moduleRef.get(CategoryService);
  });

  describe('list()', () => {
    it('returns rows alpha-sorted by name from the read repo', async () => {
      const rows = [makeCategory({ name: 'Zeta' }), makeCategory({ name: 'Alpha' })];
      readRepo.find.mockResolvedValue(rows);

      const result = await service.list();

      expect(readRepo.find).toHaveBeenCalledWith({ order: { name: 'ASC' } });
      expect(result).toEqual(rows);
    });
  });

  describe('create()', () => {
    it('saves via write repo, emits category.created, returns saved row', async () => {
      const dto = { name: 'Automation', icon: 'zap', color: 'BLUE' as const };
      const built = makeCategory();
      const saved = makeCategory();
      repo.create.mockReturnValue(built);
      repo.save.mockResolvedValue(saved);

      const result = await service.create(dto, ACTOR_ID);

      expect(repo.create).toHaveBeenCalledWith({ ...dto, createdBy: ACTOR_ID });
      expect(repo.save).toHaveBeenCalledWith(built);
      expect(events.sendMessage).toHaveBeenCalledWith(CATEGORY_CREATED, {
        categoryId: saved.categoryId,
        name: saved.name,
        actorUserId: ACTOR_ID,
      });
      expect(result).toEqual(saved);
    });

    it('throws ConflictException on uq_category_name_lower violation', async () => {
      const dto = { name: 'Automation', icon: 'zap', color: 'BLUE' as const };
      repo.create.mockReturnValue(makeCategory());
      repo.save.mockRejectedValue(makeQueryFailedError('duplicate key value violates unique constraint "uq_category_name_lower"'));

      await expect(service.create(dto, ACTOR_ID)).rejects.toThrow(new ConflictException('A category with that name already exists'));
      expect(events.sendMessage).not.toHaveBeenCalled();
    });
  });

  describe('update()', () => {
    it('updates only supplied fields, emits category.updated, returns saved row', async () => {
      const existing = makeCategory({ name: 'Old Name', icon: 'zap', color: 'BLUE', description: 'desc' });
      const saved = makeCategory({ name: 'New Name', icon: 'zap', color: 'BLUE', description: 'desc' });
      repo.findOne.mockResolvedValue(existing);
      repo.save.mockResolvedValue(saved);

      const result = await service.update(CAT_ID, { name: 'New Name' }, ACTOR_ID);

      expect(repo.findOne).toHaveBeenCalledWith({ where: { categoryId: CAT_ID } });
      // icon and color and description should be untouched
      expect(existing.icon).toBe('zap');
      expect(existing.color).toBe('BLUE');
      expect(existing.description).toBe('desc');
      expect(events.sendMessage).toHaveBeenCalledWith(CATEGORY_UPDATED, {
        categoryId: saved.categoryId,
        name: saved.name,
        actorUserId: ACTOR_ID,
      });
      expect(result).toEqual(saved);
    });

    it('throws NotFoundException when row not found', async () => {
      repo.findOne.mockResolvedValue(null);

      await expect(service.update(CAT_ID, { name: 'X' }, ACTOR_ID)).rejects.toThrow(NotFoundException);
    });

    it('throws ConflictException on uq_category_name_lower violation during update', async () => {
      repo.findOne.mockResolvedValue(makeCategory());
      repo.save.mockRejectedValue(makeQueryFailedError('duplicate key value violates unique constraint "uq_category_name_lower"'));

      await expect(service.update(CAT_ID, { name: 'Clash' }, ACTOR_ID)).rejects.toThrow(new ConflictException('A category with that name already exists'));
    });
  });

  describe('delete()', () => {
    it('deletes via write repo, emits category.deleted, returns void', async () => {
      repo.findOne.mockResolvedValue(makeCategory());
      repo.delete.mockResolvedValue({ affected: 1, raw: {} });

      const result = await service.delete(CAT_ID, ACTOR_ID);

      expect(repo.delete).toHaveBeenCalledWith({ categoryId: CAT_ID });
      expect(events.sendMessage).toHaveBeenCalledWith(CATEGORY_DELETED, {
        categoryId: CAT_ID,
        actorUserId: ACTOR_ID,
      });
      expect(result).toBeUndefined();
    });

    it('throws NotFoundException when row not found', async () => {
      repo.findOne.mockResolvedValue(null);

      await expect(service.delete(CAT_ID, ACTOR_ID)).rejects.toThrow(NotFoundException);
      expect(repo.delete).not.toHaveBeenCalled();
      expect(events.sendMessage).not.toHaveBeenCalled();
    });
  });
});
