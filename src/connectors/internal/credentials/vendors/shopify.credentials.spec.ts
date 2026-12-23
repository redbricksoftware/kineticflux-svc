import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { RenewingMaterialiseContext } from '../context.js';
import { shopifyEntries } from './shopify.credentials.js';

describe('Shopify credentials for a run (runner-123-02)', () => {
  it.each(shopifyEntries.map((entry) => [entry.authType, entry] as const))('%s: hand on the API version that the person chose', async (_authType, entry) => {
    const resolve = async (chosen: object) =>
      (await entry.materialise({ connectorInstanceId: 'ci', instance: { metadata: { shop: 's.myshopify.com', ...chosen } } as unknown as ConnectorInstance, parsed: { accessToken: 't' } } as unknown as RenewingMaterialiseContext)).creds;
    expect(await resolve({ apiVersion: ' 2026-04 ' })).toEqual({ shop: 's.myshopify.com', accessToken: 't', apiVersion: '2026-04' });
    for (const none of [{}, { apiVersion: '' }, { apiVersion: 7 }]) expect(await resolve(none)).toEqual({ shop: 's.myshopify.com', accessToken: 't' });
  });
});
