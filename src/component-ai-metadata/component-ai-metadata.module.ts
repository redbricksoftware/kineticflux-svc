import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from '../auth/auth.module';
import { ComponentsModule } from '../components/components.module';
import { IBEventEmitterV2 } from '../shared/events/ibEventEmitterV2.service';
import { ComponentAIMetadata } from './entities/component-ai-metadata.entity';
import { ComponentAIMetadataController } from './controllers/component-ai-metadata.controller';
import { ComponentAIMetadataService } from './services/component-ai-metadata.service';

@Module({
  imports: [
    AuthModule,
    ComponentsModule, // provides COMPONENT_MANIFESTS_TOKEN
    TypeOrmModule.forFeature([ComponentAIMetadata]),
    TypeOrmModule.forFeature([ComponentAIMetadata], 'read'),
  ],
  controllers: [ComponentAIMetadataController],
  providers: [ComponentAIMetadataService, IBEventEmitterV2],
  exports: [ComponentAIMetadataService],
})
export class ComponentAIMetadataModule {}
