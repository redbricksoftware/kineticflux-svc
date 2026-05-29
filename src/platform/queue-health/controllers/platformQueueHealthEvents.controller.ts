import { Controller, Sse, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { map, Observable } from 'rxjs';
import { PermissionENUM } from '@kineticflux/shared-dto/enums/index';
import { AccessTokenGuard } from '../../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../../auth/guards/permissionsREST.guard.js';
import { PlatformAdminGuard } from '../../guards/platformAdmin.guard.js';
import { RequirePermissions } from '../../../auth/decorators/permissions.decorator.js';
import { QueueHealthSseBroadcasterService } from '../services/queueHealthSseBroadcaster.service.js';

interface MessageEvent {
  data: string;
  type?: string;
  id?: string;
  retry?: number;
}

@ApiTags('Platform Queue Health')
@ApiBearerAuth()
@Controller('platform/queue-health')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard, PlatformAdminGuard)
@RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
export class PlatformQueueHealthEventsController {
  constructor(private readonly sse: QueueHealthSseBroadcasterService) {}

  @Sse('events')
  @ApiOperation({ summary: 'SSE stream of queue-health snapshots + worker transitions.' })
  events(): Observable<MessageEvent> {
    // Per `feedback_sse-wire-format-type-in-data`: the discriminator `type`
    // lives INSIDE the serialized data, not just on the SSE `event:` line.
    // We also set `type` on the SSE envelope for browsers/proxies that
    // honor event-typed listeners.
    return this.sse.subject$.pipe(map((e) => ({ type: e.type, data: JSON.stringify(e) })));
  }
}
