import { Injectable } from '@nestjs/common';
import { SignatureStrategyENUM } from '@kineticflux/shared-dto';
import { SignatureStrategy, VerifyArgs, VerifyResult } from './signatureStrategy.js';
import { verifyStandardHmacWebhook } from './hmacVerify.util.js';

/**
 * Generic HMAC-SHA256 verifier, base64-encoded, `sha256=` prefix (e.g. Typeform).
 */
@Injectable()
export class HmacSha256Base64Strategy implements SignatureStrategy {
  readonly id = SignatureStrategyENUM.HMAC_SHA256_BASE64;

  verify(args: VerifyArgs): VerifyResult {
    return verifyStandardHmacWebhook(args, { algorithm: 'sha256', encoding: 'base64', prefix: 'sha256=' });
  }
}
