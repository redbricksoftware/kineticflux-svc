import { Controller, Get, Sse, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { map, Observable } from 'rxjs';
import { PlatformHealthSnapshotDTO } from '@kineticflux/shared-dto/platform/platformHealth.dto';
import { PermissionENUM } from '@kineticflux/shared-dto/enums/index';
import { AccessTokenGuard } from '../../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../../auth/guards/permissionsREST.guard.js';
import { PlatformAdminGuard } from '../../guards/platformAdmin.guard.js';
import { RequirePermissions } from '../../../auth/decorators/permissions.decorator.js';
import { HealthSseBroadcasterService } from '../services/healthSseBroadcaster.service.js';
import { PlatformHealthReadService } from '../services/platformHealthRead.service.js';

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
