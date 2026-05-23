import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Alert } from '@kineticflux/shared-dto';
import { AuthModule } from '../auth/auth.module';
import { KFEventEmitterV2 } from '../shared/events/ibEventEmitterV2.service';
import { RunStatusAlertConsumer } from './eventControllers/runStatus.consumer';
import { AlertService } from './services/alerts.service';
import { AlertsQueryService } from './services/alertsQuery.service';
import { AlertsRetentionService } from './services/alertsRetention.service';
import { RateLimitAlertSubscriberService } from './services/rateLimitAlert.subscriber.service';

const ENTITIES = [Alert];

@Module({
  imports: [AuthModule, ScheduleModule.forRoot(), TypeOrmModule.forFeature(ENTITIES), TypeOrmModule.forFeature(ENTITIES, 'read')],
  providers: [KFEventEmitterV2, AlertService, AlertsQueryService, AlertsRetentionService, RunStatusAlertConsumer, RateLimitAlertSubscriberService],
  // Exported so future producers (connectors, rate-limit, ops) can inject AlertService;
  // AlertsQueryService is exported for read-side reuse (e.g. dashboard "Recent alerts").
  exports: [AlertService, AlertsQueryService],
})
export class AlertsModule {}
