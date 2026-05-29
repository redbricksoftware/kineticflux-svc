import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Alert } from '@kineticflux/shared-dto';
import { AuthModule } from '../auth/auth.module.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { RunStatusAlertConsumer } from './eventControllers/runStatus.consumer.js';
import { AlertService } from './services/alerts.service.js';
import { AlertsQueryService } from './services/alertsQuery.service.js';
import { AlertsRetentionService } from './services/alertsRetention.service.js';
import { RateLimitAlertSubscriberService } from './services/rateLimitAlert.subscriber.service.js';

const ENTITIES = [Alert];

@Module({
  imports: [AuthModule, ScheduleModule.forRoot(), TypeOrmModule.forFeature(ENTITIES), TypeOrmModule.forFeature(ENTITIES, 'read')],
  providers: [KFEventEmitterV2, AlertService, AlertsQueryService, AlertsRetentionService, RunStatusAlertConsumer, RateLimitAlertSubscriberService],
  // Exported so future producers (connectors, rate-limit, ops) can inject AlertService;
  // AlertsQueryService is exported for read-side reuse (e.g. dashboard "Recent alerts").
  exports: [AlertService, AlertsQueryService],
})
export class AlertsModule {}
