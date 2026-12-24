import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { RenewingMaterialiseContext } from '../context.js';
import { sugarcrmEntries } from './sugarcrm.credentials.js';

it.each([
  ['kineticflux', 'kineticflux'],
  ['', 'base'],
  [undefined, 'base'],
])('SugarCRM: a run logs in with the platform of the connection: %s (runner-131-02)', async (platform, sent) => {
  const mintToken = jest.fn().mockResolvedValue('token');
  const instance = { metadata: { instanceUrl: 'https://acme.example', username: 'u', platform } } as unknown as ConnectorInstance;
  await sugarcrmEntries[0].materialise({ connectorInstanceId: 'ci', instance, parsed: { password: 'p' }, deps: { sugarcrmToken: { mintToken } } } as unknown as RenewingMaterialiseContext);
  expect(mintToken).toHaveBeenCalledWith('https://acme.example', 'u', 'p', 'sugar', '', sent);
});
