import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from './context.js';
import { buildRegistry, registryKey, resolveMaterialiserFrom } from './registry.js';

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
