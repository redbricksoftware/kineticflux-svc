import { Module } from '@nestjs/common';
import { ALL_MANIFESTS, CORE_COMPONENTS } from '@kineticflux/runner';
import { AuthModule } from '../auth/auth.module';
import { ConnectorsModule } from '../connectors/connectors.module';
import { ConnectorInstanceInternalService } from '../connectors/internal/connectorInstanceInternal.service';
import { ComponentController } from './controllers/component.controller';
import { ComponentService } from './services/component.service';
import { LoadOptionsService } from './services/loadOptions.service';
import { COMPONENT_MANIFESTS_TOKEN, COMPONENT_CLASS_REGISTRY_TOKEN } from './component.constants';

export { COMPONENT_MANIFESTS_TOKEN, COMPONENT_CLASS_REGISTRY_TOKEN } from './component.constants';

const ManifestsProvider = {
  provide: COMPONENT_MANIFESTS_TOKEN,
  useValue: ALL_MANIFESTS,
};

const ClassRegistryProvider = {
  provide: COMPONENT_CLASS_REGISTRY_TOKEN,
  useFactory: () => {
    const map = new Map();
    for (const klass of CORE_COMPONENTS) {
      // componentId = vendor + '.' + componentName (matches manifestOf())
      const id = klass.vendor && klass.componentName ? `${klass.vendor}.${klass.componentName}` : null;
      if (id) map.set(id, klass);
    }
    return map;
  },
};

const LoadOptionsServiceProvider = {
  provide: LoadOptionsService,
  useFactory: (
    manifests: ReadonlyArray<{ name: string }>,
    classRegistry: Map<string, unknown>,
    connectorInstanceInternalService: ConnectorInstanceInternalService,
  ) =>
    new LoadOptionsService({
      manifestsByName: new Map(manifests.map((m) => [m.name, m as never])),
      componentClassRegistry: classRegistry as never,
      connectorInstanceInternalService,
    }),
  inject: [COMPONENT_MANIFESTS_TOKEN, COMPONENT_CLASS_REGISTRY_TOKEN, ConnectorInstanceInternalService],
};

@Module({
  imports: [AuthModule, ConnectorsModule],
  controllers: [ComponentController],
  providers: [ComponentService, ManifestsProvider, ClassRegistryProvider, LoadOptionsServiceProvider],
  exports: [ComponentService, LoadOptionsService, ManifestsProvider, ClassRegistryProvider],
})
export class ComponentsModule {}
