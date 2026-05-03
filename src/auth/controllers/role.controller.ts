import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import {
  type BulkSetRolePermissionsDTO,
  type CreateRoleDTO,
  PermissionENUM,
  Role,
  type UpdateRoleDTO,
} from '@integrationbuilder/shared-dto';
import { RequirePermissions } from '../decorators/permissions.decorator';
import { AccessTokenGuard } from '../guards/accessToken.guard';
import { PermissionsRESTGuard } from '../guards/permissionsREST.guard';
import { RolesAndPermissionService } from '../services/rolesAndPermission.service';

@ApiTags('roles')
@Controller('roles')
export class RoleController {
  constructor(private readonly service: RolesAndPermissionService) {}

  @Get()
  @UseGuards(AccessTokenGuard)
  list(): Promise<Role[]> {
    return this.service.listRoles();
  }

  @Get(':roleId')
  @UseGuards(AccessTokenGuard)
  get(@Param('roleId', ParseUUIDPipe) roleId: string): Promise<Role> {
    return this.service.getRole(roleId);
  }

  @Post()
  @UseGuards(AccessTokenGuard, PermissionsRESTGuard)
  @RequirePermissions(PermissionENUM.SUPER_ADMIN_SUPER_ADMIN)
  create(@Body() dto: CreateRoleDTO): Promise<Role> {
    return this.service.createRole(dto);
  }

  @Patch(':roleId')
  @UseGuards(AccessTokenGuard, PermissionsRESTGuard)
  @RequirePermissions(PermissionENUM.SUPER_ADMIN_SUPER_ADMIN)
  update(
    @Param('roleId', ParseUUIDPipe) roleId: string,
    @Body() dto: UpdateRoleDTO,
  ): Promise<Role> {
    return this.service.updateRole(roleId, dto);
  }

  @Delete(':roleId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(AccessTokenGuard, PermissionsRESTGuard)
  @RequirePermissions(PermissionENUM.SUPER_ADMIN_SUPER_ADMIN)
  async remove(@Param('roleId', ParseUUIDPipe) roleId: string): Promise<void> {
    await this.service.deleteRole(roleId);
  }

  @Put(':roleId/permissions')
  @UseGuards(AccessTokenGuard, PermissionsRESTGuard)
  @RequirePermissions(PermissionENUM.SUPER_ADMIN_SUPER_ADMIN)
  setPermissions(
    @Param('roleId', ParseUUIDPipe) roleId: string,
    @Body() dto: BulkSetRolePermissionsDTO,
  ): Promise<Role> {
    return this.service.setRolePermissions(roleId, dto);
  }
}
