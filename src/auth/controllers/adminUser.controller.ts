import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBadRequestResponse, ApiBearerAuth, ApiConflictResponse, ApiCreatedResponse, ApiForbiddenResponse, ApiNoContentResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiParam, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { AdminUserDetailDTO, CreateUserDTO, GrantPlatformRoleDTO, ListUsersQueryDTO, ListUsersResponseDTO, PermissionENUM, RoleMembership, UpdateUserDTO, UserSummaryDTO } from '@kineticflux/shared-dto';
import { RequirePermissions } from '../decorators/permissions.decorator.js';
import { AccessTokenGuard } from '../guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../guards/permissionsREST.guard.js';
import { AdminUserService } from '../services/adminUser.service.js';
import { CurrentUser } from '../decorators/user.decorator.js';
import type { RequestUser } from '../decorators/user.decorator.js';
import { auditActorOf } from '../helpers/auditActor.js';

@ApiTags('Admin Users')
@ApiBearerAuth()
@Controller('admin/users')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class AdminUserController {
  constructor(private readonly service: AdminUserService) {}

  @Get()
  @RequirePermissions([PermissionENUM.PLATFORM_ADMIN, PermissionENUM.SUPER_ADMIN_SUPER_ADMIN])
  @ApiOperation({
    summary: 'List users (admin)',
    description: 'Returns a paged list of users across the platform. Supports search, status, and platform-role filters. Requires PLATFORM_ADMIN or SUPER_ADMIN_SUPER_ADMIN.',
  })
  @ApiOkResponse({ type: ListUsersResponseDTO, description: 'Page of users matching the filters.' })
  @ApiBadRequestResponse({ description: 'Validation failure on a query parameter.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token.' })
  @ApiForbiddenResponse({ description: 'Caller lacks the required platform-admin permission.' })
  list(@Query() query: ListUsersQueryDTO): Promise<ListUsersResponseDTO> {
    return this.service.list(query);
  }

  @Get(':userId')
  @RequirePermissions([PermissionENUM.PLATFORM_ADMIN, PermissionENUM.SUPER_ADMIN_SUPER_ADMIN])
  @ApiOperation({
    summary: 'Get a user with full membership detail',
    description: 'Returns one user plus all of their role memberships. Requires PLATFORM_ADMIN or SUPER_ADMIN_SUPER_ADMIN.',
  })
  @ApiParam({ name: 'userId', type: String, format: 'uuid', description: 'UUID of the user to fetch.' })
  @ApiOkResponse({ type: AdminUserDetailDTO, description: 'User detail with memberships.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token.' })
  @ApiForbiddenResponse({ description: 'Caller lacks the required platform-admin permission.' })
  @ApiNotFoundResponse({ description: 'No user with the given ID.' })
  get(@Param('userId', ParseUUIDPipe) userId: string): Promise<AdminUserDetailDTO> {
    return this.service.get(userId);
  }

  @Post()
  @RequirePermissions([PermissionENUM.PLATFORM_ADMIN, PermissionENUM.SUPER_ADMIN_SUPER_ADMIN])
  @ApiOperation({
    summary: 'Create a user (admin)',
    description: 'Creates a new user with a temporary password the admin must distribute out-of-band. Requires PLATFORM_ADMIN or SUPER_ADMIN_SUPER_ADMIN.',
  })
  @ApiCreatedResponse({ type: UserSummaryDTO, description: 'The newly created user.' })
  @ApiBadRequestResponse({ description: 'Validation failure or email already in use.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token.' })
  @ApiForbiddenResponse({ description: 'Caller lacks the required platform-admin permission.' })
  create(@Body() dto: CreateUserDTO, @CurrentUser() user: RequestUser): Promise<UserSummaryDTO> {
    return this.service.create(dto, auditActorOf(user));
  }

  @Patch(':userId')
  @RequirePermissions([PermissionENUM.PLATFORM_ADMIN, PermissionENUM.SUPER_ADMIN_SUPER_ADMIN])
  @ApiOperation({
    summary: 'Update a user (admin)',
    description: "Updates a user's display name or active state. Requires PLATFORM_ADMIN or SUPER_ADMIN_SUPER_ADMIN.",
  })
  @ApiParam({ name: 'userId', type: String, format: 'uuid', description: 'UUID of the user to update.' })
  @ApiOkResponse({ type: UserSummaryDTO, description: 'The updated user summary.' })
  @ApiBadRequestResponse({ description: 'Validation failure on the body.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token.' })
  @ApiForbiddenResponse({ description: 'Caller lacks the required platform-admin permission.' })
  @ApiNotFoundResponse({ description: 'No user with the given ID.' })
  @ApiConflictResponse({ description: 'LAST_ADMINISTRATOR: the user is the last active owner or admin of the organizations in organizationIds.' })
  update(@Param('userId', ParseUUIDPipe) userId: string, @Body() dto: UpdateUserDTO, @CurrentUser() user: RequestUser): Promise<UserSummaryDTO> {
    return this.service.update(userId, dto, auditActorOf(user));
  }

  @Post(':userId/platform-role')
  @RequirePermissions(PermissionENUM.SUPER_ADMIN_SUPER_ADMIN)
  @ApiOperation({
    summary: 'Grant a platform-level role to a user',
    description: 'Creates a platform-scoped (organizationId = null) role membership. Body must specify PLATFORM_ADMIN or SUPER_ADMIN. Requires SUPER_ADMIN_SUPER_ADMIN.',
  })
  @ApiParam({ name: 'userId', type: String, format: 'uuid', description: 'UUID of the user receiving the grant.' })
  @ApiCreatedResponse({ type: RoleMembership, description: 'The newly created platform-role membership.' })
  @ApiBadRequestResponse({ description: 'Validation failure or non-platform role supplied.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token.' })
  @ApiForbiddenResponse({ description: 'Caller lacks SUPER_ADMIN_SUPER_ADMIN.' })
  @ApiNotFoundResponse({ description: 'No user with the given ID.' })
  grantPlatformRole(@Param('userId', ParseUUIDPipe) userId: string, @Body() dto: GrantPlatformRoleDTO, @CurrentUser() user: RequestUser): Promise<RoleMembership> {
    return this.service.grantPlatformRole(userId, dto.roleENUM, auditActorOf(user));
  }

  @Delete(':userId/platform-role/:roleMembershipId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(PermissionENUM.SUPER_ADMIN_SUPER_ADMIN)
  @ApiOperation({
    summary: 'Revoke a platform-level role from a user',
    description: 'Deactivates the supplied role membership. The membership must belong to the user and be platform-scoped. Requires SUPER_ADMIN_SUPER_ADMIN.',
  })
  @ApiParam({ name: 'userId', type: String, format: 'uuid', description: 'UUID of the user.' })
  @ApiParam({ name: 'roleMembershipId', type: String, format: 'uuid', description: 'UUID of the role membership to revoke.' })
  @ApiNoContentResponse({ description: 'Membership revoked.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token.' })
  @ApiForbiddenResponse({ description: 'Caller lacks SUPER_ADMIN_SUPER_ADMIN.' })
  @ApiNotFoundResponse({ description: 'User or membership not found, or membership is not platform-scoped on this user.' })
  async revokePlatformRole(@Param('userId', ParseUUIDPipe) userId: string, @Param('roleMembershipId', ParseUUIDPipe) roleMembershipId: string, @CurrentUser() user: RequestUser): Promise<void> {
    await this.service.revokePlatformRole(userId, roleMembershipId, auditActorOf(user));
  }
}
