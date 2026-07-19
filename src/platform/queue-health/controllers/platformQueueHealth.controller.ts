import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { QueueHealthSnapshotDTO } from '@kineticflux/shared-dto/health/queueHealth.dto';
import { PermissionENUM } from '@kineticflux/shared-dto/enums/index';
import { AccessTokenGuard } from '../../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../../auth/guards/permissionsREST.guard.js';
import { PlatformAdminGuard } from '../../guards/platformAdmin.guard.js';
import { RequirePermissions } from '../../../auth/decorators/permissions.decorator.js';
import { QueueHealthSnapshotService } from '../services/queueHealthSnapshot.service.js';
import { QueueHealthStateService } from '../services/queueHealthState.service.js';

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
    // Warm path: serve the poller's cached snapshot. Cold path (no leader has
    // built one yet): build synchronously — now bounded to ≤3s per probe and
    // returning a degraded (empty-section) DTO instead of hanging the admin
    // request during a Redis blip (SVC-BUG-228). We drop the degraded flag; the
    // existing DTO with empty sections renders fine in the admin UI.
    const cached = this.state.getLatest();
    if (cached) return cached;
    return (await this.snapshotSvc.build()).snapshot;
  }
}
