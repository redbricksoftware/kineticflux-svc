import { readFileSync } from 'node:fs';
import type { ComponentManifestDTO, CredentialSchemaDTO } from '@kineticflux/shared-dto';

export interface CatalogOption {
  value: string;
  label: string;
}

export interface CatalogLoadOptionsContext {
  fetchFromConnectorInstance?: (connectorInstanceId: string, path: string) => Promise<{ ok: boolean; json(): Promise<unknown> } | null>;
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

/**
 * Shared Ollama model-discovery arm for catalog-backed loadOptions.
 *
 * The outbound call goes through `ctx.fetchFromConnectorInstance`, which svc
 * injects — it resolves the connector instance's `baseUrl` behind
 * `assertAssistBaseUrlAllowed` and the SSRF guard. That injection is a security
 * control: never replace it with a bare `fetch` here (F4 Task 3b).
 */
async function discoverOllamaModels(ollamaConnection: unknown, ctx: CatalogLoadOptionsContext, fallback: readonly string[]): Promise<CatalogOption[]> {
  if (typeof ollamaConnection === 'string' && ollamaConnection && ctx.fetchFromConnectorInstance) {
    try {
      const res = await ctx.fetchFromConnectorInstance(ollamaConnection, '/api/tags');
      if (res && res.ok) {
        const data = (await res.json()) as { models?: Array<{ name: string }> };
        const discovered = (data.models ?? []).map((m) => m.name).filter(Boolean);
        if (discovered.length > 0) {
          return discovered.map((name) => ({ value: name, label: name }));
        }
      }
    } catch {
      // fall through to curated list
    }
  }
  return fallback.map((m) => ({ value: m, label: m }));
}

function buildLoadOptionsFn(entry: CatalogLoadOptionsEntry): CatalogLoadOptionsFn {
  return async (inputName: string, inputs: Record<string, unknown>, ctx: CatalogLoadOptionsContext): Promise<CatalogOption[]> => {
    if (inputName !== entry.inputName) return [];
    const provider = inputs[entry.providerInputName];
    if (typeof provider !== 'string') return [];
    if (provider === 'ollama') {
      return discoverOllamaModels(inputs[entry.ollamaConnectionInputName], ctx, entry.ollamaFallback);
    }
    const models = entry.staticModelsByProvider[provider];
    return models ? models.map((m) => ({ value: m, label: m })) : [];
  };
}

/** Curated model-picker loadOptions functions built solely from `catalog.v1.json`. */
export const CATALOG_LOAD_OPTIONS_BY_COMPONENT_ID: ReadonlyMap<string, CatalogLoadOptionsFn> = new Map(CATALOG.loadOptions.map((entry) => [entry.componentId, buildLoadOptionsFn(entry)]));
