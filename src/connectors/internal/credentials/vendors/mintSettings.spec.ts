import type { RenewingMaterialiseContext, MaterialiserEntry } from '../context.js';
import { coupaEntries } from './coupa.credentials.js';
import { cventEntries } from './cvent.credentials.js';

/** The settings of the connection reach the request for the token, and the runner what it needs. */
describe('settings of the connection for the token', () => {
  const resolve = async ([entry]: MaterialiserEntry[], service: string, metadata: object) => {
    const mintToken = jest.fn().mockResolvedValue('token');
    const ctx = { connectorInstanceId: 'ci', instance: { metadata: { clientId: 'id', ...metadata } }, parsed: { clientSecret: 'cs' }, deps: { [service]: { mintToken } } };
    return { creds: (await entry.materialise(ctx as unknown as RenewingMaterialiseContext)).creds, mintToken };
  };

  it.each([
    [{ region: 'eu' }, 'eu'],
    [{ region: 'na' }, 'na'],
    [{ region: '' }, 'na'],
    [{}, 'na'],
  ])('Cvent: the region, North America for a connection from before (%j) (runner-190-02)', async (metadata, region) => {
    const { creds, mintToken } = await resolve(cventEntries, 'cventToken', metadata);
    expect(mintToken).toHaveBeenCalledWith('id', 'cs', region);
    expect(creds).toEqual({ clientId: 'id', region, accessToken: 'token' });
  });

  it('Coupa: the scopes (runner-056-07)', async () => {
    const { mintToken } = await resolve(coupaEntries, 'coupaToken', { instanceName: 'acme', scopes: 'core.invoice.write' });
    expect(mintToken).toHaveBeenCalledWith('acme', 'id', 'cs', 'core.invoice.write');
  });
});
