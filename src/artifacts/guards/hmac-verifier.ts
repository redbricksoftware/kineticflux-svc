// svc/src/artifacts/guards/hmac-verifier.ts
import { createHmac, timingSafeEqual } from 'crypto';

export enum HmacVerifyResult {
  VALID = 'VALID',
  EXPIRED = 'EXPIRED',
  INVALID = 'INVALID',
}

const MAX_AGE_SEC = 30;
const MAX_FUTURE_SEC = 5;

export function verifyInternalHmac(
  secret: string,
  method: string,
  path: string,
  timestampSec: string,
  signature: string,
): HmacVerifyResult {
  const nowSec = Math.floor(Date.now() / 1000);
  const ts = Number(timestampSec);
  if (Number.isNaN(ts) || nowSec - ts > MAX_AGE_SEC || ts - nowSec > MAX_FUTURE_SEC) {
    return HmacVerifyResult.EXPIRED;
  }

  const expected = createHmac('sha256', secret)
    .update(`${method}\n${path}\n${timestampSec}`)
    .digest('hex');

  const sigBuf = Buffer.from(signature);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
    return HmacVerifyResult.INVALID;
  }

  return HmacVerifyResult.VALID;
}
