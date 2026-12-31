import { Module } from '@nestjs/common';
import { ALL_MANIFESTS } from '@kineticflux/runner/manifests';
import { augmentAllManifestsWithErrorPort } from '@kineticflux/shared-dto/engine-helpers';
import { LOAD_OPTIONS_BY_COMPONENT_ID } from '@kineticflux/runner/load-options';
import { AuthModule } from '../auth/auth.module.js';
import { ConnectorsModule } from '../connectors/connectors.module.js';
import { ConnectorInstanceInternalService } from '../connectors/internal/connectorInstanceInternal.service.js';
import { ComponentController } from './controllers/component.controller.js';
import { ComponentCatalogueController } from './controllers/componentCatalogue.controller.js';
import { ComponentService } from './services/component.service.js';
import { LoadOptionsService } from './services/loadOptions.service.js';
import { COMPONENT_MANIFESTS_TOKEN, COMPONENT_CLASS_REGISTRY_TOKEN } from './component.constants.js';

export { COMPONENT_MANIFESTS_TOKEN, COMPONENT_CLASS_REGISTRY_TOKEN } from './component.constants.js';

// Error-port augmentation happens HERE — the one spot that feeds the served
// catalog (web canvas), FlowGraphValidator, Assist, and component-drift — so
// every ACTION manifest carries the same `__error__` output the executor
// injects at run time (spec 2026-05-24). Without this the error channel was
// authoring-dead: no red handle rendered and validateEdges 422'd any error
// edge as UNKNOWN_OUTPUT_HANDLE (wiring audit 2026-07-16, W1).
const ManifestsProvider = {
  provide: COMPONENT_MANIFESTS_TOKEN,
  useValue: augmentAllManifestsWithErrorPort(ALL_MANIFESTS),
};

// Serves LoadOptionsService's `klass.loadOptions(...)` dispatch from runner's
// driver-free `/load-options` map instead of from the component classes. The
// classes would have cost 2287 ms / 389 MB at boot — every LLM SDK plus mssql,
// mysql2, exceljs and quickjs — to reach three model pickers whose bodies are
// curated arrays (F4). Runner keys the map by componentId and pins it against
// the served manifests, so coverage cannot silently drift.
const ClassRegistryProvider = {
  provide: COMPONENT_CLASS_REGISTRY_TOKEN,
  useFactory: () => new Map([...LOAD_OPTIONS_BY_COMPONENT_ID].map(([componentId, loadOptions]) => [componentId, { loadOptions }])),
};

const LoadOptionsServiceProvider = {
  provide: LoadOptionsService,
  useFactory: (manifests: ReadonlyArray<{ componentId: string }>, classRegistry: Map<string, unknown>, connectorInstanceInternalService: ConnectorInstanceInternalService) =>
    new LoadOptionsService({
      // Keyed by componentId (e.g. `core.loop`) — the controller route param is a
      // componentId, and the class registry is also componentId-keyed. Keying by
      // `m.name` (e.g. `loop`) silently never resolved, so loadOptions always 404'd.
      manifestsById: new Map(manifests.map((m) => [m.componentId, m as never])),
      componentClassRegistry: classRegistry as never,
      connectorInstanceInternalService,
    }),
  inject: [COMPONENT_MANIFESTS_TOKEN, COMPONENT_CLASS_REGISTRY_TOKEN, ConnectorInstanceInternalService],
};

@Module({
  imports: [AuthModule, ConnectorsModule],
  controllers: [ComponentController, ComponentCatalogueController],
  providers: [ComponentService, ManifestsProvider, ClassRegistryProvider, LoadOptionsServiceProvider],
  exports: [ComponentService, LoadOptionsService, ManifestsProvider, ClassRegistryProvider],
})
export class ComponentsModule {}
