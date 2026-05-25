// svc/src/platform/cost-usage-rollup/controllers/platformCostUsageRollup.controller.ts
import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { PlatformCostUsageSnapshotDTO } from '@kineticflux/shared-dto/dist/cost/platformCostUsage.dto';
import { PermissionENUM } from '@kineticflux/shared-dto/dist/shared/enums';
import { AccessTokenGuard } from '../../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../../auth/guards/permissionsREST.guard';
import { PlatformAdminGuard } from '../../guards/platformAdmin.guard';
import { RequirePermissions } from '../../../auth/decorators/permissions.decorator';
import { CostUsageSnapshotService } from '../services/costUsageSnapshot.service';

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
