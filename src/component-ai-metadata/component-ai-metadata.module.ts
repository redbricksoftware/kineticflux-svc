import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from '../auth/auth.module.js';
import { ComponentsModule } from '../components/components.module.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { ComponentAIMetadata } from './entities/component-ai-metadata.entity.js';
import { ComponentAIMetadataController } from './controllers/component-ai-metadata.controller.js';
import { ComponentAIMetadataService } from './services/component-ai-metadata.service.js';

@Module({
  imports: [
    AuthModule,
    ComponentsModule, // provides COMPONENT_MANIFESTS_TOKEN
    TypeOrmModule.forFeature([ComponentAIMetadata]),
    TypeOrmModule.forFeature([ComponentAIMetadata], 'read'),
  ],
  controllers: [ComponentAIMetadataController],
  providers: [ComponentAIMetadataService, KFEventEmitterV2],
  exports: [ComponentAIMetadataService],
})
export class ComponentAIMetadataModule {}
