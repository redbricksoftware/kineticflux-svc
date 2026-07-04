import type { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from './context.js';
import { ALL_MATERIALISER_ENTRIES } from './vendors/index.js';

export function registryKey(authType: ConnectorAuthTypeENUM | string, vendor: string | undefined): string {
  return vendor ? `${authType}:${vendor}` : `${authType}`;
}

export function buildRegistry(entries: readonly MaterialiserEntry[]): ReadonlyMap<string, MaterialiserEntry> {
  const map = new Map<string, MaterialiserEntry>();
  for (const entry of entries) {
    const key = registryKey(entry.authType, entry.vendor);
    if (map.has(key)) {
      throw new Error(`Credential materialiser registry: duplicate registration for '${key}'`);
    }
    map.set(key, entry);
  }
  return map;
}

export function resolveMaterialiserFrom(registry: ReadonlyMap<string, MaterialiserEntry>, authType: ConnectorAuthTypeENUM | string, vendor: string | undefined): MaterialiserEntry | undefined {
  return registry.get(registryKey(authType, vendor)) ?? registry.get(registryKey(authType, undefined));
}

const REGISTRY = buildRegistry(ALL_MATERIALISER_ENTRIES);

export function resolveMaterialiser(authType: ConnectorAuthTypeENUM | string, vendor: string | undefined): MaterialiserEntry | undefined {
  return resolveMaterialiserFrom(REGISTRY, authType, vendor);
}
