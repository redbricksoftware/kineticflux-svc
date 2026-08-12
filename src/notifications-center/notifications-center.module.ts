import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Notification } from '@kineticflux/shared-dto/notification/notification.entity';
import { RoleMembership, User } from '@kineticflux/shared-dto';
import { AuthModule } from '../auth/auth.module.js';
import { MailModule } from '../mail/mail.module.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { NotificationController } from './controllers/notification.controller.js';
import { InternalBillingEventController } from './controllers/internal-billing-event.controller.js';
import { BillingEventDelivery } from './entities/billingEventDelivery.entity.js';
import { BillingEventDeliveriesPruneScheduler } from './schedulers/billing-event-deliveries-prune.scheduler.js';
import { NotificationService } from './services/notification.service.js';
import { NotificationSseService } from './services/notificationSse.service.js';

// BillingEventDelivery is the SVC-BUG-111 idempotency claim table. Registered
// here AND in ENTITIES (src/entities.ts) — missing either causes a runtime
// injection/metadata failure.
const FEATURE_ENTITIES = [Notification, BillingEventDelivery];
// RoleMembership/User are read-only here: emitBillingEvent's default-recipient
// resolution (ORG_BUDGET_MANAGE holders) and prefs/email lookup never write to
// either. Each consuming module registers these itself (TypeOrmModule.forFeature
// isn't re-exported by AuthModule) — mirrors FlowsModule/BudgetModule.
const READ_ONLY_ENTITIES = [RoleMembership, User];

// ScheduleModule powers BillingEventDeliveriesPruneScheduler's hourly @Cron
// retention sweep (leader-locked, one replica per tick).
@Module({
  imports: [TypeOrmModule.forFeature(FEATURE_ENTITIES), TypeOrmModule.forFeature([...FEATURE_ENTITIES, ...READ_ONLY_ENTITIES], 'read'), ScheduleModule.forRoot(), AuthModule, MailModule],
  controllers: [NotificationController, InternalBillingEventController],
  providers: [NotificationService, NotificationSseService, KFEventEmitterV2, BillingEventDeliveriesPruneScheduler],
  exports: [NotificationService, NotificationSseService],
})
export class NotificationsCenterModule {}
