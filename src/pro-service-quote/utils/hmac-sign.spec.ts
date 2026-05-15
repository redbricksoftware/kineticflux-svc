import { signBody } from './hmac-sign';

describe('signBody', () => {
  it('produces a deterministic sha256= prefixed hex string', () => {
    const body = Buffer.from('{"hello":"world"}');
    const sig = signBody(body, 'secret');
    expect(sig).toMatch(/^sha256=[a-f0-9]{64}$/);
    expect(signBody(body, 'secret')).toBe(sig);
  });
  it('changes when body changes', () => {
    expect(signBody(Buffer.from('a'), 'secret')).not.toBe(signBody(Buffer.from('b'), 'secret'));
  });
  it('changes when secret changes', () => {
    expect(signBody(Buffer.from('a'), 's1')).not.toBe(signBody(Buffer.from('a'), 's2'));
  });
});
