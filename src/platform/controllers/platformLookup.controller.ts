import { Controller, Get, Logger, Param, ParseUUIDPipe, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiForbiddenResponse, ApiOperation, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard.js';
import { PlatformLookupService } from '../services/platformLookup.service.js';
import { PlatformAuditLogService } from '../services/platformAuditLog.service.js';
import type { PlatformRequest } from '../helpers/platformRequest.js';

@ApiTags('Platform — Lookup')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth.' })
@ApiForbiddenResponse({ description: 'Caller lacks platform-admin role or PLATFORM_IMPERSONATE.' })
@Controller('platform/lookup')
// svc-24-F8: canonical guard order is authn → authz → platform-admin, matching
// the documented contract in the impersonation controller and every sibling.
// PermissionsRESTGuard does not depend on req.platformRole so the reorder has
// no functional impact, but the consistency matters for future auditors.
@UseGuards(AccessTokenGuard, PermissionsRESTGuard, PlatformAdminGuard)
@RequirePermissions(PermissionENUM.PLATFORM_IMPERSONATE)
export class PlatformLookupController {
  private readonly logger = new Logger(PlatformLookupController.name);

  constructor(
    private readonly svc: PlatformLookupService,
    private readonly audit: PlatformAuditLogService,
  ) {}

  @Get('users')
  @ApiOperation({ summary: 'Type-ahead user lookup for impersonation picker (PLATFORM_IMPERSONATE, audit-logged).' })
  async lookupUsers(@Query('q') q: string, @Query('limit') limit: string | undefined, @Req() req: PlatformRequest) {
    const out = await this.svc.lookupUsers(q ?? '', limit ? Number(limit) : undefined);
    await this.tryAudit(req, 'platform.impersonation.lookup.users', { q, resultCount: out.items.length });
    return out;
  }

  @Get('organizations')
  @ApiOperation({ summary: 'Type-ahead organization lookup for impersonation picker (PLATFORM_IMPERSONATE, audit-logged).' })
  async lookupOrgs(@Query('q') q: string, @Query('limit') limit: string | undefined, @Req() req: PlatformRequest) {
    const out = await this.svc.lookupOrganizations(q ?? '', limit ? Number(limit) : undefined);
    await this.tryAudit(req, 'platform.impersonation.lookup.organizations', { q, resultCount: out.items.length });
    return out;
  }

  @Get('users/:userId/memberships')
  @ApiOperation({ summary: "List a target user's organization memberships (PLATFORM_IMPERSONATE, audit-logged)." })
  async listUserMemberships(@Param('userId', ParseUUIDPipe) userId: string, @Req() req: PlatformRequest) {
    const out = await this.svc.lookupUserMemberships(userId);
    await this.tryAudit(req, 'platform.impersonation.lookup.userMemberships', {
      userId,
      resultCount: out.items.length,
    });
    return out;
  }

  private async tryAudit(req: PlatformRequest, action: string, metadata: Record<string, unknown>): Promise<void> {
    try {
      // PlatformAdminGuard + AccessTokenGuard guarantee req.user.sub and
      // req.platformRole are always present by the time this runs. Drop the
      // defensive nullish coalescing — 'unknown' would silently corrupt the
      // audit record if the guard contract were ever violated.
      await this.audit.auditPlatformAction({
        actorUserId: req.user.sub,
        actorRole: req.platformRole,
        action,
        targetOrgId: null,
        metadata,
      });
    } catch (err) {
      this.logger.warn(`${action} audit write failed`, err as Error);
    }
  }
}
