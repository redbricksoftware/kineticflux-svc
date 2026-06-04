// svc/src/artifacts/guards/hmac-verifier.ts
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
// SEC-3 / RE-1: canonical string + skew window come from the shared single source
// of truth so the runner/gateway signers and this verifier can never drift.
import { internalHmacCanonicalStringV2, INTERNAL_HMAC_MAX_AGE_SEC, INTERNAL_HMAC_MAX_FUTURE_SEC } from '@kineticflux/shared-dto/network';

export enum HmacVerifyResult {
  VALID = 'VALID',
  EXPIRED = 'EXPIRED',
  INVALID = 'INVALID',
}

/**
 * Verifies a v2 internal-HMAC signature (RE-1 cutover, 2026-06-04).
 *
 * v2 canonical := `method\npath\ntimestamp\nnonce\nsha256hex(body)`. Binding the
 * body hash + a per-request nonce means a captured signature cannot be replayed
 * against a different payload on the same method+path. v1 (no body, no nonce) is
 * no longer accepted — every signer (runner workers, sse-gateway) emits v2.
 *
 * `body` is the EXACT request body string the signer hashed (`''` for bodyless
 * GETs); the guard supplies `req.rawBody` so the bytes match byte-for-byte.
 */
export function verifyInternalHmac(
  secret: string,
  method: string,
  path: string,
  timestampSec: string,
  nonce: string,
  body: string,
  signature: string,
): HmacVerifyResult {
  const nowSec = Math.floor(Date.now() / 1000);
  const ts = Number(timestampSec);
  if (Number.isNaN(ts) || nowSec - ts > INTERNAL_HMAC_MAX_AGE_SEC || ts - nowSec > INTERNAL_HMAC_MAX_FUTURE_SEC) {
    return HmacVerifyResult.EXPIRED;
  }

  // v2 requires a non-empty nonce — a missing/blank nonce is a malformed (or v1)
  // request and is rejected outright.
  if (!nonce) {
    return HmacVerifyResult.INVALID;
  }

  const bodyHash = createHash('sha256').update(body).digest('hex');
  const expected = createHmac('sha256', secret)
    .update(internalHmacCanonicalStringV2(method, path, timestampSec, nonce, bodyHash))
    .digest('hex');

  const sigBuf = Buffer.from(signature);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
    return HmacVerifyResult.INVALID;
  }

  return HmacVerifyResult.VALID;
}
