import { BuiltinSecretStoreProbe } from './builtinSecretStore.probe.js';

describe('BuiltinSecretStoreProbe', () => {
  it('is up when the store answers, and says what is wrong when not', async () => {
    expect(await new BuiltinSecretStoreProbe({ check: () => Promise.resolve() }).probe()).toEqual({ status: 'up' });
    expect(await new BuiltinSecretStoreProbe({ check: () => Promise.reject(new Error('its database cannot be reached')) }).probe()).toEqual({ status: 'down', errorSummary: 'its database cannot be reached' });
  });
});
