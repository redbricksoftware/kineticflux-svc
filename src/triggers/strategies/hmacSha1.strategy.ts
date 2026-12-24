import { Injectable } from '@nestjs/common';
import { SignatureStrategyENUM } from '@kineticflux/shared-dto';
import { SignatureStrategy, VerifyArgs, VerifyResult } from './signatureStrategy.js';
import { verifyStandardHmacWebhook } from './hmacVerify.util.js';

/**
 * Generic HMAC-**SHA1** verifier, hex-encoded, `sha1=` prefix — the legacy
 * `X-Hub-Signature` wire format (required for Intercom, which signs with SHA-1).
 * Kept as a distinct class/enum member so SHA-1 can never be selected via config.
 */
@Injectable()
export class HmacSha1Strategy implements SignatureStrategy {
  readonly id = SignatureStrategyENUM.HMAC_SHA1;

  verify(args: VerifyArgs): VerifyResult {
    return verifyStandardHmacWebhook(args, { algorithm: 'sha1', encoding: 'hex', prefix: 'sha1=' });
  }
}
