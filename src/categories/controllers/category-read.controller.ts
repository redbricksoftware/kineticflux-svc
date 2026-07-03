import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { CategoryRowDTO } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { CategoryService } from '../services/category.service.js';
import { NoPermissionCheck } from '../../auth/decorators/permissions.decorator.js';
import { toCategoryRowDTO } from '../mappers/category.mapper.js';

/**
 * Read-only controller for GET /categories.
 * Uses only AccessTokenGuard — PermissionsRESTGuard denies routes that carry
 * no @RequirePermissions metadata, so listing categories (any authed user) lives
 * in its own controller scoped solely by AccessTokenGuard.
 */
@ApiTags('Categories')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@Controller('categories')
@UseGuards(AccessTokenGuard)
// Auth-only (any authenticated user); intentionally no permission requirement.
@NoPermissionCheck()
export class CategoryReadController {
  constructor(private readonly service: CategoryService) {}

  @Get()
  @ApiOperation({
    summary: 'List Categories',
    description: 'Returns every Category row. Available to any authenticated user (no permission check).',
  })
  @ApiOkResponse({ type: [CategoryRowDTO], description: 'Array of Categories.' })
  async list(): Promise<CategoryRowDTO[]> {
    return (await this.service.list()).map(toCategoryRowDTO);
  }
}
