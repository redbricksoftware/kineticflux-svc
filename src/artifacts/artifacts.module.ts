import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConnectorInstance, FlowRun, SecretRef } from '@kineticflux/shared-dto';
import { RunArtifact } from '@kineticflux/shared-dto/dist/run-artifact/run-artifact.entity';
import { Runner } from '@kineticflux/shared-dto/dist/runners/runner.entity';
import { SecretRefsModule } from '../secretRefs/secretRefs.module';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service';
import { RunArtifactsController } from './controllers/run-artifacts.controller';
import { RunArtifactsInternalController } from './controllers/run-artifacts-internal.controller';
import { ArtifactRetentionScheduler } from './eventControllers/artifact-retention.scheduler';
import { ArtifactAuditEventController } from './eventControllers/artifact-audit.event-controller';
import { RunArtifactService } from './services/run-artifact.service';
import { S3ArtifactStore } from './services/s3-artifact-store.service';
import { SignedUrlService } from './services/signed-url.service';
import { ArtifactValidationService } from './services/artifact-validation.service';
import { AuthModule } from '../auth/auth.module';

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
  controllers: [RunArtifactsController, RunArtifactsInternalController],
  providers: [KFEventEmitterV2, RunArtifactService, S3ArtifactStore, SignedUrlService, ArtifactValidationService, ArtifactRetentionScheduler, ArtifactAuditEventController],
  exports: [RunArtifactService, S3ArtifactStore, ArtifactValidationService],
})
export class ArtifactsModule {}
