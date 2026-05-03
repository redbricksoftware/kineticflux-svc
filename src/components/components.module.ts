import { Module } from '@nestjs/common';
import { ALL_MANIFESTS } from '@integrationbuilder/runner';
import { AuthModule } from '../auth/auth.module';
import { ComponentController } from './controllers/component.controller';
import { ComponentService } from './services/component.service';
import { COMPONENT_MANIFESTS_TOKEN } from './component.constants';

export { COMPONENT_MANIFESTS_TOKEN } from './component.constants';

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
