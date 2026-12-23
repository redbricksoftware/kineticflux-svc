import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { RenewingMaterialiseContext } from '../context.js';
import { marketoEntries } from './marketo.credentials.js';

it('Marketo: the envelope says until when the token is good (svc-038-09)', async () => {
  const expiresAt = new Date('2026-12-23T12:00:00.000Z');
  const mintToken = jest.fn().mockResolvedValue({ accessToken: 'token-1', expiresAt });
  const envelope = await marketoEntries[0].materialise({
    connectorInstanceId: 'ci-marketo',
    instance: { metadata: { munchkinId: '123-ABC-456', clientId: 'id' } } as unknown as ConnectorInstance,
    parsed: { clientSecret: 'secret' },
    deps: { marketoToken: { mintToken } },
  } as unknown as RenewingMaterialiseContext);
  expect(envelope).toMatchObject({ creds: { munchkinId: '123-ABC-456', clientId: 'id', accessToken: 'token-1' }, expiresAt: '2026-12-23T12:00:00.000Z' });
  expect(JSON.stringify(envelope)).not.toContain('secret');
});
