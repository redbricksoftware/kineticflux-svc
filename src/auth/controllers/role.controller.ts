import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post, Put, UseGuards } from '@nestjs/common';
import {
  ApiBadRequestResponse,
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
import { BulkSetRolePermissionsDTO, CreateRoleDTO, PermissionENUM, Role, UpdateRoleDTO } from '@kineticflux/shared-dto';
import { RequirePermissions } from '../decorators/permissions.decorator';
import { AccessTokenGuard } from '../guards/accessToken.guard';
import { PermissionsRESTGuard } from '../guards/permissionsREST.guard';
import { RolesAndPermissionService } from '../services/rolesAndPermission.service';

@ApiTags('Roles')
@ApiCookieAuth('jwt')
@Controller('roles')
export class RoleController {
  constructor(private readonly service: RolesAndPermissionService) {}

  @Get()
  @UseGuards(AccessTokenGuard)
  @ApiOperation({
    summary: 'List all roles',
    description: 'Returns the full role catalog including built-in role enums. Any authenticated user may read.',
  })
  @ApiOkResponse({ type: Role, isArray: true, description: 'All roles in the system.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token.' })
  list(): Promise<Role[]> {
    return this.service.listRoles();
  }

  @Get(':roleId')
  @UseGuards(AccessTokenGuard)
  @ApiOperation({
    summary: 'Get a role by ID',
    description: 'Returns a single role with its permission links. Any authenticated user may read.',
  })
  @ApiParam({ name: 'roleId', type: String, format: 'uuid', description: 'UUID of the role to fetch.' })
  @ApiOkResponse({ type: Role, description: 'The requested role.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token.' })
  @ApiNotFoundResponse({ description: 'No role with the given ID.' })
  get(@Param('roleId', ParseUUIDPipe) roleId: string): Promise<Role> {
    return this.service.getRole(roleId);
  }

  @Post()
  @UseGuards(AccessTokenGuard, PermissionsRESTGuard)
  @RequirePermissions(PermissionENUM.SUPER_ADMIN_SUPER_ADMIN)
  @ApiOperation({
    summary: 'Create a custom role',
    description: 'Creates a new custom role (no roleENUM). Requires SUPER_ADMIN_SUPER_ADMIN.',
  })
  @ApiCreatedResponse({ type: Role, description: 'The newly created role.' })
  @ApiBadRequestResponse({ description: 'Validation failure on the body.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token.' })
  @ApiForbiddenResponse({ description: 'Caller lacks SUPER_ADMIN_SUPER_ADMIN.' })
  create(@Body() dto: CreateRoleDTO): Promise<Role> {
    return this.service.createRole(dto);
  }

  @Patch(':roleId')
  @UseGuards(AccessTokenGuard, PermissionsRESTGuard)
  @RequirePermissions(PermissionENUM.SUPER_ADMIN_SUPER_ADMIN)
  @ApiOperation({
    summary: 'Update a role',
    description: 'Updates a role\'s name or description. Requires SUPER_ADMIN_SUPER_ADMIN.',
  })
  @ApiParam({ name: 'roleId', type: String, format: 'uuid', description: 'UUID of the role to update.' })
  @ApiOkResponse({ type: Role, description: 'The updated role.' })
  @ApiBadRequestResponse({ description: 'Validation failure on the body.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token.' })
  @ApiForbiddenResponse({ description: 'Caller lacks SUPER_ADMIN_SUPER_ADMIN.' })
  @ApiNotFoundResponse({ description: 'No role with the given ID.' })
  update(@Param('roleId', ParseUUIDPipe) roleId: string, @Body() dto: UpdateRoleDTO): Promise<Role> {
    return this.service.updateRole(roleId, dto);
  }

  @Delete(':roleId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(AccessTokenGuard, PermissionsRESTGuard)
  @RequirePermissions(PermissionENUM.SUPER_ADMIN_SUPER_ADMIN)
  @ApiOperation({
    summary: 'Delete a role',
    description: 'Soft-deletes a role. Built-in roles (those with a roleENUM) cannot be deleted. Requires SUPER_ADMIN_SUPER_ADMIN.',
  })
  @ApiParam({ name: 'roleId', type: String, format: 'uuid', description: 'UUID of the role to delete.' })
  @ApiNoContentResponse({ description: 'Role deleted.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token.' })
  @ApiForbiddenResponse({ description: 'Caller lacks SUPER_ADMIN_SUPER_ADMIN, or attempting to delete a built-in role.' })
  @ApiNotFoundResponse({ description: 'No role with the given ID.' })
  async remove(@Param('roleId', ParseUUIDPipe) roleId: string): Promise<void> {
    await this.service.deleteRole(roleId);
  }

  @Put(':roleId/permissions')
  @UseGuards(AccessTokenGuard, PermissionsRESTGuard)
  @RequirePermissions(PermissionENUM.SUPER_ADMIN_SUPER_ADMIN)
  @ApiOperation({
    summary: 'Replace a role\'s permissions',
    description: 'Replaces the entire set of permissions on a role with the supplied list. Requires SUPER_ADMIN_SUPER_ADMIN.',
  })
  @ApiParam({ name: 'roleId', type: String, format: 'uuid', description: 'UUID of the role whose permissions to set.' })
  @ApiOkResponse({ type: Role, description: 'The role with its updated permission set.' })
  @ApiBadRequestResponse({ description: 'Validation failure on the body.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token.' })
  @ApiForbiddenResponse({ description: 'Caller lacks SUPER_ADMIN_SUPER_ADMIN.' })
  @ApiNotFoundResponse({ description: 'No role with the given ID, or one of the permission IDs is unknown.' })
  setPermissions(@Param('roleId', ParseUUIDPipe) roleId: string, @Body() dto: BulkSetRolePermissionsDTO): Promise<Role> {
    return this.service.setRolePermissions(roleId, dto);
  }
}
