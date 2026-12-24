import { Injectable } from '@nestjs/common';
import { SignatureStrategyENUM } from '@kineticflux/shared-dto';
import { SignatureStrategy, VerifyArgs, VerifyResult } from './signatureStrategy.js';
import { verifyStandardHmacWebhook } from './hmacVerify.util.js';

/**
 * Generic HMAC-SHA256 verifier, hex-encoded, `sha256=` prefix.
 * Signs `${timestamp}.${rawBody}` when `timestampHeader` is configured, else `rawBody`.
 */
@Injectable()
export class HmacSha256Strategy implements SignatureStrategy {
  readonly id = SignatureStrategyENUM.HMAC_SHA256;

  verify(args: VerifyArgs): VerifyResult {
    return verifyStandardHmacWebhook(args, { algorithm: 'sha256', encoding: 'hex', prefix: 'sha256=' });
  }
}
