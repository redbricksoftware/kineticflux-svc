import { internalHttpHosts, mayCarrySecrets } from './internalHttpHosts.js';

describe('INTERNAL_HTTP_HOSTS', () => {
  const before = process.env.INTERNAL_HTTP_HOSTS;
  afterEach(() => {
    if (before === undefined) delete process.env.INTERNAL_HTTP_HOSTS;
    else process.env.INTERNAL_HTTP_HOSTS = before;
  });

  it('allows plain http to the named containers and this machine, and https anywhere', () => {
    process.env.INTERNAL_HTTP_HOSTS = 'runner, Vault';
    for (const url of ['http://runner:8090', 'ws://runner:8091/triggers/ws', 'http://vault:8200', 'http://localhost:1', 'http://127.0.0.1:1', 'https://any.example.com', 'wss://any.example.com']) expect(mayCarrySecrets(url)).toBe(true);
    for (const url of ['http://runner.example.com', 'http://other:8090', 'http://10.0.0.5', 'ftp://runner', 'runner:8090', 'not an address']) expect(mayCarrySecrets(url)).toBe(false);
  });

  it('allows no container without the setting', () => {
    delete process.env.INTERNAL_HTTP_HOSTS;
    expect(mayCarrySecrets('http://runner:8090')).toBe(false);
  });

  it.each(['runner.example.com', '10.0.0.1', '2130706433', '0x7f000001', 'http://runner', 'runner:8090', '*'])('refuses %s in the list', (name) => {
    expect(() => internalHttpHosts(`vault,${name}`)).toThrow(/takes names of containers/);
  });
});
