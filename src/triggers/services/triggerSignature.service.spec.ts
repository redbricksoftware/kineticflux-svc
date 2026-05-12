import { SignatureStrategyENUM } from '@kineticflux/shared-dto';
import { AdpSharedSecretStrategy } from '../strategies/adpSharedSecret.strategy';
import { ApiKeyStrategy } from '../strategies/apiKey.strategy';
import { HmacSha256Strategy } from '../strategies/hmacSha256.strategy';
import { NoneStrategy } from '../strategies/none.strategy';
import { TriggerSignatureService } from './triggerSignature.service';

describe('TriggerSignatureService', () => {
  const svc = new TriggerSignatureService(
    new ApiKeyStrategy(),
    new HmacSha256Strategy(),
    new AdpSharedSecretStrategy(),
    new NoneStrategy(),
  );
  const baseArgs = {
    secret: 'x',
    rawBody: Buffer.from(''),
    headers: {},
    timestampHeader: null,
    replayWindowSeconds: 300,
    signatureHeader: 'X-Kf-Signature',
  };

  it('routes NONE to NoneStrategy', () => {
    expect(svc.verify(SignatureStrategyENUM.NONE, baseArgs)).toEqual({ ok: true });
  });

  it('routes API_KEY to ApiKeyStrategy', () => {
    const result = svc.verify(SignatureStrategyENUM.API_KEY, {
      ...baseArgs,
      signatureHeader: 'X-Api-Key',
      headers: { 'x-api-key': 'x' },
    });
    expect(result).toEqual({ ok: true });
  });

  it('routes HMAC_SHA256 to HmacSha256Strategy', () => {
    const result = svc.verify(SignatureStrategyENUM.HMAC_SHA256, baseArgs);
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('routes ADP_SHARED_SECRET to AdpSharedSecretStrategy', () => {
    const result = svc.verify(SignatureStrategyENUM.ADP_SHARED_SECRET, baseArgs);
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('throws on unknown strategy', () => {
    expect(() => svc.verify('UNKNOWN' as SignatureStrategyENUM, baseArgs)).toThrow();
  });
});
