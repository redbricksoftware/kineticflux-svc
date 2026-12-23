import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBadRequestResponse, ApiConflictResponse, ApiBearerAuth, ApiCreatedResponse, ApiForbiddenResponse, ApiNoContentResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiParam, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { CreateMembershipDTO, PermissionENUM, RoleMembership, UpdateMembershipDTO } from '@kineticflux/shared-dto';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { type ActingPerson, ActingUser, CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { ListMembershipsQueryDTO } from '../dto/listMemberships.dto.js';
import { MembershipService, type OrgMembershipPage } from '../services/membership.service.js';

@ApiTags('Memberships')
@ApiBearerAuth()
@Controller('organizations/:orgId/memberships')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
@RequirePermissions(PermissionENUM.MEMBERSHIP_MANAGE)
export class MembershipController {
  constructor(private readonly service: MembershipService) {}

  @Get()
  @ApiOperation({
    summary: 'List memberships for an organization',
    description:
      'Returns one page of the role memberships in the org, active ones first and removed ones included, with the joined user (id/email/name/active) and role (id/name/enum). Supports search and a role filter. Requires MEMBERSHIP_MANAGE scoped to the orgId.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'UUID of the organization.' })
  @ApiOkResponse({
    description: 'Page of memberships matching the filters, with joined user and role info.',
    schema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              roleMembershipId: { type: 'string', format: 'uuid', example: '4d3b1f2a-9b1c-4f3e-8d6e-1c2a3b4c5d6e' },
              userId: { type: 'string', format: 'uuid', example: '4d3b1f2a-9b1c-4f3e-8d6e-1c2a3b4c5d6e' },
              user: {
                type: 'object',
                properties: {
                  userId: { type: 'string', format: 'uuid' },
                  emailOrUserName: { type: 'string', format: 'email' },
                  name: { type: 'string' },
                  isAccountActive: { type: 'boolean' },
                },
              },
              roleId: { type: 'string', format: 'uuid' },
              role: {
                type: 'object',
                properties: {
                  roleId: { type: 'string', format: 'uuid' },
                  roleENUM: { type: 'string', nullable: true },
                  name: { type: 'string' },
                },
              },
              organizationId: { type: 'string', format: 'uuid', nullable: true },
              isActive: { type: 'boolean' },
              deactivatedAt: { type: 'string', format: 'date-time', nullable: true },
              createdAt: { type: 'string', format: 'date-time', nullable: true },
            },
          },
        },
        total: { type: 'integer', example: 1 },
        page: { type: 'integer', example: 1 },
        pageSize: { type: 'integer', example: 20 },
      },
    },
  })
  @ApiBadRequestResponse({ description: 'Validation failure on a query parameter.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token.' })
  @ApiForbiddenResponse({ description: 'Caller lacks MEMBERSHIP_MANAGE in this org.' })
  list(@Param('orgId', ParseUUIDPipe) orgId: string, @Query() query: ListMembershipsQueryDTO): Promise<OrgMembershipPage> {
    return this.service.list(orgId, query);
  }

  @Post()
  @ApiOperation({
    summary: 'Add a member to the organization',
    description:
      'Creates a role membership granting the supplied user the supplied org-scoped role within this org. Platform-level roles are rejected. Requires MEMBERSHIP_MANAGE scoped to the orgId. Nobody can grant a role that allows more than their own, and only an owner can grant OWNER.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'UUID of the organization.' })
  @ApiCreatedResponse({ type: RoleMembership, description: 'The newly created membership.' })
  @ApiBadRequestResponse({ description: 'Validation failure or platform role supplied.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token.' })
  @ApiForbiddenResponse({ description: 'Caller lacks MEMBERSHIP_MANAGE in this org.' })
  @ApiNotFoundResponse({ description: 'Organization or user not found.' })
  @ApiConflictResponse({ description: 'User already has an active membership in this org.' })
  create(@CurrentUser() user: RequestUser, @ActingUser() acting: ActingPerson, @Param('orgId', ParseUUIDPipe) orgId: string, @Body() dto: CreateMembershipDTO): Promise<RoleMembership> {
    return this.service.create(orgId, dto, user.sub, acting.sub);
  }

  @Patch(':membershipId')
  @ApiOperation({
    summary: 'Update a membership',
    description: 'Updates the role and/or active state on a membership. Requires MEMBERSHIP_MANAGE scoped to the orgId. Nobody can grant a role that allows more than their own, and only an owner can grant OWNER or change the membership of an owner.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'UUID of the organization.' })
  @ApiParam({ name: 'membershipId', type: String, format: 'uuid', description: 'UUID of the membership.' })
  @ApiOkResponse({ type: RoleMembership, description: 'The updated membership.' })
  @ApiBadRequestResponse({ description: 'Validation failure on the body.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token.' })
  @ApiForbiddenResponse({ description: 'Caller lacks MEMBERSHIP_MANAGE in this org.' })
  @ApiNotFoundResponse({ description: 'Membership not found in this org.' })
  @ApiConflictResponse({ description: 'LAST_OWNER: nobody else is an active owner of this org. LAST_ADMINISTRATOR: nor an admin, and it had no owner.' })
  update(@CurrentUser() user: RequestUser, @ActingUser() acting: ActingPerson, @Param('orgId', ParseUUIDPipe) orgId: string, @Param('membershipId', ParseUUIDPipe) membershipId: string, @Body() dto: UpdateMembershipDTO): Promise<RoleMembership> {
    return this.service.update(orgId, membershipId, dto, user.sub, acting.sub);
  }

  @Delete(':membershipId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Remove a membership',
    description: 'Deactivates the membership for the supplied user in this org. Requires MEMBERSHIP_MANAGE scoped to the orgId. Only an owner can remove an owner.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'UUID of the organization.' })
  @ApiParam({ name: 'membershipId', type: String, format: 'uuid', description: 'UUID of the membership.' })
  @ApiNoContentResponse({ description: 'Membership removed.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token.' })
  @ApiForbiddenResponse({ description: 'Caller lacks MEMBERSHIP_MANAGE in this org.' })
  @ApiNotFoundResponse({ description: 'Membership not found in this org.' })
  @ApiConflictResponse({ description: 'LAST_OWNER: nobody else is an active owner of this org. LAST_ADMINISTRATOR: nor an admin, and it had no owner.' })
  async delete(@CurrentUser() user: RequestUser, @ActingUser() acting: ActingPerson, @Param('orgId', ParseUUIDPipe) orgId: string, @Param('membershipId', ParseUUIDPipe) membershipId: string): Promise<void> {
    await this.service.delete(orgId, membershipId, user.sub, acting.sub);
  }
}
