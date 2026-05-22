import { Controller, Get, Sse, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { map, Observable } from 'rxjs';
import { PlatformHealthSnapshotDTO } from '@kineticflux/shared-dto/dist/platform/platformHealth.dto';
import { PermissionENUM } from '@kineticflux/shared-dto/dist/shared/enums';
import { AccessTokenGuard } from '../../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../../auth/guards/permissionsREST.guard';
import { PlatformAdminGuard } from '../../guards/platformAdmin.guard';
import { RequirePermissions } from '../../../auth/decorators/permissions.decorator';
import { HealthSseBroadcasterService } from '../services/healthSseBroadcaster.service';
import { PlatformHealthReadService } from '../services/platformHealthRead.service';

interface MessageEvent {
  data: string;
  type?: string;
  id?: string;
  retry?: number;
}

@ApiTags('Platform Health')
@ApiBearerAuth()
@Controller('platform/health')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard, PlatformAdminGuard)
@RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
export class PlatformHealthController {
  constructor(
    private readonly read: PlatformHealthReadService,
    private readonly sse: HealthSseBroadcasterService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Current health snapshot + recent transitions (24h).' })
  @ApiOkResponse({ type: PlatformHealthSnapshotDTO })
  snapshot(): Promise<PlatformHealthSnapshotDTO> {
    return this.read.snapshot();
  }

  @Sse('events')
  @ApiOperation({ summary: 'SSE stream of health transitions.' })
  events(): Observable<MessageEvent> {
    return this.sse.subject$.pipe(map((t) => ({ type: 'transition', data: JSON.stringify(t) })));
  }
}
