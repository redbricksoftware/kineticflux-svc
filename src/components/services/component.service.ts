import { Inject, Injectable } from '@nestjs/common';
import type { ComponentManifestDTO } from '@kineticflux/shared-dto';
import { COMPONENT_MANIFESTS_TOKEN } from '../component.constants.js';

@Injectable()
export class ComponentService {
  constructor(
    @Inject(COMPONENT_MANIFESTS_TOKEN)
    private readonly manifests: ReadonlyArray<ComponentManifestDTO>,
  ) {}

  list(_organizationId: string): ReadonlyArray<ComponentManifestDTO> {
    // organizationId reserved for future per-tenant filtering (plan tiers, feature flags).
    return this.manifests;
  }

  /**
   * Org-agnostic manifest catalog used by AssistService through string-token DI.
   * Returns the same data as `list()` but with a name aligned to the contract
   * AssistService expects (`listManifests`).
   */
  listManifests(): ReadonlyArray<ComponentManifestDTO> {
    return this.manifests;
  }
}
