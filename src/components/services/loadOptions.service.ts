import { Injectable } from '@nestjs/common';
import type { ComponentManifestDTO, DropdownInputDTO, LoadOptionsDeclaration } from '@kineticflux/shared-dto';
import { InputTypeENUM } from '@kineticflux/shared-dto';
import { ssrfFetch } from './ssrfGuard';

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
    },
  ): Promise<LoadedOption[]>;
}

export interface LoadOptionsServiceOptions {
  manifestsByName: Map<string, ComponentManifestDTO>;
  componentClassRegistry: Map<string, ComponentClassWithLoadOptions>;
}

const SECRET_KEY_REGEX = /secret|key|token|password/i;

function sanitizeInputs(inputs: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(inputs)) {
    if (SECRET_KEY_REGEX.test(k)) out[k] = '<redacted>';
    else out[k] = v;
  }
  return out;
}

@Injectable()
export class LoadOptionsService {
  private readonly manifestsByName: Map<string, ComponentManifestDTO>;
  private readonly componentClassRegistry: Map<string, ComponentClassWithLoadOptions>;

  constructor(opts: LoadOptionsServiceOptions) {
    this.manifestsByName = opts.manifestsByName;
    this.componentClassRegistry = opts.componentClassRegistry;
  }

  async invoke(
    organizationId: string,
    componentName: string,
    inputName: string,
    inputs: Record<string, unknown>,
  ): Promise<{ options: LoadedOption[] }> {
    const manifest = this.manifestsByName.get(componentName);
    if (!manifest) throw new Error(`Unknown component: ${componentName}`);

    const inputDef = manifest.inputs.find((i) => i.name === inputName);
    if (!inputDef) throw new Error(`Unknown input: ${componentName}.${inputName}`);
    if (inputDef.type !== InputTypeENUM.DROPDOWN) {
      throw new Error(`Input ${componentName}.${inputName} is not a dropdown`);
    }
    const decl: LoadOptionsDeclaration | undefined = (inputDef as DropdownInputDTO).loadOptions;
    if (!decl) throw new Error(`Input ${componentName}.${inputName} is not loadable (no loadOptions declared)`);

    if (decl.activeWhen) {
      for (const [k, v] of Object.entries(decl.activeWhen)) {
        if (inputs[k] !== v) {
          throw new Error(`activeWhen mismatch for ${inputName}: expected ${k}=${v}, got ${k}=${String(inputs[k])}`);
        }
      }
    }

    const klass = this.componentClassRegistry.get(manifest.componentId);
    if (!klass) throw new Error(`Component class not registered: ${manifest.componentId}`);

    const fetchFn = (url: string, init?: { method?: 'GET' | 'POST'; headers?: Record<string, string>; body?: string | URLSearchParams }) =>
      ssrfFetch(url, { allowedHosts: decl.allowedHosts, ...init });

    try {
      const options = await klass.loadOptions(inputName, inputs, { organizationId, fetch: fetchFn });
      if (!Array.isArray(options)) throw new Error('loadOptions returned non-array');
      return { options };
    } catch (e) {
      const msg = (e as Error).message ?? String(e);
      let cleaned = msg;
      for (const [k, v] of Object.entries(inputs)) {
        if (SECRET_KEY_REGEX.test(k) && typeof v === 'string') {
          cleaned = cleaned.split(v).join('<redacted>');
        }
      }
      void sanitizeInputs(inputs);
      throw new Error(cleaned);
    }
  }
}
