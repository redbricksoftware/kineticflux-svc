import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Flow, Organization, RoleMembership, WebhookDelivery } from '@kineticflux/shared-dto';
import { AuthModule } from '../../auth/auth.module.js';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard.js';
import { PlatformWebhookDeliverabilityController } from './controllers/platformWebhookDeliverability.controller.js';
import { WebhookDeliverabilitySnapshotService } from './services/webhookDeliverabilitySnapshot.service.js';
import { InboundRollupProbe } from './probes/inboundRollup.probe.js';
import { VendorBreakdownProbe } from './probes/vendorBreakdown.probe.js';
import { OutboundDlqProbe } from './probes/outboundDlq.probe.js';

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
