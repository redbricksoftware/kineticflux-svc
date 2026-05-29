import { Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsInt, IsOptional, IsString, IsUUID, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';
import { PermissionENUM, PlatformAuditLogListDTO } from '@kineticflux/shared-dto';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard.js';
import { PlatformAuditLogService } from '../services/platformAuditLog.service.js';
import { withPlatformContext } from '../helpers/withPlatformContext.js';
import type { PlatformRequest } from '../helpers/platformRequest.js';

class PlatformAuditLogQueryDTO {
  @IsOptional() @IsString() cursor?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(200) limit?: number;
  @IsOptional() @IsString() actorUserId?: string;
  @IsOptional() @IsString() targetOrgId?: string;
  @IsOptional() @IsString() action?: string;
  @IsOptional() @IsUUID() impersonationSessionId?: string;
}

@ApiTags('Platform — Audit Log')
@ApiBearerAuth()
@Controller('platform/audit-log')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard, PlatformAdminGuard)
@RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
export class PlatformAuditLogController {
  constructor(private readonly svc: PlatformAuditLogService) {}

  @Get()
  @ApiOperation({ summary: 'Paginated audit-log entries (writes-only in v1).' })
  @ApiOkResponse({ type: PlatformAuditLogListDTO })
  list(@Query() q: PlatformAuditLogQueryDTO, @Req() req: PlatformRequest): Promise<PlatformAuditLogListDTO> {
    return withPlatformContext({ actorUserId: req.user.sub, actorRole: req.platformRole }, () =>
      this.svc.listAuditLog({
        limit: q.limit ?? 50,
        cursor: q.cursor ?? null,
        actorUserId: q.actorUserId,
        targetOrgId: q.targetOrgId,
        action: q.action,
        impersonationSessionId: q.impersonationSessionId,
      }),
    );
  }
}
