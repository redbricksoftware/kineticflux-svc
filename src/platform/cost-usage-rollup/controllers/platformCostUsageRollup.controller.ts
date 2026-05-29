// svc/src/platform/cost-usage-rollup/controllers/platformCostUsageRollup.controller.ts
import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { PlatformCostUsageSnapshotDTO } from '@kineticflux/shared-dto/cost/platformCostUsage.dto';
import { PermissionENUM } from '@kineticflux/shared-dto/enums/index';
import { AccessTokenGuard } from '../../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../../auth/guards/permissionsREST.guard.js';
import { PlatformAdminGuard } from '../../guards/platformAdmin.guard.js';
import { RequirePermissions } from '../../../auth/decorators/permissions.decorator.js';
import { CostUsageSnapshotService } from '../services/costUsageSnapshot.service.js';

@ApiTags('Platform Cost & Usage')
@ApiBearerAuth()
@Controller('platform/cost-usage')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard, PlatformAdminGuard)
@RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
export class PlatformCostUsageRollupController {
  constructor(private readonly snapshotSvc: CostUsageSnapshotService) {}

  @Get()
  @ApiOperation({ summary: 'Cross-org cost & compute rollup (24h KPI + per-org table + top-10 spenders).' })
  @ApiOkResponse({ type: PlatformCostUsageSnapshotDTO })
  async snapshot(): Promise<PlatformCostUsageSnapshotDTO> {
    return this.snapshotSvc.build();
  }
}
