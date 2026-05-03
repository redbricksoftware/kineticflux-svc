import {
  Body,
  Controller,
  Delete,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import {
  CategoryRowDTO,
  CreateCategoryDTO,
  PermissionENUM,
  UpdateCategoryDTO,
} from '@integrationbuilder/shared-dto';
import type { Request } from 'express';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { CategoryService } from '../services/category.service';

type AuthedRequest = Request & { user: { sub: string } };

@ApiTags('Categories')
@Controller('categories')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class CategoryController {
  constructor(private readonly service: CategoryService) {}

  @Post()
  @RequirePermissions(PermissionENUM.CATEGORY_MANAGE)
  async create(
    @Body() body: CreateCategoryDTO,
    @Req() req: AuthedRequest,
  ): Promise<CategoryRowDTO> {
    return (await this.service.create(body, req.user.sub)) as unknown as CategoryRowDTO;
  }

  @Patch(':categoryId')
  @RequirePermissions(PermissionENUM.CATEGORY_MANAGE)
  async update(
    @Param('categoryId', ParseUUIDPipe) categoryId: string,
    @Body() body: UpdateCategoryDTO,
    @Req() req: AuthedRequest,
  ): Promise<CategoryRowDTO> {
    return (await this.service.update(categoryId, body, req.user.sub)) as unknown as CategoryRowDTO;
  }

  @Delete(':categoryId')
  @HttpCode(204)
  @RequirePermissions(PermissionENUM.CATEGORY_MANAGE)
  async delete(
    @Param('categoryId', ParseUUIDPipe) categoryId: string,
    @Req() req: AuthedRequest,
  ): Promise<void> {
    await this.service.delete(categoryId, req.user.sub);
  }
}
