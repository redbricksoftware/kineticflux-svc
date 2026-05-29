import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { WebhookDeliverabilitySnapshotDTO } from '@kineticflux/shared-dto/health/webhookDeliverability.dto';
import { PermissionENUM } from '@kineticflux/shared-dto/enums/index';
import { AccessTokenGuard } from '../../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../../auth/guards/permissionsREST.guard.js';
import { PlatformAdminGuard } from '../../guards/platformAdmin.guard.js';
import { RequirePermissions } from '../../../auth/decorators/permissions.decorator.js';
import { WebhookDeliverabilitySnapshotService } from '../services/webhookDeliverabilitySnapshot.service.js';

@ApiTags('Platform Webhook Deliverability')
@ApiBearerAuth()
@Controller('platform/webhook-deliverability')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard, PlatformAdminGuard)
@RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
export class PlatformWebhookDeliverabilityController {
  constructor(private readonly snapshotSvc: WebhookDeliverabilitySnapshotService) {}

  @Get()
  @ApiOperation({ summary: '24h inbound rollup + vendor breakdown + 7d outbound DLQ.' })
  @ApiOkResponse({ type: WebhookDeliverabilitySnapshotDTO })
  async snapshot(): Promise<WebhookDeliverabilitySnapshotDTO> {
    return this.snapshotSvc.build();
  }
}
