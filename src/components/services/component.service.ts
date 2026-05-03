import { Inject, Injectable } from '@nestjs/common';
import type { ComponentManifestDTO } from '@integrationbuilder/shared-dto';
import { COMPONENT_MANIFESTS_TOKEN } from '../component.constants';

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
}
