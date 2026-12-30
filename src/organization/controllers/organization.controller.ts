import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import { ListOrgsQueryDTO, ListOrgsResponseDTO, Organization, PermissionENUM, RoleMembership, UpdateOrganizationDTO } from '@kineticflux/shared-dto';
import { ActingUser, CurrentUser } from '../../auth/decorators/user.decorator.js';
import type { ActingPerson, RequestUser } from '../../auth/decorators/user.decorator.js';
import { NoPermissionCheck, RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { CreateOrganizationWithOwnerDTO, NameFirstOwnerDTO } from '../dto/firstOwner.dto.js';
import { OrganizationCreationDTO } from '../dto/organizationCreation.dto.js';
import { FirstOwnerService } from '../services/firstOwner.service.js';
import { OrganizationService } from '../services/organization.service.js';
import { OrganizationLimitService } from '../services/organizationLimit.service.js';
import { auditActorOf } from '../../auth/helpers/auditActor.js';

@ApiTags('Organizations')
@ApiBearerAuth()
@Controller('organizations')
@UseGuards(AccessTokenGuard)
export class OrganizationController {
  constructor(
    private readonly service: OrganizationService,
    private readonly firstOwner: FirstOwnerService,
    private readonly limit: OrganizationLimitService,
  ) {}

  // SECURITY (audit svc-H4): GET /organizations is intentionally auth-only,
  // not gated by PermissionsRESTGuard. The route is not org-scoped (no
  // :orgId), so PermissionsRESTGuard's effective-permissions calculation
  // would exclude org-scoped grants (it only counts platform-level entries
  // when orgIdFromPath is null) and lock out every regular user. The service
  // re-implements visibility (platform admins see all; regular users see
  // only orgs they belong to) — that filter is the actual access control
  // here. Treat any future change to OrganizationService.list visibility
  // logic as a security-sensitive change.
  //
  // Auth-only opt-out from the global PermissionsRESTGuard (keeps the global
  // AccessTokenGuard — a JWT is still required). The :orgId handlers below keep
  // their @RequirePermissions and stay gated.
  @Get()
  @NoPermissionCheck()
  @ApiOperation({
    summary: 'List organizations the user can see',
    description: 'Returns a paged list of organizations. Platform admins see all orgs; regular users see only the orgs they belong to. Supports search, isActive, and paging.',
  })
  @ApiOkResponse({ type: ListOrgsResponseDTO, description: 'Page of organizations matching the filters.' })
  @ApiBadRequestResponse({ description: 'Validation failure on a query parameter.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token.' })
  list(@ActingUser() acting: ActingPerson, @Query() query: ListOrgsQueryDTO): Promise<ListOrgsResponseDTO> {
    return this.service.list(acting, query);
  }

  @Post()
  @UseGuards(PermissionsRESTGuard)
  @RequirePermissions(PermissionENUM.SUPER_ADMIN_SUPER_ADMIN)
  @ApiOperation({
    summary: 'Create an organization',
    description: 'Creates a new tenant organization. Slug auto-derived from name when omitted. May name the first owner by email. Requires SUPER_ADMIN_SUPER_ADMIN.',
  })
  @ApiCreatedResponse({ type: Organization, description: 'The newly created organization.' })
  @ApiBadRequestResponse({ description: 'Validation failure on the body.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token.' })
  @ApiForbiddenResponse({ description: 'Caller lacks SUPER_ADMIN_SUPER_ADMIN, or the first owner is platform staff.' })
  @ApiConflictResponse({ description: 'Slug already in use, or the installation has an organization and may have only one (SINGLE_ORGANIZATION_ONLY).' })
  @ApiUnprocessableEntityResponse({ description: 'No active account has the email address of the first owner.' })
  create(@Body() dto: CreateOrganizationWithOwnerDTO, @CurrentUser() user: RequestUser): Promise<Organization> {
    return this.service.create(dto, auditActorOf(user));
  }

  @Post(':orgId/first-owner')
  @UseGuards(PermissionsRESTGuard)
  @RequirePermissions(PermissionENUM.SUPER_ADMIN_SUPER_ADMIN)
  @ApiOperation({
    summary: 'Name the first owner of an organization',
    description: 'Makes the holder of an existing account the OWNER. Works once, and only for an organization that never had an owner or admin. Requires SUPER_ADMIN_SUPER_ADMIN.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'UUID of the organization.' })
  @ApiCreatedResponse({ type: RoleMembership, description: 'The membership of the owner.' })
  @ApiBadRequestResponse({ description: 'Validation failure on the body.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token.' })
  @ApiForbiddenResponse({ description: 'Caller lacks SUPER_ADMIN_SUPER_ADMIN, or the person is platform staff.' })
  @ApiNotFoundResponse({ description: 'No organization with the given ID.' })
  @ApiConflictResponse({ description: 'The organization has, or once had, an owner or admin.' })
  @ApiUnprocessableEntityResponse({ description: 'No active account has this email address.' })
  nameFirstOwner(@Param('orgId', ParseUUIDPipe) orgId: string, @Body() dto: NameFirstOwnerDTO, @CurrentUser() user: RequestUser): Promise<RoleMembership> {
    return this.firstOwner.name(orgId, dto.email, auditActorOf(user));
  }

  // Above :orgId, which would take the path for an id.
  @Get('creation')
  @UseGuards(PermissionsRESTGuard)
  @RequirePermissions(PermissionENUM.SUPER_ADMIN_SUPER_ADMIN)
  @ApiOperation({
    summary: 'Whether an organization can be created',
    description: 'An installation has one organization, unless ALLOW_MULTIPLE_ORGANIZATIONS is on. Requires SUPER_ADMIN_SUPER_ADMIN, as creating does.',
  })
  @ApiOkResponse({ type: OrganizationCreationDTO, description: 'What this installation allows, and whether creating would be refused now.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token.' })
  @ApiForbiddenResponse({ description: 'Caller lacks SUPER_ADMIN_SUPER_ADMIN.' })
  creation(): Promise<OrganizationCreationDTO> {
    return this.limit.creation();
  }

  @Get(':orgId')
  @UseGuards(PermissionsRESTGuard)
  @RequirePermissions(PermissionENUM.ORGANIZATION_READ)
  @ApiOperation({
    summary: 'Get an organization by ID',
    description: 'Returns one organization. Requires ORGANIZATION_READ scoped to the orgId.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'UUID of the organization.' })
  @ApiOkResponse({ type: Organization, description: 'The requested organization.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token.' })
  @ApiForbiddenResponse({ description: 'Caller lacks ORGANIZATION_READ in this org.' })
  @ApiNotFoundResponse({ description: 'No organization with the given ID.' })
  get(@Param('orgId', ParseUUIDPipe) orgId: string): Promise<Organization> {
    return this.service.get(orgId);
  }

  @Patch(':orgId')
  @UseGuards(PermissionsRESTGuard)
  @RequirePermissions(PermissionENUM.ORGANIZATION_UPDATE)
  @ApiOperation({
    summary: 'Update an organization',
    description:
      'Updates display name, slug, or active state. Requires ORGANIZATION_UPDATE scoped to the orgId. An organization may suspend itself (isActive=false) and undo that; a suspension made by platform staff is lifted by staff only (403 SUSPENDED_BY_STAFF).',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'UUID of the organization.' })
  @ApiOkResponse({ type: Organization, description: 'The updated organization.' })
  @ApiBadRequestResponse({ description: 'Validation failure on the body.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token.' })
  @ApiForbiddenResponse({ description: 'Caller lacks ORGANIZATION_UPDATE in this org, or staff suspended it and the caller is not staff.' })
  @ApiNotFoundResponse({ description: 'No organization with the given ID.' })
  @ApiConflictResponse({ description: 'New slug already in use.' })
  update(@CurrentUser() user: RequestUser, @Param('orgId', ParseUUIDPipe) orgId: string, @Body() dto: UpdateOrganizationDTO): Promise<Organization> {
    return this.service.update(user, orgId, dto);
  }

  @Delete(':orgId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(PermissionsRESTGuard)
  @RequirePermissions(PermissionENUM.ORGANIZATION_DELETE)
  @ApiOperation({
    summary: 'Soft-delete an organization',
    description: 'Soft-deletes an organization. Requires ORGANIZATION_DELETE scoped to the orgId.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'UUID of the organization to delete.' })
  @ApiNoContentResponse({ description: 'Organization deleted.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token.' })
  @ApiForbiddenResponse({ description: 'Caller lacks ORGANIZATION_DELETE in this org.' })
  @ApiNotFoundResponse({ description: 'No organization with the given ID.' })
  async delete(@CurrentUser() user: RequestUser, @Param('orgId', ParseUUIDPipe) orgId: string): Promise<void> {
    await this.service.softDelete(orgId, user.sub);
  }
}
