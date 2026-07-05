import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConsentAcknowledgement, ConsentNotice, RoleMembership } from '@kineticflux/shared-dto';
import { AuthModule } from '../auth/auth.module.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { ConsentEvaluationService } from './services/consentEvaluation.service.js';
import { ConsentNoticeService } from './services/consentNotice.service.js';

const FEATURE_ENTITIES = [ConsentNotice, ConsentAcknowledgement, RoleMembership];

@Module({
  imports: [TypeOrmModule.forFeature(FEATURE_ENTITIES), TypeOrmModule.forFeature(FEATURE_ENTITIES, 'read'), AuthModule],
  controllers: [],
  providers: [ConsentNoticeService, ConsentEvaluationService, KFEventEmitterV2],
  exports: [ConsentNoticeService, ConsentEvaluationService],
})
export class ConsentModule {}
