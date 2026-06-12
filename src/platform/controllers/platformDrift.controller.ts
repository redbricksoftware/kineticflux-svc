import { Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsInt, IsOptional, IsString, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PlatformDriftListDTO } from '../dto/platformDrift.dto.js';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard.js';
import { PlatformDriftService } from '../services/platformDrift.service.js';
import { withPlatformContext } from '../helpers/withPlatformContext.js';
import type { PlatformRequest } from '../helpers/platformRequest.js';

class PlatformDriftQueryDTO {
  @IsOptional() @IsString() cursor?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(200) limit?: number;
  @IsOptional() @IsString() organizationId?: string;
  @IsOptional() @IsString() componentName?: string;
  // svc-24-F7: add @Max to match the two-sided-bound convention used by every
  // other numeric query param in these platform DTOs. A very large value merely
  // narrows results but is an unbounded numeric input on a platform endpoint.
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(1000) minVersionsBehind?: number;
}

@ApiTags('Platform — Drift')
@ApiBearerAuth()
@Controller('platform/drift')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard, PlatformAdminGuard)
@RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
export class PlatformDriftController {
  constructor(private readonly svc: PlatformDriftService) {}

  @Get()
  @ApiOperation({ summary: 'Cross-org component drift heatmap (display-only).' })
  @ApiOkResponse({ type: PlatformDriftListDTO })
  list(@Query() q: PlatformDriftQueryDTO, @Req() req: PlatformRequest): Promise<PlatformDriftListDTO> {
    return withPlatformContext({ actorUserId: req.user.sub, actorRole: req.platformRole }, () =>
      this.svc.listDrift({
        limit: q.limit ?? 50,
        cursor: q.cursor ?? null,
        organizationId: q.organizationId,
        componentName: q.componentName,
        minVersionsBehind: q.minVersionsBehind ?? 1,
      }),
    );
  }
}
