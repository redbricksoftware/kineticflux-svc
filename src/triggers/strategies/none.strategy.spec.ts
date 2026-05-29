import { NoneStrategy } from './none.strategy.js';

describe('NoneStrategy', () => {
  it('always returns ok=true', () => {
    const strategy = new NoneStrategy();
    expect(
      strategy.verify({
        secret: '',
        rawBody: Buffer.from(''),
        headers: {},
        timestampHeader: null,
        replayWindowSeconds: 300,
        signatureHeader: 'X-Kf-Signature',
      }),
    ).toEqual({ ok: true });
  });
});
