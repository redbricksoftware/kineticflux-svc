import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { QueueHealthSnapshotDTO } from '@kineticflux/shared-dto/dist/health/queueHealth.dto';
import { PermissionENUM } from '@kineticflux/shared-dto/dist/shared/enums';
import { AccessTokenGuard } from '../../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../../auth/guards/permissionsREST.guard';
import { PlatformAdminGuard } from '../../guards/platformAdmin.guard';
import { RequirePermissions } from '../../../auth/decorators/permissions.decorator';
import { QueueHealthSnapshotService } from '../services/queueHealthSnapshot.service';
import { QueueHealthStateService } from '../services/queueHealthState.service';

@ApiTags('Platform Queue Health')
@ApiBearerAuth()
@Controller('platform/queue-health')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard, PlatformAdminGuard)
@RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
export class PlatformQueueHealthController {
  constructor(
    private readonly snapshotSvc: QueueHealthSnapshotService,
    private readonly state: QueueHealthStateService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Current queue-depth + live workers + wedged count + last 10 failures.' })
  @ApiOkResponse({ type: QueueHealthSnapshotDTO })
  async snapshot(): Promise<QueueHealthSnapshotDTO> {
    const cached = this.state.getLatest();
    if (cached) return cached;
    return this.snapshotSvc.build();
  }
}
