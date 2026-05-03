import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { CategoryRowDTO } from '@integrationbuilder/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { CategoryService } from '../services/category.service';

/**
 * Read-only controller for GET /categories.
 * Uses only AccessTokenGuard — PermissionsRESTGuard denies routes that carry
 * no @RequirePermissions metadata, so listing categories (any authed user) lives
 * in its own controller scoped solely by AccessTokenGuard.
 */
@ApiTags('Categories')
@Controller('categories')
@UseGuards(AccessTokenGuard)
export class CategoryReadController {
  constructor(private readonly service: CategoryService) {}

  @Get()
  async list(): Promise<CategoryRowDTO[]> {
    return (await this.service.list()) as unknown as CategoryRowDTO[];
  }
}
