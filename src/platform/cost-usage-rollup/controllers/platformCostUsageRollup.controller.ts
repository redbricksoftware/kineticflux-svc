// svc/src/platform/cost-usage-rollup/controllers/platformCostUsageRollup.controller.ts
import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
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

  // svc-24-F6: each call fans out to token-svc HTTP + a cross-org SUM aggregate
  // over flow_run_vertex_results + an IN-query for org names — all uncached.
  // A platform admin's leaked token or a dashboard auto-refresh loop can amplify
  // this into a sustained read-replica + token-svc load spike.  Cap at 6/min
  // (one every 10 s), mirroring the treatment given to platform search.
  @Throttle({ default: { ttl: 60_000, limit: 6 } })
  @Get()
  @ApiOperation({ summary: 'Cross-org cost & compute rollup (24h KPI + per-org table + top-10 spenders).' })
  @ApiOkResponse({ type: PlatformCostUsageSnapshotDTO })
  async snapshot(): Promise<PlatformCostUsageSnapshotDTO> {
    return this.snapshotSvc.build();
  }
}
