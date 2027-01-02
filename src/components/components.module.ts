import { Module } from '@nestjs/common';
import { CATALOG_LOAD_OPTIONS_BY_COMPONENT_ID, CATALOG_MANIFESTS } from '../catalog/catalog.js';
import { AuthModule } from '../auth/auth.module.js';
import { ConnectorsModule } from '../connectors/connectors.module.js';
import { ConnectorInstanceInternalService } from '../connectors/internal/connectorInstanceInternal.service.js';
import { ProbeClientService } from '../connectors/services/probeClient.service.js';
import { ComponentController } from './controllers/component.controller.js';
import { ComponentCatalogueController } from './controllers/componentCatalogue.controller.js';
import { ComponentService } from './services/component.service.js';
import { LoadOptionsService } from './services/loadOptions.service.js';
import { COMPONENT_MANIFESTS_TOKEN } from './component.constants.js';

export { COMPONENT_MANIFESTS_TOKEN } from './component.constants.js';

// The runner's build puts the error port into catalog.v1.json — the one source that
// feeds the served catalog (web canvas), FlowGraphValidator, Assist, and
// component-drift — so every ACTION manifest carries the same `__error__` output the
// executor injects at run time (spec 2026-05-24). Without this the error channel was
// authoring-dead: no red handle rendered and validateEdges 422'd any error
// edge as UNKNOWN_OUTPUT_HANDLE (wiring audit 2026-07-16, W1).
const ManifestsProvider = {
  provide: COMPONENT_MANIFESTS_TOKEN,
  useValue: CATALOG_MANIFESTS,
};

// The model pickers of the catalog. Only Ollama's asks somebody: the runner, which asks the customer's server.
const LoadOptionsServiceProvider = {
  provide: LoadOptionsService,
  useFactory: (connections: ConnectorInstanceInternalService, probeClient: ProbeClientService) =>
    new LoadOptionsService({ manifestsById: new Map(CATALOG_MANIFESTS.map((m) => [m.componentId, m])), loadersById: CATALOG_LOAD_OPTIONS_BY_COMPONENT_ID, connections, probeClient }),
  inject: [ConnectorInstanceInternalService, ProbeClientService],
};

@Module({
  imports: [AuthModule, ConnectorsModule],
  controllers: [ComponentController, ComponentCatalogueController],
  providers: [ComponentService, ManifestsProvider, LoadOptionsServiceProvider],
  exports: [ComponentService, LoadOptionsService, ManifestsProvider],
})
export class ComponentsModule {}
