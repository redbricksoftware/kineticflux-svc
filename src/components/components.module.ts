import { Module } from '@nestjs/common';
import { ALL_MANIFESTS } from '@integrationbuilder/runner';
import { AuthModule } from '../auth/auth.module';
import { ComponentController } from './controllers/component.controller';
import { ComponentService } from './services/component.service';

export const COMPONENT_MANIFESTS_TOKEN = 'COMPONENT_MANIFESTS';

const ManifestsProvider = {
  provide: COMPONENT_MANIFESTS_TOKEN,
  useValue: ALL_MANIFESTS,
};

@Module({
  imports: [AuthModule],
  controllers: [ComponentController],
  providers: [ComponentService, ManifestsProvider],
  exports: [ComponentService, ManifestsProvider],
})
export class ComponentsModule {}
