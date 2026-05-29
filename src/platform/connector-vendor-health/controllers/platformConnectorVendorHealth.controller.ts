import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ConnectorVendorHealthSnapshotDTO } from '@kineticflux/shared-dto/health/connectorVendorHealth.dto';
import { PermissionENUM } from '@kineticflux/shared-dto/enums/index';
import { AccessTokenGuard } from '../../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../../auth/guards/permissionsREST.guard.js';
import { PlatformAdminGuard } from '../../guards/platformAdmin.guard.js';
import { RequirePermissions } from '../../../auth/decorators/permissions.decorator.js';
import { ConnectorVendorHealthSnapshotService } from '../services/connectorVendorHealthSnapshot.service.js';

@ApiTags('Platform Connector Vendor Health')
@ApiBearerAuth()
@Controller('platform/connector-vendor-health')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard, PlatformAdminGuard)
@RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
export class PlatformConnectorVendorHealthController {
  constructor(private readonly snapshotSvc: ConnectorVendorHealthSnapshotService) {}

  @Get()
  @ApiOperation({ summary: '24h per-vendor outbound rollup + KPI + 7d recent vendor failures.' })
  @ApiOkResponse({ type: ConnectorVendorHealthSnapshotDTO })
  async snapshot(): Promise<ConnectorVendorHealthSnapshotDTO> {
    return this.snapshotSvc.build();
  }
}
