import { readFileSync } from 'node:fs';
import type { ComponentManifestDTO, CredentialSchemaDTO } from '@kineticflux/shared-dto';

export interface CatalogOption {
  value: string;
  label: string;
}

export interface CatalogLoadOptionsContext {
  /** The models that the server of this Ollama connection has; none when it cannot be asked. */
  ollamaModels: (connectorInstanceId: string) => Promise<readonly string[]>;
}

export type CatalogLoadOptionsFn = (inputName: string, inputs: Record<string, unknown>, ctx: CatalogLoadOptionsContext) => Promise<CatalogOption[]>;

export interface CatalogLoadOptionsEntry {
  componentId: string;
  inputName: string;
  providerInputName: string;
  ollamaConnectionInputName: string;
  ollamaFallback: readonly string[];
  staticModelsByProvider: Readonly<Record<string, readonly string[]>>;
}

export interface CatalogV1 {
  schemaVersion: 1;
  manifests: readonly ComponentManifestDTO[];
  loadOptions: readonly CatalogLoadOptionsEntry[];
  credentialSchemas: readonly CredentialSchemaDTO[];
}

const CATALOG_RAW = readFileSync(new URL('./catalog.v1.json', import.meta.url), 'utf8');

/** Committed copy of the runner build's `dist/catalog.v1.json` (verified by `npm run check:catalog`). */
export const CATALOG: CatalogV1 = JSON.parse(CATALOG_RAW) as CatalogV1;

if (CATALOG.schemaVersion !== 1) {
  throw new Error(`Unsupported catalog schemaVersion: ${String((CATALOG as { schemaVersion?: unknown }).schemaVersion)}`);
}

/**
 * All component manifests with the synthetic `__error__` port already baked in.
 * Sorted deterministically by `componentId`.
 */
export const CATALOG_MANIFESTS: readonly ComponentManifestDTO[] = CATALOG.manifests;

/** Alias matching legacy `ALL_MANIFESTS` imports. */
export const ALL_MANIFESTS: readonly ComponentManifestDTO[] = CATALOG_MANIFESTS;

/** All vendor credential schemas keyed by `vendor`. */
export const CATALOG_CREDENTIAL_SCHEMAS: ReadonlyMap<string, CredentialSchemaDTO> = new Map(CATALOG.credentialSchemas.map((s) => [s.vendor, s]));

async function ollamaOptions(connection: unknown, ctx: CatalogLoadOptionsContext, fallback: readonly string[]): Promise<CatalogOption[]> {
  const found = typeof connection === 'string' && connection ? await ctx.ollamaModels(connection) : [];
  return (found.length > 0 ? found : fallback).map((m) => ({ value: m, label: m }));
}

function buildLoadOptionsFn(entry: CatalogLoadOptionsEntry): CatalogLoadOptionsFn {
  return async (inputName: string, inputs: Record<string, unknown>, ctx: CatalogLoadOptionsContext): Promise<CatalogOption[]> => {
    if (inputName !== entry.inputName) return [];
    const provider = inputs[entry.providerInputName];
    if (typeof provider !== 'string') return [];
    if (provider === 'ollama') {
      return ollamaOptions(inputs[entry.ollamaConnectionInputName], ctx, entry.ollamaFallback);
    }
    const models = entry.staticModelsByProvider[provider];
    return models ? models.map((m) => ({ value: m, label: m })) : [];
  };
}

/** Curated model-picker loadOptions functions built solely from `catalog.v1.json`. */
export const CATALOG_LOAD_OPTIONS_BY_COMPONENT_ID: ReadonlyMap<string, CatalogLoadOptionsFn> = new Map(CATALOG.loadOptions.map((entry) => [entry.componentId, buildLoadOptionsFn(entry)]));
