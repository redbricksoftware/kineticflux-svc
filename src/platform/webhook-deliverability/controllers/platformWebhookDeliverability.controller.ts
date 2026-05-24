import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { WebhookDeliverabilitySnapshotDTO } from '@kineticflux/shared-dto/dist/health/webhookDeliverability.dto';
import { PermissionENUM } from '@kineticflux/shared-dto/dist/shared/enums';
import { AccessTokenGuard } from '../../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../../auth/guards/permissionsREST.guard';
import { PlatformAdminGuard } from '../../guards/platformAdmin.guard';
import { RequirePermissions } from '../../../auth/decorators/permissions.decorator';
import { WebhookDeliverabilitySnapshotService } from '../services/webhookDeliverabilitySnapshot.service';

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
