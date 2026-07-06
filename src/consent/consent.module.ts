import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConsentAcknowledgement, ConsentNotice, RoleMembership } from '@kineticflux/shared-dto';
import { AuthModule } from '../auth/auth.module.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { ConsentController } from './controllers/consent.controller.js';
import { ConsentNoticeAdminController } from './controllers/consentNoticeAdmin.controller.js';
import { ConsentGuard } from './guards/consent.guard.js';
import { ConsentEvaluationService } from './services/consentEvaluation.service.js';
import { ConsentNoticeService } from './services/consentNotice.service.js';

const FEATURE_ENTITIES = [ConsentNotice, ConsentAcknowledgement, RoleMembership];

@Module({
  imports: [TypeOrmModule.forFeature(FEATURE_ENTITIES), TypeOrmModule.forFeature(FEATURE_ENTITIES, 'read'), AuthModule],
  controllers: [ConsentNoticeAdminController, ConsentController],
  providers: [
    ConsentNoticeService,
    ConsentEvaluationService,
    KFEventEmitterV2,
    // GLOBAL guard: runs on every request, mirroring PermissionsRESTGuard's
    // APP_GUARD registration. Near-zero cost when clear — no-ops on
    // unauthenticated/non-org/@Public/@SkipConsent requests and short-circuits
    // on ConsentEvaluationService's cached empty-notice list otherwise.
    { provide: APP_GUARD, useClass: ConsentGuard },
  ],
  exports: [ConsentNoticeService, ConsentEvaluationService],
})
export class ConsentModule {}
