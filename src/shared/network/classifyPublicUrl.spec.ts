import { classifyPublicUrl } from './classifyPublicUrl.js';

describe('classifyPublicUrl', () => {
  const answers =
    (...addresses: string[]) =>
    () =>
      Promise.resolve(addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));

  it('public: every address of the name is public', async () => {
    await expect(classifyPublicUrl('https://s3.example.com', answers('93.184.216.34'))).resolves.toBe('public');
    await expect(classifyPublicUrl('https://8.8.8.8:9000')).resolves.toBe('public');
  });

  it.each(['http://127.0.0.1', 'http://2130706433', 'http://[::1]:9000', 'http://[::ffff:127.0.0.1]', 'http://localhost', 'http://user:pw@8.8.8.8', 'ftp://8.8.8.8', 'not a url'])('blocked without a lookup: %s', async (url) => {
    const resolve = jest.fn();
    await expect(classifyPublicUrl(url, resolve)).resolves.toBe('blocked');
    expect(resolve).not.toHaveBeenCalled();
  });

  it('blocked: any one address is private', async () => {
    await expect(classifyPublicUrl('https://s3.example.com', answers('93.184.216.34', '10.0.0.1'))).resolves.toBe('blocked');
  });

  it('unresolvable: there is no such name', async () => {
    await expect(classifyPublicUrl('https://s3.example.com', () => Promise.reject(Object.assign(new Error('x'), { code: 'ENOTFOUND' })))).resolves.toBe('unresolvable');
  });

  it('unanswered: DNS cannot say it now, or not in time (svc-1007-03)', async () => {
    await expect(classifyPublicUrl('https://s3.example.com', () => Promise.reject(Object.assign(new Error('x'), { code: 'EAI_AGAIN' })))).resolves.toBe('unanswered');
    await expect(classifyPublicUrl('https://s3.example.com', () => new Promise(() => undefined), 20)).resolves.toBe('unanswered');
  });
});
