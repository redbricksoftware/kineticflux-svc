import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { ComponentManifestDTO } from '@kineticflux/shared-dto';
import { ConnectorAuthTypeENUM, InputTypeENUM } from '@kineticflux/shared-dto';
import type { CatalogLoadOptionsFn, CatalogOption } from '../../catalog/catalog.js';
import type { ConnectorInstanceInternalService } from '../../connectors/internal/connectorInstanceInternal.service.js';
import type { ProbeClientService } from '../../connectors/services/probeClient.service.js';

export interface LoadOptionsServiceOptions {
  /** Both keyed by `componentId` (e.g. `core.loop`), which is what the route has. */
  manifestsById: ReadonlyMap<string, ComponentManifestDTO>;
  loadersById: ReadonlyMap<string, CatalogLoadOptionsFn>;
  connections: Pick<ConnectorInstanceInternalService, 'resolveCredentialsEnvelope'>;
  probeClient: Pick<ProbeClientService, 'ollamaModels'>;
}

@Injectable()
export class LoadOptionsService {
  private readonly logger = new Logger(LoadOptionsService.name);

  constructor(private readonly opts: LoadOptionsServiceOptions) {}

  async invoke(organizationId: string, componentId: string, inputName: string, inputs: Record<string, unknown>): Promise<{ options: CatalogOption[] }> {
    const manifest = this.opts.manifestsById.get(componentId);
    if (!manifest) throw new NotFoundException(`Unknown component: ${componentId}`);

    const inputDef = manifest.inputs.find((i) => i.name === inputName);
    if (!inputDef) throw new NotFoundException(`Unknown input: ${componentId}.${inputName}`);
    if (inputDef.type !== InputTypeENUM.DROPDOWN) {
      throw new BadRequestException(`Input ${componentId}.${inputName} is not a dropdown`);
    }
    if (!inputDef.loadOptions) throw new BadRequestException(`Input ${componentId}.${inputName} is not loadable (no loadOptions declared)`);

    for (const [k, v] of Object.entries(inputDef.loadOptions.activeWhen ?? {})) {
      if (inputs[k] !== v) {
        throw new BadRequestException(`activeWhen mismatch for ${inputName}: expected ${k}=${v}, got ${k}=${String(inputs[k])}`);
      }
    }

    const loader = this.opts.loadersById.get(componentId);
    if (!loader) throw new Error(`No loadOptions in the catalog for ${componentId}`);
    return { options: await loader(inputName, inputs, { ollamaModels: (connectionId) => this.ollamaModels(organizationId, connectionId) }) };
  }

  /** Of the server of a customer, whom the runner asks. None when that doesn't work: the list of the catalog is shown then. */
  private async ollamaModels(organizationId: string, connectorInstanceId: string): Promise<string[]> {
    try {
      // The id comes from the caller: only a connection of this organization, and only an Ollama one, whose address is no secret.
      const { creds } = await this.opts.connections.resolveCredentialsEnvelope(connectorInstanceId, organizationId, ConnectorAuthTypeENUM.OLLAMA_CONNECTION);
      return await this.opts.probeClient.ollamaModels((creds as { baseUrl: string }).baseUrl, organizationId);
    } catch (err) {
      this.logger.warn(`The models of Ollama connection ${connectorInstanceId} could not be listed: ${(err as Error).message}`);
      return [];
    }
  }
}
