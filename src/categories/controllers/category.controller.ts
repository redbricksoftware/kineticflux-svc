import { Body, Controller, Delete, HttpCode, Param, ParseUUIDPipe, Patch, Post, Req, UseGuards } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBody,
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { CategoryRowDTO, CreateCategoryDTO, PermissionENUM, UpdateCategoryDTO } from '@kineticflux/shared-dto';
import type { Request } from 'express';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { CategoryService } from '../services/category.service';

type AuthedRequest = Request & { user: { sub: string } };

@ApiTags('Categories')
@ApiCookieAuth('jwt')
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
  async create(@Body() body: CreateCategoryDTO, @Req() req: AuthedRequest): Promise<CategoryRowDTO> {
    return (await this.service.create(body, req.user.sub)) as unknown as CategoryRowDTO;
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
  async update(@Param('categoryId', ParseUUIDPipe) categoryId: string, @Body() body: UpdateCategoryDTO, @Req() req: AuthedRequest): Promise<CategoryRowDTO> {
    return (await this.service.update(categoryId, body, req.user.sub)) as unknown as CategoryRowDTO;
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
  async delete(@Param('categoryId', ParseUUIDPipe) categoryId: string, @Req() req: AuthedRequest): Promise<void> {
    await this.service.delete(categoryId, req.user.sub);
  }
}
