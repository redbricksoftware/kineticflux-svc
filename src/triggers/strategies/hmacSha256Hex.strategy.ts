import { Injectable } from '@nestjs/common';
import { SignatureStrategyENUM } from '@kineticflux/shared-dto';
import { SignatureStrategy, VerifyArgs, VerifyResult } from './signatureStrategy.js';
import { verifyStandardHmacWebhook } from './hmacVerify.util.js';

/**
 * Generic HMAC-SHA256 verifier, raw lowercase hex digest, no prefix (e.g. Linear).
 */
@Injectable()
export class HmacSha256HexStrategy implements SignatureStrategy {
  readonly id = SignatureStrategyENUM.HMAC_SHA256_HEX;

  verify(args: VerifyArgs): VerifyResult {
    return verifyStandardHmacWebhook(args, { algorithm: 'sha256', encoding: 'hex', prefix: '' });
  }
}
