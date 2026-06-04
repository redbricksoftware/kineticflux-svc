import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Category, CreateCategoryDTO, UpdateCategoryDTO } from '@kineticflux/shared-dto';
import { QueryFailedError, Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { CATEGORY_CREATED, CATEGORY_DELETED, CATEGORY_UPDATED } from '../events/category.events.js';

@Injectable()
export class CategoryService {
  constructor(
    @InjectRepository(Category) private readonly repo: Repository<Category>,
    @InjectRepository(Category, 'read') private readonly readRepo: Repository<Category>,
    private readonly events: KFEventEmitterV2,
  ) {}

  async list(): Promise<Category[]> {
    return this.readRepo.find({ order: { name: 'ASC' } });
  }

  async create(dto: CreateCategoryDTO, actorUserId: string): Promise<Category> {
    const row = this.repo.create({ ...dto, createdBy: actorUserId });
    try {
      const saved = await this.repo.save(row);
      await this.events.sendMessage(CATEGORY_CREATED, {
        categoryId: saved.categoryId,
        name: saved.name,
        actorUserId,
      });
      return saved;
    } catch (err) {
      if (err instanceof QueryFailedError && /uq_category_name_lower/i.test(err.message)) {
        throw new ConflictException('A category with that name already exists');
      }
      throw err;
    }
  }

  async update(categoryId: string, dto: UpdateCategoryDTO, actorUserId: string): Promise<Category> {
    // Writer-read: load the entity via the write repo to avoid acting on a stale
    // replica view before the immediate save (read-replica lag could cause a
    // 404 on a row that was just inserted by the same request chain).
    const row = await this.repo.findOne({ where: { categoryId } });
    if (!row) throw new NotFoundException(`Category ${categoryId} not found`);
    if (dto.name !== undefined) row.name = dto.name;
    if (dto.icon !== undefined) row.icon = dto.icon;
    if (dto.color !== undefined) row.color = dto.color;
    if (dto.description !== undefined) row.description = dto.description;
    try {
      const saved = await this.repo.save(row);
      await this.events.sendMessage(CATEGORY_UPDATED, {
        categoryId: saved.categoryId,
        name: saved.name,
        actorUserId,
      });
      return saved;
    } catch (err) {
      if (err instanceof QueryFailedError && /uq_category_name_lower/i.test(err.message)) {
        throw new ConflictException('A category with that name already exists');
      }
      throw err;
    }
  }

  async delete(categoryId: string, actorUserId: string): Promise<void> {
    // Writer-read: same rationale as update() above — existence check before delete.
    const row = await this.repo.findOne({ where: { categoryId } });
    if (!row) throw new NotFoundException(`Category ${categoryId} not found`);
    await this.repo.delete({ categoryId });
    await this.events.sendMessage(CATEGORY_DELETED, {
      categoryId,
      actorUserId,
    });
  }
}
