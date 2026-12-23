import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { ComponentManifestDTO, LoadOptionsDeclaration } from '@kineticflux/shared-dto';
import { ConnectorAuthTypeENUM, InputTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstanceInternalService } from '../../connectors/internal/connectorInstanceInternal.service.js';
import { fetchPinned } from '../../shared/network/fetchPinned.js';
import { ssrfFetch } from './ssrfGuard.js';

export interface LoadedOption {
  value: string;
  label?: string;
}

/** The route counts as a read during impersonation (`@IsRead()`), so a resolver must not be able to write. */
interface ReadRequest {
  method?: 'GET';
  headers?: Record<string, string>;
}

export interface ComponentClassWithLoadOptions {
  loadOptions(
    inputName: string,
    inputs: Record<string, unknown>,
    ctx: {
      organizationId: string;
      fetch: (url: string, init?: ReadRequest) => Promise<Response>;
      fetchFromConnectorInstance?: (instanceId: string, path: string) => Promise<Response | null>;
    },
  ): Promise<LoadedOption[]>;
}

export interface LoadOptionsServiceOptions {
  /** Manifests keyed by `componentId` (e.g. `core.loop`) — matches the controller route param and the class registry. */
  manifestsById: Map<string, ComponentManifestDTO>;
  componentClassRegistry: Map<string, ComponentClassWithLoadOptions>;
  /** Optional: injected by svc to support connector-instance-aware loadOptions (e.g. Ollama /api/tags). */
  connectorInstanceInternalService?: ConnectorInstanceInternalService;
}

// Fallback key-regex when the manifest doesn't declare secret inputs.
// Prefer manifest-declared-secret scrubbing (see scrubInputSecrets below).
const SECRET_KEY_REGEX = /secret|key|token|password/i;

/**
 * Collects all string values that should be redacted from error output.
 *
 * Preference order (svc-10-F4):
 * 1. Values of inputs explicitly marked secret in the manifest (`inputDef.secret === true`).
 * 2. Values of inputs whose NAME matches SECRET_KEY_REGEX — same as before but
 *    now recurses into nested object/array values so a secret nested inside a
 *    config object is also caught.
 *
 * Returns an empty array when no inputs bear secret values.
 */
function collectSecretValues(inputs: Record<string, unknown>, manifestSecretInputNames: Set<string>): string[] {
  const secrets: string[] = [];

  function recurse(value: unknown, nameHint?: string): void {
    if (typeof value === 'string' && value.length > 0) {
      secrets.push(value);
    } else if (Array.isArray(value)) {
      for (const item of value) recurse(item);
    } else if (value !== null && typeof value === 'object') {
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        recurse(v, k);
      }
    }
    void nameHint; // hint used only at the top level
  }

  for (const [k, v] of Object.entries(inputs)) {
    const isManifestSecret = manifestSecretInputNames.has(k);
    const isRegexMatch = SECRET_KEY_REGEX.test(k);
    if (isManifestSecret || isRegexMatch) {
      recurse(v, k);
    }
  }

  return secrets;
}

/** The connection is closed once `fetchPinned` returns, so the body is read before. */
async function buffered(res: Response): Promise<Response> {
  const body = await res.arrayBuffer();
  // A 204 may have no body, not even an empty one.
  return new Response(body.byteLength ? body : null, { status: res.status, headers: [...res.headers] });
}

@Injectable()
export class LoadOptionsService {
  private readonly logger = new Logger(LoadOptionsService.name);
  private readonly manifestsById: Map<string, ComponentManifestDTO>;
  private readonly componentClassRegistry: Map<string, ComponentClassWithLoadOptions>;
  private readonly connectorInstanceInternalService?: ConnectorInstanceInternalService;

  constructor(opts: LoadOptionsServiceOptions) {
    this.manifestsById = opts.manifestsById;
    this.componentClassRegistry = opts.componentClassRegistry;
    this.connectorInstanceInternalService = opts.connectorInstanceInternalService;
  }

  /**
   * Build a `fetchFromConnectorInstance` function for use in the loadOptions
   * context. Resolves the Ollama connector instance's `baseUrl` from metadata,
   * applies the SSRF guard, and proxies the request.
   *
   * Returns `null` (not throws) on any soft failure so component `loadOptions`
   * implementations can fall back to their curated lists without error noise.
   * Hard auth / injection errors are logged as warnings.
   *
   * Currently only supports OLLAMA_CONNECTION instances (the only authType
   * whose baseUrl is needed for loadOptions). Other authTypes return null, and
   * nothing of them is read or refreshed: the id comes from the caller.
   */
  private buildFetchFromConnectorInstance(organizationId: string): ((instanceId: string, path: string) => Promise<Response | null>) | undefined {
    if (!this.connectorInstanceInternalService) return undefined;

    const svc = this.connectorInstanceInternalService;
    const logger = this.logger;

    return async (instanceId: string, path: string): Promise<Response | null> => {
      try {
        // G2: scope resolution to the requesting org so loadOptions can't reach
        // another tenant's connector instance.
        const envelope = await svc.resolveCredentialsEnvelope(instanceId, organizationId, ConnectorAuthTypeENUM.OLLAMA_CONNECTION);
        const baseUrl = (envelope.creds as { baseUrl: string }).baseUrl;
        if (!baseUrl) {
          logger.warn(`LoadOptionsService.fetchFromConnectorInstance: Ollama instance ${instanceId} has no baseUrl`);
          return null;
        }

        // Build full URL. Resolve path relative to baseUrl so trailing slashes are handled correctly.
        const fullUrl = new URL(path, baseUrl.endsWith('/') ? baseUrl : baseUrl + '/').toString();

        // The customer chose this address, so it is checked as an address and not against
        // a list of hosts: ssrfFetch refuses every host that is not in its list, and there
        // is none for the server of a customer. Off a deployed environment a local Ollama
        // is allowed. (svc-024-01)
        return await fetchPinned(fullUrl, { method: 'GET', redirect: 'error' }, buffered, { field: 'baseUrl', allowPrivateTargets: true, timeoutMs: 5_000, maxResponseBytes: 1_048_576 });
      } catch (err) {
        logger.warn(`LoadOptionsService.fetchFromConnectorInstance: failed for instance ${instanceId} path ${path} — ${(err as Error).message}`);
        return null;
      }
    };
  }

  async invoke(organizationId: string, componentId: string, inputName: string, inputs: Record<string, unknown>): Promise<{ options: LoadedOption[] }> {
    // `componentId` is the manifest id from the route (e.g. `core.loop`). Both
    // the manifest map and the class registry are componentId-keyed.
    // Client-error branches map to 4xx (a bad componentId/input is the caller's
    // fault, not a 500). The class-not-registered branch is a server-side wiring
    // bug, so it stays a 500.
    const manifest = this.manifestsById.get(componentId);
    if (!manifest) throw new NotFoundException(`Unknown component: ${componentId}`);

    const inputDef = manifest.inputs.find((i) => i.name === inputName);
    if (!inputDef) throw new NotFoundException(`Unknown input: ${componentId}.${inputName}`);
    if (inputDef.type !== InputTypeENUM.DROPDOWN) {
      throw new BadRequestException(`Input ${componentId}.${inputName} is not a dropdown`);
    }
    const decl: LoadOptionsDeclaration | undefined = inputDef.loadOptions;
    if (!decl) throw new BadRequestException(`Input ${componentId}.${inputName} is not loadable (no loadOptions declared)`);

    if (decl.activeWhen) {
      for (const [k, v] of Object.entries(decl.activeWhen)) {
        if (inputs[k] !== v) {
          throw new BadRequestException(`activeWhen mismatch for ${inputName}: expected ${k}=${v}, got ${k}=${String(inputs[k])}`);
        }
      }
    }

    const klass = this.componentClassRegistry.get(manifest.componentId);
    if (!klass) throw new Error(`Component class not registered: ${manifest.componentId}`);

    const fetchFn = async (url: string, init: ReadRequest = {}) => {
      // The resolvers come from the runner, whose types may allow more.
      if ((init.method ?? 'GET') !== 'GET' || 'body' in init) throw new Error('A loadOptions resolver may send only GET requests without a body');
      return ssrfFetch(url, { allowedHosts: decl.allowedHosts, method: 'GET', headers: init.headers });
    };
    const fetchFromConnectorInstance = this.buildFetchFromConnectorInstance(organizationId);

    // Build the set of manifest-declared secret input names for improved
    // redaction (svc-10-F4): prefer scrubbing by manifest declaration over
    // key-name regex alone, so non-matching names like 'apiBase' or
    // 'credential' are also caught when the manifest marks them secret.
    // In the shared-dto type system, a "secret" input has type=SECRET or
    // type=SECRET_FILE (vs. STRING/DROPDOWN etc.). We treat those as
    // manifest-declared secrets in addition to key-regex matches.
    const manifestSecretInputNames = new Set<string>(manifest.inputs.filter((i) => i.type === InputTypeENUM.SECRET || i.type === InputTypeENUM.SECRET_FILE).map((i) => i.name));

    try {
      const options = await klass.loadOptions(inputName, inputs, { organizationId, fetch: fetchFn, fetchFromConnectorInstance });
      if (!Array.isArray(options)) throw new Error('loadOptions returned non-array');
      return { options };
    } catch (e) {
      // Redact secret input values from the error before re-propagating, so a
      // loadOptions failure can never leak a credential (svc-10-F4).
      // collectSecretValues combines manifest-declared-secret inputs AND key-regex
      // matches, recursing into nested objects so non-string nested secrets are
      // also caught. We scrub the caught error's message (and stack) IN PLACE.
      const err = e instanceof Error ? e : new Error(String(e));
      const secretValues = collectSecretValues(inputs, manifestSecretInputNames);
      const redact = (text: string): string => {
        let out = text;
        for (const v of secretValues) {
          out = out.split(v).join('<redacted>');
        }
        return out;
      };
      err.message = redact(err.message);
      if (typeof err.stack === 'string') err.stack = redact(err.stack);
      throw err;
    }
  }
}
