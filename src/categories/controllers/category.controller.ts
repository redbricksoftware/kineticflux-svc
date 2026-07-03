import { Body, Controller, Delete, HttpCode, Param, ParseUUIDPipe, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBadRequestResponse, ApiBody, ApiBearerAuth, ApiCreatedResponse, ApiForbiddenResponse, ApiNoContentResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiParam, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { CategoryRowDTO, CreateCategoryDTO, PermissionENUM, UpdateCategoryDTO } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { CategoryService } from '../services/category.service.js';
import { toCategoryRowDTO } from '../mappers/category.mapper.js';

@ApiTags('Categories')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@ApiForbiddenResponse({ description: 'Caller lacks CATEGORY_MANAGE.' })
@Controller('categories')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class CategoryController {
  constructor(private readonly service: CategoryService) {}

  @Post()
  @RequirePermissions(PermissionENUM.CATEGORY_MANAGE)
  @ApiOperation({
    summary: 'Create a Category',
    description: 'Creates a new global Category row used to tag templates. Requires CATEGORY_MANAGE.',
  })
  @ApiBody({ type: CreateCategoryDTO })
  @ApiCreatedResponse({ type: CategoryRowDTO, description: 'Category created.' })
  @ApiBadRequestResponse({ description: 'Validation failure on the request body.' })
  // svc-09-F5: use @CurrentUser() per rbac-and-roles.md convention instead of @Req() req.user.sub.
  async create(@Body() body: CreateCategoryDTO, @CurrentUser() user: RequestUser): Promise<CategoryRowDTO> {
    return toCategoryRowDTO(await this.service.create(body, user.sub));
  }

  @Patch(':categoryId')
  @RequirePermissions(PermissionENUM.CATEGORY_MANAGE)
  @ApiOperation({
    summary: 'Patch a Category',
    description: 'Patches name/icon/color/description on an existing Category. Requires CATEGORY_MANAGE.',
  })
  @ApiParam({ name: 'categoryId', type: String, format: 'uuid', description: 'Category id.' })
  @ApiBody({ type: UpdateCategoryDTO })
  @ApiOkResponse({ type: CategoryRowDTO, description: 'Updated Category.' })
  @ApiBadRequestResponse({ description: 'Validation failure on the request body.' })
  @ApiNotFoundResponse({ description: 'Category not found.' })
  async update(@Param('categoryId', ParseUUIDPipe) categoryId: string, @Body() body: UpdateCategoryDTO, @CurrentUser() user: RequestUser): Promise<CategoryRowDTO> {
    return toCategoryRowDTO(await this.service.update(categoryId, body, user.sub));
  }

  @Delete(':categoryId')
  @HttpCode(204)
  @RequirePermissions(PermissionENUM.CATEGORY_MANAGE)
  @ApiOperation({
    summary: 'Delete a Category',
    description: 'Deletes the Category row and its template_categories join entries. Requires CATEGORY_MANAGE.',
  })
  @ApiParam({ name: 'categoryId', type: String, format: 'uuid', description: 'Category id.' })
  @ApiNoContentResponse({ description: 'Category deleted.' })
  @ApiNotFoundResponse({ description: 'Category not found.' })
  async delete(@Param('categoryId', ParseUUIDPipe) categoryId: string, @CurrentUser() user: RequestUser): Promise<void> {
    await this.service.delete(categoryId, user.sub);
  }
}
