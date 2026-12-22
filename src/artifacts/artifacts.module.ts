import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConnectorInstance, FlowRun, SecretRef } from '@kineticflux/shared-dto';
import { RunArtifact } from '@kineticflux/shared-dto/run-artifact/run-artifact.entity';
import { Runner } from '@kineticflux/shared-dto/runners/runner.entity';
import { SecretRefsModule } from '../secretRefs/secretRefs.module.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { RunArtifactsController } from './controllers/run-artifacts.controller.js';
import { RunArtifactsInternalController } from './controllers/run-artifacts-internal.controller.js';
import { RunArtifactsReconcileInternalController } from './controllers/run-artifacts-reconcile-internal.controller.js';
import { ArtifactRetentionScheduler } from './eventControllers/artifact-retention.scheduler.js';
import { ArtifactAuditEventController } from './eventControllers/artifact-audit.event-controller.js';
import { RunArtifactService } from './services/run-artifact.service.js';
import { S3ArtifactStore } from './services/s3-artifact-store.service.js';
import { SignedUrlService } from './services/signed-url.service.js';
import { ArtifactValidationService } from './services/artifact-validation.service.js';
import { CredentialSsrfGuardService } from '../connectors/services/credentialSsrfGuard.service.js';
import { AuthModule } from '../auth/auth.module.js';

const ENTITIES = [RunArtifact, Runner, ConnectorInstance, SecretRef, FlowRun];

/**
 * Artifacts module — RunArtifact CRUD, signed-URL minting, retention sweep,
 * and artifact destination validation.
 *
 * Registers RunArtifact and Runner entities in both default and read repos.
 * Imports SecretRefsModule for VaultClient access (S3 creds resolution).
 * Imports ScheduleModule for the daily retention cron.
 *
 * See: meta/docs/superpowers/specs/2026-05-08-artifact-storage-design.md §13
 */
@Module({
  imports: [AuthModule, SecretRefsModule, ScheduleModule.forRoot(), TypeOrmModule.forFeature(ENTITIES), TypeOrmModule.forFeature(ENTITIES, 'read')],
  controllers: [RunArtifactsController, RunArtifactsInternalController, RunArtifactsReconcileInternalController],
  providers: [KFEventEmitterV2, RunArtifactService, S3ArtifactStore, SignedUrlService, CredentialSsrfGuardService, ArtifactValidationService, ArtifactRetentionScheduler, ArtifactAuditEventController],
  exports: [RunArtifactService, S3ArtifactStore, ArtifactValidationService],
})
export class ArtifactsModule {}
