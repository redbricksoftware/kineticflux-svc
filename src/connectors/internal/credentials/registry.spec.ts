import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from './context.js';
import { buildRegistry, registryKey, resolveMaterialiser, resolveMaterialiserFrom } from './registry.js';
import { SUPPORTED_AUTH_TYPES } from './envelope.js';

const stub = (authType: ConnectorAuthTypeENUM, vendor?: string): MaterialiserEntry => ({ authType, vendor, materialise: () => ({ authType, creds: {} }) }) as unknown as MaterialiserEntry;

describe('credential materialiser registry', () => {
  it('vendor-specific entry wins over the generic authType entry', () => {
    const generic = stub(ConnectorAuthTypeENUM.API_KEY);
    const trello = stub(ConnectorAuthTypeENUM.API_KEY, 'trello');
    const reg = buildRegistry([generic, trello]);
    expect(resolveMaterialiserFrom(reg, ConnectorAuthTypeENUM.API_KEY, 'trello')).toBe(trello);
    expect(resolveMaterialiserFrom(reg, ConnectorAuthTypeENUM.API_KEY, 'somevendor')).toBe(generic);
    expect(resolveMaterialiserFrom(reg, ConnectorAuthTypeENUM.API_KEY, undefined)).toBe(generic);
  });

  it('returns undefined for an unregistered authType', () => {
    const reg = buildRegistry([stub(ConnectorAuthTypeENUM.API_KEY)]);
    expect(resolveMaterialiserFrom(reg, ConnectorAuthTypeENUM.SFTP, undefined)).toBeUndefined();
  });

  it('throws on duplicate registration (two files claiming one key)', () => {
    expect(() => buildRegistry([stub(ConnectorAuthTypeENUM.SFTP), stub(ConnectorAuthTypeENUM.SFTP)])).toThrow(/duplicate/i);
    expect(registryKey(ConnectorAuthTypeENUM.SFTP, undefined)).toBe('SFTP');
  });
});

// AuthTypes resolved by facade fast paths / vendor blocks, not the registry.
const FACADE_HANDLED = new Set<string>([ConnectorAuthTypeENUM.NONE, ConnectorAuthTypeENUM.OLLAMA_CONNECTION, ConnectorAuthTypeENUM.BEARER, ConnectorAuthTypeENUM.BASIC, ConnectorAuthTypeENUM.OAUTH2_CLIENT_CREDENTIALS]);

describe('registry ↔ SUPPORTED_AUTH_TYPES parity', () => {
  it.each([...SUPPORTED_AUTH_TYPES].filter((t) => !FACADE_HANDLED.has(t)))('authType %s has a registry materialiser', (authType) => {
    expect(resolveMaterialiser(authType, undefined)).toBeDefined();
  });
});
