import { Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsIn, IsInt, IsOptional, IsString, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PlatformFailedRunsListDTO } from '../dto/platformRuns.dto.js';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard.js';
import { PlatformRunsService } from '../services/platformRuns.service.js';
import { withPlatformContext } from '../helpers/withPlatformContext.js';
import type { PlatformRequest } from '../helpers/platformRequest.js';

class PlatformRunsQueryDTO {
  @IsOptional() @IsString() cursor?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(200) limit?: number;
  @IsOptional() @IsIn(['24h', '7d', '30d']) window?: '24h' | '7d' | '30d';
  @IsOptional() @IsString() organizationId?: string;
}

@ApiTags('Platform — Runs')
@ApiBearerAuth()
@Controller('platform/runs/failed')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard, PlatformAdminGuard)
@RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
export class PlatformRunsController {
  constructor(private readonly svc: PlatformRunsService) {}

  @Get()
  @ApiOperation({ summary: 'Failed runs across all orgs (window 24h/7d/30d).' })
  @ApiOkResponse({ type: PlatformFailedRunsListDTO })
  list(@Query() q: PlatformRunsQueryDTO, @Req() req: PlatformRequest): Promise<PlatformFailedRunsListDTO> {
    return withPlatformContext({ actorUserId: req.user.sub, actorRole: req.platformRole }, () =>
      this.svc.listFailedRuns({
        limit: q.limit ?? 50,
        cursor: q.cursor ?? null,
        window: q.window ?? '24h',
        organizationId: q.organizationId,
      }),
    );
  }
}
