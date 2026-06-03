import { Logger } from '@nestjs/common';
import { NoneStrategy } from './none.strategy.js';

describe('NoneStrategy', () => {
  let strategy: NoneStrategy;
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    strategy = new NoneStrategy();
    // Suppress actual log output while capturing calls.
    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('always returns ok=true', () => {
    const result = strategy.verify({
      secret: '',
      rawBody: Buffer.from(''),
      headers: {},
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'X-Kf-Signature',
    });
    expect(result.ok).toBe(true);
  });

  it('returns reason NO_SIGNATURE_STRATEGY on ok=true result', () => {
    const result = strategy.verify({
      secret: '',
      rawBody: Buffer.from(''),
      headers: {},
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'X-Kf-Signature',
    });
    expect(result).toEqual({ ok: true, reason: 'NO_SIGNATURE_STRATEGY' });
  });

  it('emits a WARN-level log on every call so unsigned acceptance is observable', () => {
    strategy.verify({
      secret: '',
      rawBody: Buffer.from('body'),
      headers: { 'x-kf-signature': 'sha256=anything' },
      timestampHeader: 'X-Kf-Timestamp',
      replayWindowSeconds: 300,
      signatureHeader: 'X-Kf-Signature',
    });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('NO_SIGNATURE_STRATEGY'),
      expect.objectContaining({ signatureHeader: 'X-Kf-Signature' }),
    );
  });

  it('includes signatureHeader and timestampHeader in the warn metadata', () => {
    strategy.verify({
      secret: '',
      rawBody: Buffer.from(''),
      headers: {},
      timestampHeader: 'X-Kf-Timestamp',
      replayWindowSeconds: 300,
      signatureHeader: 'X-Custom-Sig',
    });
    expect(warnSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ signatureHeader: 'X-Custom-Sig', timestampHeader: 'X-Kf-Timestamp' }),
    );
  });
});
