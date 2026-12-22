import { Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiForbiddenResponse, ApiNoContentResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiParam, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { IsInt, IsOptional, IsUUID, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { NoPermissionCheck, RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { ConnectedAppsService, type ConnectedAppsPage } from '../services/connectedApps.service.js';

export class ConnectedAppsQueryDTO {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) offset?: number;
}

export class OrganizationConnectedAppsQueryDTO extends ConnectedAppsQueryDTO {
  @IsOptional() @IsUUID() userId?: string;
}

const pageOf = (q: ConnectedAppsQueryDTO): { limit: number; offset: number } => ({ limit: q.limit ?? 50, offset: q.offset ?? 0 });

/** The signed-in user's own connected apps, in every organization (svc-071-01). */
@ApiTags('OAuth 2.1 — Connected apps')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie/token.' })
@Controller('oauth/connected-apps')
@UseGuards(AccessTokenGuard)
export class ConnectedAppsController {
  constructor(private readonly apps: ConnectedAppsService) {}

  @Get()
  @NoPermissionCheck() // everyone may see what they themselves connected; the service only looks at the caller's own rows
  @ApiOperation({ summary: 'List the apps the signed-in user connected' })
  @ApiOkResponse({ description: '{ items, total, limit, offset }, newest first. Revoked apps are left out.' })
  list(@CurrentUser() user: RequestUser, @Query() q: ConnectedAppsQueryDTO): Promise<ConnectedAppsPage> {
    return this.apps.list({ userId: user.sub }, pageOf(q));
  }

  @Delete(':consentGrantId')
  @NoPermissionCheck() // everyone may cut off what they themselves connected; anyone else's consent is a 404
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Revoke one of your own connected apps', description: 'Its access and refresh tokens stop working at once, on every server. Repeating the call is harmless.' })
  @ApiParam({ name: 'consentGrantId', type: String, format: 'uuid' })
  @ApiNoContentResponse({ description: 'Revoked.' })
  @ApiNotFoundResponse({ description: 'You have no such connected app.' })
  revoke(@CurrentUser() user: RequestUser, @Param('consentGrantId', ParseUUIDPipe) consentGrantId: string): Promise<void> {
    return this.apps.revoke({ userId: user.sub }, consentGrantId, user.sub);
  }
}

/** The apps people connected to one organization, for whoever manages its members (svc-071-01). */
@ApiTags('OAuth 2.1 — Connected apps')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie/token.' })
@ApiForbiddenResponse({ description: 'Caller lacks MEMBERSHIP_MANAGE in this org.' })
@ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'UUID of the organization.' })
@Controller('organizations/:orgId/connected-apps')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
@RequirePermissions(PermissionENUM.MEMBERSHIP_MANAGE)
export class OrganizationConnectedAppsController {
  constructor(private readonly apps: ConnectedAppsService) {}

  @Get()
  @ApiOperation({ summary: 'List the apps people connected to this organization', description: 'Optionally only those of one user (?userId=).' })
  @ApiOkResponse({ description: '{ items, total, limit, offset }, newest first. Revoked apps are left out.' })
  list(@Param('orgId', ParseUUIDPipe) organizationId: string, @Query() q: OrganizationConnectedAppsQueryDTO): Promise<ConnectedAppsPage> {
    return this.apps.list({ organizationId, ...(q.userId ? { userId: q.userId } : {}) }, pageOf(q));
  }

  @Delete(':consentGrantId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: "Revoke a person's connected app in this organization", description: 'Its access and refresh tokens stop working at once, on every server. Repeating the call is harmless.' })
  @ApiParam({ name: 'consentGrantId', type: String, format: 'uuid' })
  @ApiNoContentResponse({ description: 'Revoked.' })
  @ApiNotFoundResponse({ description: 'This organization has no such connected app.' })
  revoke(@Param('orgId', ParseUUIDPipe) organizationId: string, @Param('consentGrantId', ParseUUIDPipe) consentGrantId: string, @CurrentUser() user: RequestUser): Promise<void> {
    return this.apps.revoke({ organizationId }, consentGrantId, user.sub);
  }
}
