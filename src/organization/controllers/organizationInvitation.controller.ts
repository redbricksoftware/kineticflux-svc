import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiConflictResponse,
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
import { PermissionENUM } from '@kineticflux/shared-dto';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { type ActingPerson, ActingUser, CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { CreateOrganizationInvitationDTO } from '../dto/organizationInvitation.dto.js';
import { OrganizationInvitationService, type OrganizationInvitationListResponseDTO, type OrganizationInvitationMutationResponseDTO } from '../services/organizationInvitation.service.js';

@ApiTags('Organization Invitations')
@ApiBearerAuth()
@Controller('organizations/:orgId/invitations')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
@RequirePermissions(PermissionENUM.MEMBERSHIP_MANAGE)
export class OrganizationInvitationController {
  constructor(private readonly service: OrganizationInvitationService) {}

  @Get()
  @ApiOperation({ summary: 'List open and expired invitations for an organization' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ description: 'Invitations, mail configuration flag, and roles the caller may grant.' })
  @ApiUnauthorizedResponse()
  @ApiForbiddenResponse()
  list(@ActingUser() acting: ActingPerson, @Param('orgId', ParseUUIDPipe) orgId: string): Promise<OrganizationInvitationListResponseDTO> {
    return this.service.list(orgId, acting.sub);
  }

  @Post()
  @ApiOperation({ summary: 'Invite a person by email to join the organization' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiCreatedResponse({ description: 'Invitation created and email attempted.' })
  @ApiConflictResponse({ description: 'Already a member, open invitation exists, or rate limited.' })
  @ApiUnprocessableEntityResponse({ description: 'Mail delivery is not configured.' })
  @ApiForbiddenResponse()
  create(@CurrentUser() user: RequestUser, @ActingUser() acting: ActingPerson, @Param('orgId', ParseUUIDPipe) orgId: string, @Body() dto: CreateOrganizationInvitationDTO): Promise<OrganizationInvitationMutationResponseDTO> {
    return this.service.create(orgId, dto, user.sub, acting.sub);
  }

  @Post(':invitationId/resend')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Rotate token, extend expiry, and resend an invitation email' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiParam({ name: 'invitationId', type: String, format: 'uuid' })
  @ApiOkResponse({ description: 'Invitation resent.' })
  @ApiNotFoundResponse()
  @ApiUnprocessableEntityResponse({ description: 'Mail delivery is not configured.' })
  @ApiForbiddenResponse()
  resend(@CurrentUser() user: RequestUser, @ActingUser() acting: ActingPerson, @Param('orgId', ParseUUIDPipe) orgId: string, @Param('invitationId', ParseUUIDPipe) invitationId: string): Promise<OrganizationInvitationMutationResponseDTO> {
    return this.service.resend(orgId, invitationId, user.sub, acting.sub);
  }

  @Delete(':invitationId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Withdraw an open or expired invitation' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiParam({ name: 'invitationId', type: String, format: 'uuid' })
  @ApiNoContentResponse()
  @ApiNotFoundResponse()
  @ApiForbiddenResponse()
  async withdraw(@CurrentUser() user: RequestUser, @ActingUser() acting: ActingPerson, @Param('orgId', ParseUUIDPipe) orgId: string, @Param('invitationId', ParseUUIDPipe) invitationId: string): Promise<void> {
    await this.service.withdraw(orgId, invitationId, user.sub, acting.sub);
  }
}
