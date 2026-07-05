import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConsentAcknowledgement, ConsentNotice, RoleMembership } from '@kineticflux/shared-dto';
import { AuthModule } from '../auth/auth.module.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { ConsentNoticeService } from './services/consentNotice.service.js';

const FEATURE_ENTITIES = [ConsentNotice, ConsentAcknowledgement, RoleMembership];

@Module({
  imports: [TypeOrmModule.forFeature(FEATURE_ENTITIES), TypeOrmModule.forFeature(FEATURE_ENTITIES, 'read'), AuthModule],
  controllers: [],
  providers: [ConsentNoticeService, KFEventEmitterV2],
  exports: [ConsentNoticeService],
})
export class ConsentModule {}
