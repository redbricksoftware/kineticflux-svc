import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { ComponentManifestDTO, LoadOptionsDeclaration } from '@kineticflux/shared-dto';
import { ConnectorAuthTypeENUM, InputTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstanceInternalService } from '../../connectors/internal/connectorInstanceInternal.service.js';
import { ssrfFetch } from './ssrfGuard.js';

export interface LoadedOption {
  value: string;
  label?: string;
}

export interface ComponentClassWithLoadOptions {
  loadOptions(
    inputName: string,
    inputs: Record<string, unknown>,
    ctx: {
      organizationId: string;
      fetch: (url: string, init?: { method?: 'GET' | 'POST'; headers?: Record<string, string>; body?: string | URLSearchParams }) => Promise<Response>;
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

const SECRET_KEY_REGEX = /secret|key|token|password/i;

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
   * whose baseUrl is needed for loadOptions). Other authTypes return null.
   */
  private buildFetchFromConnectorInstance(organizationId: string): ((instanceId: string, path: string) => Promise<Response | null>) | undefined {
    if (!this.connectorInstanceInternalService) return undefined;

    const svc = this.connectorInstanceInternalService;
    const logger = this.logger;

    return async (instanceId: string, path: string): Promise<Response | null> => {
      try {
        // G2: scope resolution to the requesting org so loadOptions can't reach
        // another tenant's connector instance.
        const envelope = await svc.resolveCredentialsEnvelope(instanceId, organizationId);
        if (envelope.authType !== ConnectorAuthTypeENUM.OLLAMA_CONNECTION) {
          logger.warn(`LoadOptionsService.fetchFromConnectorInstance: unsupported authType '${envelope.authType}' for instance ${instanceId}`);
          return null;
        }
        const baseUrl = (envelope.creds as { baseUrl: string }).baseUrl;
        if (!baseUrl) {
          logger.warn(`LoadOptionsService.fetchFromConnectorInstance: Ollama instance ${instanceId} has no baseUrl`);
          return null;
        }

        // Build full URL. Resolve path relative to baseUrl so trailing slashes are handled correctly.
        const fullUrl = new URL(path, baseUrl.endsWith('/') ? baseUrl : baseUrl + '/').toString();

        // In dev (NODE_ENV !== 'production') allow localhost/127.x so the local
        // Ollama workflow is preserved. In production, loopback/private IPs are
        // blocked by ssrfFetch's IP denylist (same policy as listOllamaModels in
        // assist-config.service.ts).
        const isDev = process.env.NODE_ENV !== 'production';
        const allowedHosts = isDev ? ['localhost', '127.0.0.1'] : [];

        // Extract hostname and add it to allowedHosts so the SSRF allowlist
        // check passes for user-configured remote Ollama servers.
        const parsed = new URL(fullUrl);
        const hostname = parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']') ? parsed.hostname.slice(1, -1) : parsed.hostname;
        if (!allowedHosts.includes(hostname)) {
          allowedHosts.push(hostname);
        }

        return await ssrfFetch(fullUrl, { allowedHosts, method: 'GET' });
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

    const fetchFn = (url: string, init?: { method?: 'GET' | 'POST'; headers?: Record<string, string>; body?: string | URLSearchParams }) => ssrfFetch(url, { allowedHosts: decl.allowedHosts, ...init });
    const fetchFromConnectorInstance = this.buildFetchFromConnectorInstance(organizationId);

    try {
      const options = await klass.loadOptions(inputName, inputs, { organizationId, fetch: fetchFn, fetchFromConnectorInstance });
      if (!Array.isArray(options)) throw new Error('loadOptions returned non-array');
      return { options };
    } catch (e) {
      // Redact secret input values from the error before re-propagating, so a
      // loadOptions failure can never leak a credential. We scrub the caught
      // error's message (and stack) IN PLACE and rethrow the same object — this
      // preserves the original error chain (no information lost beyond the
      // redacted secrets) without re-introducing them via a fresh `cause`.
      const err = e instanceof Error ? e : new Error(String(e));
      const redact = (text: string): string => {
        let out = text;
        for (const [k, v] of Object.entries(inputs)) {
          if (SECRET_KEY_REGEX.test(k) && typeof v === 'string') {
            out = out.split(v).join('<redacted>');
          }
        }
        return out;
      };
      err.message = redact(err.message);
      if (typeof err.stack === 'string') err.stack = redact(err.stack);
      throw err;
    }
  }
}
