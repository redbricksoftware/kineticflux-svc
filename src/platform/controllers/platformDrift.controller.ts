import { Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsInt, IsOptional, IsString, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { PlatformDriftListDTO } from '../dto/platformDrift.dto';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard';
import { PlatformDriftService } from '../services/platformDrift.service';
import { withPlatformContext } from '../helpers/withPlatformContext';
import type { PlatformRequest } from '../helpers/platformRequest';

class PlatformDriftQueryDTO {
  @IsOptional() @IsString() cursor?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(200) limit?: number;
  @IsOptional() @IsString() organizationId?: string;
  @IsOptional() @IsString() componentName?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) minVersionsBehind?: number;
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
    return withPlatformContext(
      { actorUserId: req.user.sub, actorRole: req.platformRole },
      () =>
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
