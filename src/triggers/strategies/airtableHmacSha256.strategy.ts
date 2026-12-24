import { Injectable } from '@nestjs/common';
import { SignatureStrategyENUM } from '@kineticflux/shared-dto';
import { SignatureStrategy, VerifyArgs, VerifyResult } from './signatureStrategy.js';
import { verifyStandardHmacWebhook } from './hmacVerify.util.js';

/**
 * Airtable webhook signature strategy (`X-Airtable-Content-MAC: hmac-sha256=<hex>`).
 * Base64-decodes Airtable's `macSecretBase64` before computing the HMAC; no timestamp header.
 */
@Injectable()
export class AirtableHmacSha256Strategy implements SignatureStrategy {
  readonly id = SignatureStrategyENUM.AIRTABLE_HMAC_SHA256;

  verify(args: VerifyArgs): VerifyResult {
    return verifyStandardHmacWebhook(args, {
      algorithm: 'sha256',
      encoding: 'hex',
      prefix: 'hmac-sha256=',
      decodeBase64Secret: true,
      checkTimestampHeader: false,
    });
  }
}
