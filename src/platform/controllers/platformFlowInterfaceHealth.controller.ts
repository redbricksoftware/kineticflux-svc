import { Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsInt, IsOptional, IsString, IsUUID, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PlatformFlowInterfaceHealthListDTO } from '../dto/platformFlowInterfaceHealth.dto.js';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard.js';
import { PlatformFlowInterfaceHealthService } from '../services/platformFlowInterfaceHealth.service.js';
import { withPlatformContext } from '../helpers/withPlatformContext.js';
import type { PlatformRequest } from '../helpers/platformRequest.js';

class PlatformFlowInterfaceHealthQueryDTO {
  @IsOptional() @IsString() cursor?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(200) limit?: number;
  @IsOptional() @IsUUID() organizationId?: string;
}

/**
 * Platform-admin inventory of flows whose PUBLISHED interface no longer
 * derives to a schema — the flows that went dark on their own when the flow
 * I/O vocabulary tightened (FLOWIO-TYPES-FU f). Display-only; fixing one means
 * the org editing and republishing its FlowInputTrigger.
 *
 * Deliberately NOT org-facing. It is a cross-org sweep over tenant data whose
 * value is finding orgs that have not noticed yet.
 */
@ApiTags('Platform — Flow interface health')
@ApiBearerAuth()
@Controller('platform/flow-interface-health')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard, PlatformAdminGuard)
@RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
export class PlatformFlowInterfaceHealthController {
  constructor(private readonly svc: PlatformFlowInterfaceHealthService) {}

  @Get()
  @ApiOperation({ summary: 'Cross-org list of published flows whose declared interface can no longer be derived to a schema (display-only).' })
  @ApiOkResponse({ type: PlatformFlowInterfaceHealthListDTO })
  list(@Query() q: PlatformFlowInterfaceHealthQueryDTO, @Req() req: PlatformRequest): Promise<PlatformFlowInterfaceHealthListDTO> {
    return withPlatformContext({ actorUserId: req.user.sub, actorRole: req.platformRole }, () =>
      this.svc.list({
        limit: q.limit ?? 50,
        cursor: q.cursor ?? null,
        organizationId: q.organizationId,
      }),
    );
  }
}
