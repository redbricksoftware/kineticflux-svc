import { Controller, Get, Logger, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiForbiddenResponse, ApiOperation, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard.js';
import { PlatformSearchService } from '../services/platformSearch.service.js';
import { PlatformAuditLogService } from '../services/platformAuditLog.service.js';
import type { PlatformRequest } from '../helpers/platformRequest.js';

@ApiTags('Platform — Search')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth.' })
@ApiForbiddenResponse({ description: 'Caller lacks platform-admin role.' })
@Controller('platform/search')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard, PlatformAdminGuard)
@RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
export class PlatformSearchController {
  private readonly logger = new Logger(PlatformSearchController.name);

  constructor(
    private readonly svc: PlatformSearchService,
    private readonly audit: PlatformAuditLogService,
  ) {}

  // Cross-org trigram search is comparatively expensive; cap it per-IP so a
  // platform admin's leaked token (or a typo loop in the console) can't hammer
  // the DB. 30/min is far above any interactive search cadence. (R-10.7)
  @Throttle({ default: { ttl: 60_000, limit: 30 } })
  @Get()
  @ApiOperation({ summary: 'Global cross-org search (UUID / email / external-org-id exact + trigram free-text)' })
  async search(@Query('q') q: string, @Query('limit') limit: string | undefined, @Req() req: PlatformRequest) {
    // Pass the raw string through; service normalises / clamps the value (svc-29-F3 / XC-dos-limits-F6).
    const out = await this.svc.search(q, limit !== undefined ? Number(limit) : undefined);

    // Audit, but degrade quietly if it fails — search is a read, not a mutation.
    try {
      await this.audit.auditPlatformAction({
        actorUserId: req.user.sub,
        // Use the real platform role populated by PlatformAdminGuard — not a
        // hard-coded literal. SUPER_ADMIN can reach this handler and must be
        // recorded accurately for forensic integrity (svc-24-F1).
        actorRole: req.platformRole,
        action: 'platform.search.executed',
        targetOrgId: null,
        metadata: { q, interpretedAs: out.interpretedAs, resultCount: out.items.length },
      });
    } catch (err) {
      this.logger.warn('platform.search audit write failed', err);
    }

    return out;
  }
}
