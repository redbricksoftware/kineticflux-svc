import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Notification } from '@kineticflux/shared-dto/notification/notification.entity';
import { AuthModule } from '../auth/auth.module.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { NotificationController } from './controllers/notification.controller.js';
import { NotificationService } from './services/notification.service.js';
import { NotificationSseService } from './services/notificationSse.service.js';

const FEATURE_ENTITIES = [Notification];

@Module({
  imports: [TypeOrmModule.forFeature(FEATURE_ENTITIES), TypeOrmModule.forFeature(FEATURE_ENTITIES, 'read'), AuthModule],
  controllers: [NotificationController],
  providers: [NotificationService, NotificationSseService, KFEventEmitterV2],
  exports: [NotificationService, NotificationSseService],
})
export class NotificationsCenterModule {}
