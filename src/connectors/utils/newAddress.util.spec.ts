import type { CredentialFieldDTO } from '@kineticflux/shared-dto/connectors/credential-schema.dto';
import { ConnectorRegistryService } from '../services/connectorRegistry.service.js';
import { CredentialSsrfGuardService } from '../services/credentialSsrfGuard.service.js';
import { assertSecretsForNewAddress, changedAddress, isAddressField, SECRET_REENTRY_REQUIRED } from './newAddress.util.js';
import { isVaultField } from './vaultField.util.js';

const vendors = [...new ConnectorRegistryService(new CredentialSsrfGuardService(), {} as never).entries()].map(([vendor, { schema }]) => ({ vendor, fields: schema.fields }));
const byKey = (fields: readonly CredentialFieldDTO[]): Map<string, CredentialFieldDTO> => new Map(fields.map((f) => [f.key, f]));

/** The names that carry a host in one vendor or another; a whole host or a label of one. */
const HOST_KEYS = /url$|host|domain|server|endpoint|^(brokers|port|region|site|instance|instanceName|account|accountName|shop|munchkinId|datacenterId|applicationId|dataCenter|environment)$/i;

const refusal = (response: object): Error => expect.objectContaining({ response: expect.objectContaining({ code: SECRET_REENTRY_REQUIRED, ...response }) as unknown }) as Error;

describe('a new address needs the secret again (D70)', () => {
  it('sees the vendors of the runner', () => {
    expect(vendors.length).toBeGreaterThan(150);
  });

  it('no field that names a host is left out, for any vendor', () => {
    // The fingerprint of a key, RabbitMQ's name space, and Tableau's name for a site, sent in the body.
    const left = vendors.flatMap(({ vendor, fields }) => fields.filter((f) => !isVaultField(f) && (f.type === 'url' || HOST_KEYS.test(f.key)) && !isAddressField(f)).map((f) => `${vendor}.${f.key}`));
    expect(left.sort()).toEqual(['rabbitmq.vhost', 'sftp.hostKeyFingerprint', 'tableau.siteContentUrl']);
  });

  it.each(vendors.flatMap(({ vendor, fields }) => fields.filter(isAddressField).map((f) => ({ vendor, key: f.key, fields }))))('$vendor: another $key is refused with the stored secrets, and taken with new ones', ({ key, fields }) => {
    const secrets = fields.filter(isVaultField).map((f) => f.key);
    const vault = Object.fromEntries(secrets.map((k) => [k, 'stored']));
    const stored = { metadata: { [key]: 'https://one.invalid' }, vault };
    const metadata = { [key]: 'https://two.invalid' };
    const check = (next: Record<string, unknown>, supplied: Record<string, unknown>): boolean => assertSecretsForNewAddress(byKey(fields), stored, { metadata, vault: next }, supplied, false);

    if (secrets.length > 0) {
      expect(() => check(vault, {})).toThrow(refusal({ changedFields: [key], requiredFields: secrets, reconnect: false }));
    }
    const entered = Object.fromEntries(secrets.map((k) => [k, 'entered']));
    expect(check(entered, entered)).toBe(true);
  });

  it.each(['scopes', 'platform', 'signInEndsAt', 'hasRefreshToken', 'siteName', 'tenantName'])('another %s is no other address, also when it is new: the stored secrets stay (runner-056-07)', (key) => {
    const vault = { clientSecret: 'stored' };
    for (const before of ['one', undefined]) {
      expect(assertSecretsForNewAddress(byKey([{ key, type: 'text' } as CredentialFieldDTO]), { metadata: { [key]: before }, vault }, { metadata: { [key]: 'two' }, vault }, {}, false)).toBe(false);
      expect(changedAddress(null, { [key]: before }, { [key]: 'two' })).toEqual([]);
    }
  });

  describe('the same address in another spelling is no change', () => {
    it.each([
      ['host', 'db.example.com', ' DB.example.com. '],
      ['port', 5432, '5432'],
      ['domain', 'acme.example.com', 'https://acme.example.com/'],
      ['baseUrl', 'https://api.example.com:443/v1/', 'HTTPS://API.example.com/v1'],
      ['baseUrl', 'http://api.example.com', 'http://api.example.com:80/'],
      ['url', 'ldaps://dc.example.com', 'LDAPS://DC.example.com:636'],
      ['brokers', 'a.example.com:9092,b.example.com:9092', 'b.example.com:9092, A.example.com:9092'],
      ['host', '10.0.0.7', ' 10.0.0.7. '],
      ['baseUrl', 'http://10.0.0.7:80', 'HTTP://10.0.0.7/'],
      ['subdomain', '123456', 123456],
      ['endpoint', undefined, ''],
      ['endpoint', null, undefined],
    ])('%s: %p and %p', (key, before, after) => {
      expect(changedAddress(null, { [key]: before }, { [key]: after })).toEqual([]);
    });
  });

  it.each([
    ['host', 'db.example.com', 'db.example.org'],
    ['port', 5432, 5433],
    ['baseUrl', 'https://api.example.com', 'http://api.example.com'],
    ['baseUrl', 'https://api.example.com/v1', 'https://api.example.com/V1'],
    ['baseUrl', 'https://api.example.com', 'https://api.example.com@evil.invalid'],
    ['baseUrl', 'https://api.example.com', 'https://api.example.com:8443'],
    ['url', 'ldap://dc.example.com', 'ldap://dc.example.com:21'],
    ['subdomain', 'acme', 'evil.invalid#'],
    ['brokers', 'a.example.com:9092', 'a.example.com:9092,evil.invalid:9092'],
    ['brokers', 'a.example.com:443', 'a.example.com'],
    ['endpoint', undefined, 'https://minio.example.com'],
    ['endpoint', 'https://minio.example.com', ''],
    // One IPv4 address to the parser of a URL, but not in front of a vendor's domain (svc-994-02).
    ['subdomain', '123456', '0361100'],
    ['accountName', '123456', '0x1e240'],
    ['account', '123456', '1.57920'],
    ['account', '1.226.64', '0.1.226.64'],
    ['host', '10.0.0.8', '012.0.0.010'],
    ['baseUrl', 'https://167772167', 'https://10.0.0.7'],
    ['somethingNew', 'a', 'b'],
  ])('%s: %p and %p are two addresses', (key, before, after) => {
    expect(changedAddress(null, { [key]: before }, { [key]: after })).toEqual([key]);
  });

  it('asks only for what would be taken from the store', () => {
    const fields = byKey([
      { key: 'host', displayName: 'Host', type: 'text', required: true },
      { key: 'password', displayName: 'Password', type: 'password', required: false },
      { key: 'passphrase', displayName: 'Passphrase', type: 'password', required: false },
    ]);
    const stored = { metadata: { host: 'a.invalid' }, vault: { password: 'p', passphrase: 'q', accessToken: 't' } };
    const next = { metadata: { host: 'b.invalid' }, vault: { password: 'new', passphrase: 'q', accessToken: 't' } };
    expect(() => assertSecretsForNewAddress(fields, stored, next, { password: 'new' }, false)).toThrow(refusal({ requiredFields: ['passphrase'] }));
    // A secret that is cleared is sent nowhere.
    expect(assertSecretsForNewAddress(fields, stored, { ...next, vault: { password: 'new' } }, { password: 'new', passphrase: '' }, false)).toBe(true);
  });
});
