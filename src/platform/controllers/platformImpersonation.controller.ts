import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsInt, IsISO8601, IsOptional, IsString, IsUUID, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';
import { PermissionENUM, StartImpersonationBodyDTO } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard.js';
import { PlatformImpersonationService } from '../services/platformImpersonation.service.js';
import type { PlatformRequest } from '../helpers/platformRequest.js';

class HistoryQueryDTO {
  @IsOptional() @IsString() cursor?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(200) limit?: number;
  @IsOptional() @IsUUID() adminUserId?: string;
  @IsOptional() @IsUUID() targetOrgId?: string;
  @IsOptional() @IsISO8601() since?: string;
  @IsOptional() @IsISO8601() until?: string;
}

@ApiTags('Platform — Impersonation')
@ApiBearerAuth()
@Controller('platform/impersonate')
// Guard order matches every other platform controller (platformFlows,
// platformEventLog, queueMetrics, …): authn → authz → platform-admin.
// (svc-auth-rbac-5)
@UseGuards(AccessTokenGuard, PermissionsRESTGuard, PlatformAdminGuard)
export class PlatformImpersonationController {
  constructor(private readonly svc: PlatformImpersonationService) {}

  @Post()
  @RequirePermissions(PermissionENUM.PLATFORM_IMPERSONATE)
  @HttpCode(201)
  @ApiOperation({ summary: 'Start an impersonation session (PLATFORM_IMPERSONATE).' })
  start(@Body() body: StartImpersonationBodyDTO, @Req() req: PlatformRequest) {
    return this.svc.start({
      adminUserId: req.user.sub,
      adminRole: req.platformRole,
      targetUserId: body.targetUserId,
      targetOrgId: body.targetOrgId,
      reason: body.reason,
    });
  }

  @Post('end')
  @RequirePermissions(PermissionENUM.PLATFORM_IMPERSONATE)
  @HttpCode(204)
  @ApiOperation({ summary: 'End the current impersonation session.' })
  end(@Req() req: PlatformRequest) {
    return this.svc.end({ adminUserId: req.user.sub, adminRole: req.platformRole, endReason: 'user' });
  }

  @Get('current')
  @RequirePermissions(PermissionENUM.PLATFORM_IMPERSONATE)
  @ApiOperation({ summary: 'Return the current impersonation session for this admin (or null).' })
  current(@Req() req: PlatformRequest) {
    return this.svc.getCurrent(req.user.sub);
  }

  @Get('history')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Paginated impersonation-session history (oversight).' })
  history(@Query() q: HistoryQueryDTO) {
    return this.svc.listHistory({
      cursor: q.cursor,
      limit: q.limit ?? 50,
      adminUserId: q.adminUserId,
      targetOrgId: q.targetOrgId,
      since: q.since,
      until: q.until,
    });
  }

  @Get('sessions/:id')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Full session detail + elevations timeline.' })
  sessionDetail(@Param('id', ParseUUIDPipe) id: string) {
    return this.svc.getSessionDetail(id);
  }
}
