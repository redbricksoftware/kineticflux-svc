// svc/src/artifacts/guards/hmac-verifier.ts
import { createHmac, timingSafeEqual } from 'node:crypto';
// SEC-3: canonical string + skew window come from the shared single source of
// truth so the runner/gateway signers and this verifier can never drift.
import { internalHmacCanonicalString, INTERNAL_HMAC_MAX_AGE_SEC, INTERNAL_HMAC_MAX_FUTURE_SEC } from '@kineticflux/shared-dto/network';

export enum HmacVerifyResult {
  VALID = 'VALID',
  EXPIRED = 'EXPIRED',
  INVALID = 'INVALID',
}

export function verifyInternalHmac(secret: string, method: string, path: string, timestampSec: string, signature: string): HmacVerifyResult {
  const nowSec = Math.floor(Date.now() / 1000);
  const ts = Number(timestampSec);
  if (Number.isNaN(ts) || nowSec - ts > INTERNAL_HMAC_MAX_AGE_SEC || ts - nowSec > INTERNAL_HMAC_MAX_FUTURE_SEC) {
    return HmacVerifyResult.EXPIRED;
  }

  const expected = createHmac('sha256', secret)
    .update(internalHmacCanonicalString(method, path, timestampSec))
    .digest('hex');

  const sigBuf = Buffer.from(signature);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
    return HmacVerifyResult.INVALID;
  }

  return HmacVerifyResult.VALID;
}
