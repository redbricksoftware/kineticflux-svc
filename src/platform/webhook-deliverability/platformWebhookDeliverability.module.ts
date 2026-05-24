import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Flow, Organization, RoleMembership, WebhookDelivery } from '@kineticflux/shared-dto';
import { AuthModule } from '../../auth/auth.module';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard';
import { PlatformWebhookDeliverabilityController } from './controllers/platformWebhookDeliverability.controller';
import { WebhookDeliverabilitySnapshotService } from './services/webhookDeliverabilitySnapshot.service';
import { InboundRollupProbe } from './probes/inboundRollup.probe';
import { VendorBreakdownProbe } from './probes/vendorBreakdown.probe';
import { OutboundDlqProbe } from './probes/outboundDlq.probe';

const ENTITIES = [WebhookDelivery, Flow, Organization, RoleMembership];

@Module({
  imports: [
    AuthModule,
    TypeOrmModule.forFeature(ENTITIES),
    TypeOrmModule.forFeature(ENTITIES, 'read'),
  ],
  controllers: [PlatformWebhookDeliverabilityController],
  providers: [
    PlatformAdminGuard,
    InboundRollupProbe,
    VendorBreakdownProbe,
    OutboundDlqProbe,
    WebhookDeliverabilitySnapshotService,
  ],
})
export class PlatformWebhookDeliverabilityModule {}
