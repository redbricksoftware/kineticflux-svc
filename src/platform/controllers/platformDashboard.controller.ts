import { Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiOkResponse,
  ApiOperation,
  ApiQuery,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { IsIn, IsOptional } from 'class-validator';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { PlatformDashboardDTO } from '../dto/platformDashboard.dto';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard';
import { PlatformDashboardService } from '../services/platformDashboard.service';
import { withPlatformContext } from '../helpers/withPlatformContext';
import type { PlatformRequest } from '../helpers/platformRequest';

class PlatformDashboardQueryDTO {
  @IsOptional() @IsIn(['24h', '7d', '30d']) window?: '24h' | '7d' | '30d';
}

@ApiTags('Platform — Dashboard')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth.' })
@ApiForbiddenResponse({ description: 'Caller lacks platform-admin role.' })
@Controller('platform/dashboard')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard, PlatformAdminGuard)
@RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
export class PlatformDashboardController {
  constructor(private readonly svc: PlatformDashboardService) {}

  @Get()
  @ApiOperation({ summary: 'Cross-org KPIs + top orgs + runs over time.' })
  @ApiQuery({ name: 'window', required: false, enum: ['24h', '7d', '30d'] })
  @ApiOkResponse({ type: PlatformDashboardDTO })
  getDashboard(@Query() q: PlatformDashboardQueryDTO, @Req() req: PlatformRequest): Promise<PlatformDashboardDTO> {
    return withPlatformContext(
      { actorUserId: req.user.sub, actorRole: req.platformRole },
      () => this.svc.getDashboard({ window: q.window ?? '24h' }),
    );
  }
}
