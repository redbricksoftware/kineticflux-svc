import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import {
  CreateOrganizationDTO,
  ListOrgsQueryDTO,
  ListOrgsResponseDTO,
  Organization,
  PermissionENUM,
  UpdateOrganizationDTO,
} from '@kineticflux/shared-dto';
import { CurrentUser } from '../../auth/decorators/user.decorator';
import type { RequestUser } from '../../auth/decorators/user.decorator';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { OrganizationService } from '../services/organization.service';

@ApiTags('organizations')
@Controller('organizations')
@UseGuards(AccessTokenGuard)
export class OrganizationController {
  constructor(private readonly service: OrganizationService) {}

  @Get()
  list(@CurrentUser() user: RequestUser, @Query() query: ListOrgsQueryDTO): Promise<ListOrgsResponseDTO> {
    return this.service.list(user, query);
  }

  @Post()
  @UseGuards(PermissionsRESTGuard)
  @RequirePermissions(PermissionENUM.SUPER_ADMIN_SUPER_ADMIN)
  create(@Body() dto: CreateOrganizationDTO): Promise<Organization> {
    return this.service.create(dto);
  }

  @Get(':orgId')
  @UseGuards(PermissionsRESTGuard)
  @RequirePermissions(PermissionENUM.ORGANIZATION_READ)
  get(@Param('orgId', ParseUUIDPipe) orgId: string): Promise<Organization> {
    return this.service.get(orgId);
  }

  @Patch(':orgId')
  @UseGuards(PermissionsRESTGuard)
  @RequirePermissions(PermissionENUM.ORGANIZATION_UPDATE)
  update(@Param('orgId', ParseUUIDPipe) orgId: string, @Body() dto: UpdateOrganizationDTO): Promise<Organization> {
    return this.service.update(orgId, dto);
  }

  @Delete(':orgId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(PermissionsRESTGuard)
  @RequirePermissions(PermissionENUM.ORGANIZATION_DELETE)
  async delete(@Param('orgId', ParseUUIDPipe) orgId: string): Promise<void> {
    await this.service.softDelete(orgId);
  }
}
