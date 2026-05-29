import { Controller, Get, Param, ParseUUIDPipe, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiForbiddenResponse, ApiOkResponse, ApiOperation, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { IsBooleanString, IsInt, IsOptional, IsString, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { AuditPlatformAccess } from '../decorators/auditPlatformAccess.decorator.js';
import { PlatformFlowDetailDTO, PlatformFlowListDTO } from '../dto/platformFlows.dto.js';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard.js';
import { PlatformFlowsService } from '../services/platformFlows.service.js';
import { withPlatformContext } from '../helpers/withPlatformContext.js';
import type { PlatformRequest } from '../helpers/platformRequest.js';

class PlatformFlowsQueryDTO {
  @IsOptional() @IsString() cursor?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
  @IsOptional() @IsString() organizationId?: string;
  @IsOptional() @IsString() connectorVendor?: string;
  @IsOptional() @IsBooleanString() isActive?: string;
  @IsOptional() @IsString() search?: string;
}

@ApiTags('Platform — Flows')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth.' })
@ApiForbiddenResponse({ description: 'Caller lacks platform-admin role.' })
@Controller('platform/flows')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard, PlatformAdminGuard)
@RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
export class PlatformFlowsController {
  constructor(private readonly svc: PlatformFlowsService) {}

  @Get()
  @ApiOperation({ summary: 'All flows in every org, cursor-paginated.' })
  @ApiOkResponse({ type: PlatformFlowListDTO })
  list(@Query() q: PlatformFlowsQueryDTO, @Req() req: PlatformRequest): Promise<PlatformFlowListDTO> {
    return withPlatformContext({ actorUserId: req.user.sub, actorRole: req.platformRole }, () =>
      this.svc.listFlows({
        limit: q.limit ?? 25,
        cursor: q.cursor ?? null,
        organizationId: q.organizationId,
        connectorVendor: q.connectorVendor,
        isActive: q.isActive === undefined ? undefined : q.isActive === 'true',
        search: q.search,
      }),
    );
  }

  @AuditPlatformAccess({ action: 'flow.viewed', targetResourceType: 'flow', targetResourceIdParam: 'flowId' })
  @Get(':orgId/:flowId')
  @ApiOperation({ summary: 'Read-only flow detail (published version, falls back to draft).' })
  @ApiOkResponse({ type: PlatformFlowDetailDTO })
  detail(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowId', ParseUUIDPipe) flowId: string, @Req() req: PlatformRequest): Promise<PlatformFlowDetailDTO> {
    return withPlatformContext({ actorUserId: req.user.sub, actorRole: req.platformRole }, () => this.svc.getFlowDetail(orgId, flowId));
  }
}
