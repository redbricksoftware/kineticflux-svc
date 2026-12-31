import { Injectable } from '@nestjs/common';
import { SignatureStrategyENUM } from '@kineticflux/shared-dto';
import { constantTimeStringEqual } from '@kineticflux/shared-dto/crypto';
import { SignatureStrategy, VerifyArgs, VerifyResult, hasNoUsableSecret } from './signatureStrategy.js';

/**
 * Bearer-token style auth: the trigger's stored secret is sent verbatim in
 * the configured header (default `X-Api-Key`) and constant-time compared.
 * No body signing, no timestamp replay window — for callers that just need
 * a shared secret and don't want to compute HMAC.
 *
 * Trade-off vs HMAC_SHA256: any handler that logs request headers leaks the
 * key; HMAC keeps the secret off the wire entirely. Pick HMAC when the
 * sender supports it; pick API_KEY when integration speed matters more.
 */
@Injectable()
export class ApiKeyStrategy implements SignatureStrategy {
  readonly id = SignatureStrategyENUM.API_KEY;

  verify(args: VerifyArgs): VerifyResult {
    // INFO-1: an empty/whitespace-only secret is a misconfiguration, never a
    // credential — reject structurally before any compare. See
    // `hasNoUsableSecret`.
    if (hasNoUsableSecret(args)) return { ok: false, reason: 'SIGNATURE_INVALID' };

    const presented = args.headers[args.signatureHeader.toLowerCase()];
    if (!presented) return { ok: false, reason: 'SIGNATURE_INVALID' };
    return constantTimeStringEqual(args.secret, presented) ? { ok: true } : { ok: false, reason: 'SIGNATURE_INVALID' };
  }
}
