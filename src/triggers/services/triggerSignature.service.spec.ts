import { SignatureStrategyENUM } from '@kineticflux/shared-dto';
import { AdpSharedSecretStrategy } from '../strategies/adpSharedSecret.strategy.js';
import { ApiKeyStrategy } from '../strategies/apiKey.strategy.js';
import { HmacSha256Strategy } from '../strategies/hmacSha256.strategy.js';
import { NoneStrategy } from '../strategies/none.strategy.js';
import { AirtableHmacSha256Strategy } from '../strategies/airtableHmacSha256.strategy.js';
import { MondayJwtStrategy } from '../strategies/mondayJwt.strategy.js';
import { TriggerSignatureService } from './triggerSignature.service.js';

describe('TriggerSignatureService', () => {
  const svc = new TriggerSignatureService(new ApiKeyStrategy(), new HmacSha256Strategy(), new AdpSharedSecretStrategy(), new NoneStrategy(), new AirtableHmacSha256Strategy(), new MondayJwtStrategy());
  const baseArgs = {
    secret: 'x',
    rawBody: Buffer.from(''),
    headers: {},
    timestampHeader: null,
    replayWindowSeconds: 300,
    signatureHeader: 'X-Kf-Signature',
  };

  it('routes NONE to NoneStrategy', () => {
    expect(svc.verify(SignatureStrategyENUM.NONE, baseArgs)).toEqual({ ok: true, reason: 'NO_SIGNATURE_STRATEGY' });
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

  it('routes AIRTABLE_HMAC_SHA256 to AirtableHmacSha256Strategy', () => {
    const result = svc.verify(SignatureStrategyENUM.AIRTABLE_HMAC_SHA256, {
      ...baseArgs,
      signatureHeader: 'X-Airtable-Content-MAC',
      headers: { 'x-airtable-content-mac': 'hmac-sha256=wrong' },
    });
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('routes MONDAY_JWT to MondayJwtStrategy', () => {
    const result = svc.verify(SignatureStrategyENUM.MONDAY_JWT, {
      ...baseArgs,
      signatureHeader: 'Authorization',
      headers: { authorization: 'not-a-jwt' },
    });
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('throws on unknown strategy', () => {
    expect(() => svc.verify('UNKNOWN' as SignatureStrategyENUM, baseArgs)).toThrow();
  });
});
