import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBadRequestResponse, ApiBearerAuth, ApiConflictResponse, ApiCreatedResponse, ApiForbiddenResponse, ApiNoContentResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiParam, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { GrantPlatformRoleDTO, ListUsersQueryDTO, ListUsersResponseDTO, PermissionENUM, RoleMembership, UpdateUserDTO, UserSummaryDTO } from '@kineticflux/shared-dto';
import { RequirePermissions } from '../decorators/permissions.decorator.js';
import { AccessTokenGuard } from '../guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../guards/permissionsREST.guard.js';
import { AccountDetailDTO, CreateAccountDTO, CreatedAccountDTO, SetPasswordLinkResultDTO } from '../dto/createAccount.dto.js';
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
  @ApiOkResponse({ type: AccountDetailDTO, description: 'User detail with memberships.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token.' })
  @ApiForbiddenResponse({ description: 'Caller lacks the required platform-admin permission.' })
  @ApiNotFoundResponse({ description: 'No user with the given ID.' })
  get(@Param('userId', ParseUUIDPipe) userId: string): Promise<AccountDetailDTO> {
    return this.service.get(userId);
  }

  @Post()
  @RequirePermissions([PermissionENUM.PLATFORM_ADMIN, PermissionENUM.SUPER_ADMIN_SUPER_ADMIN])
  @ApiOperation({
    summary: 'Create a user (admin)',
    description: 'Creates a new user and emails them a link to set their own password. It works once and expires after 3 days. Requires PLATFORM_ADMIN or SUPER_ADMIN_SUPER_ADMIN.',
  })
  @ApiCreatedResponse({ type: CreatedAccountDTO, description: 'The newly created user, and whether the email went out.' })
  @ApiBadRequestResponse({ description: 'Validation failure, for example a temporaryPassword, which is no longer accepted.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token.' })
  @ApiForbiddenResponse({ description: 'Caller lacks the required platform-admin permission.' })
  @ApiConflictResponse({ description: 'A user with this email address exists.' })
  create(@Body() dto: CreateAccountDTO, @CurrentUser() user: RequestUser): Promise<CreatedAccountDTO> {
    return this.service.create(dto, auditActorOf(user));
  }

  @Post(':userId/set-password-link')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions([PermissionENUM.PLATFORM_ADMIN, PermissionENUM.SUPER_ADMIN_SUPER_ADMIN])
  @ApiOperation({
    summary: 'Email the link to set a password again',
    description: 'For a user who has not set their own password yet. The earlier link stops working, and so does a temporary password that staff once chose. Requires PLATFORM_ADMIN or SUPER_ADMIN_SUPER_ADMIN.',
  })
  @ApiParam({ name: 'userId', type: String, format: 'uuid', description: 'UUID of the user.' })
  @ApiOkResponse({ type: SetPasswordLinkResultDTO, description: 'Whether the email went out.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token.' })
  @ApiForbiddenResponse({ description: 'Caller lacks the required platform-admin permission.' })
  @ApiNotFoundResponse({ description: 'No user with the given ID.' })
  @ApiConflictResponse({ description: 'PASSWORD_ALREADY_SET: the user has a password of their own. ACCOUNT_CLOSED: the account is closed.' })
  sendSetPasswordLink(@Param('userId', ParseUUIDPipe) userId: string, @CurrentUser() user: RequestUser): Promise<SetPasswordLinkResultDTO> {
    return this.service.sendSetPasswordLink(userId, auditActorOf(user));
  }

  @Patch(':userId')
  @RequirePermissions([PermissionENUM.PLATFORM_ADMIN, PermissionENUM.SUPER_ADMIN_SUPER_ADMIN])
  @ApiOperation({
    summary: 'Update a user (admin)',
    description: "Updates a user's display name or active state. Requires PLATFORM_ADMIN or SUPER_ADMIN_SUPER_ADMIN, and the latter to close the account of a platform administrator.",
  })
  @ApiParam({ name: 'userId', type: String, format: 'uuid', description: 'UUID of the user to update.' })
  @ApiOkResponse({ type: UserSummaryDTO, description: 'The updated user summary.' })
  @ApiBadRequestResponse({ description: 'Validation failure on the body.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token.' })
  @ApiForbiddenResponse({ description: 'Caller lacks the required platform-admin permission. NEEDS_SUPER_ADMIN: the user is a platform administrator.' })
  @ApiNotFoundResponse({ description: 'No user with the given ID.' })
  @ApiConflictResponse({ description: 'LAST_OWNER or LAST_ADMINISTRATOR: the user is the last active owner, or the last admin where there is no owner, of the organizations in organizationIds. LAST_SUPER_ADMIN: the user is the last active super admin.' })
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
  @ApiConflictResponse({ description: 'LAST_SUPER_ADMIN: the user is the last active super admin.' })
  async revokePlatformRole(@Param('userId', ParseUUIDPipe) userId: string, @Param('roleMembershipId', ParseUUIDPipe) roleMembershipId: string, @CurrentUser() user: RequestUser): Promise<void> {
    await this.service.revokePlatformRole(userId, roleMembershipId, auditActorOf(user));
  }
}
