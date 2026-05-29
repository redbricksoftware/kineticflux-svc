import { Injectable } from '@nestjs/common';
import { SignatureStrategyENUM } from '@kineticflux/shared-dto';
import { constantTimeStringEqual, verifyHmacSignature } from '@kineticflux/runner';
import { SignatureStrategy, VerifyArgs, VerifyResult } from './signatureStrategy.js';

/**
 * Phase-1 stub for the ADP signature scheme. Phase 2 will iterate on this
 * (verify against ADP's actual production headers, support `Date` header
 * replay protection, etc.).
 *
 * Phase-1 behavior — accept ONE of two paths:
 *   1. `Authorization: Bearer <token>` matches the SecretRef plaintext
 *      (constant-time compare). ADP's basic mode.
 *   2. `X-Adp-Signature: sha256=<hex>` HMAC-verifies against the body.
 *      Forward-compatible with langflow's outbound HMAC shape.
 *
 * No timestamp / replay check yet — ADP's public docs don't carry one and
 * Phase 1 keeps the surface tight. Phase 2 may opt in via the trigger
 * config's `timestampHeader` (already plumbed end-to-end).
 */
@Injectable()
export class AdpSharedSecretStrategy implements SignatureStrategy {
  readonly id = SignatureStrategyENUM.ADP_SHARED_SECRET;

  verify(args: VerifyArgs): VerifyResult {
    const auth = args.headers['authorization'] ?? '';
    if (auth.toLowerCase().startsWith('bearer ')) {
      const token = auth.slice('bearer '.length).trim();
      if (constantTimeStringEqual(args.secret, token)) {
        return { ok: true };
      }
      return { ok: false, reason: 'SIGNATURE_INVALID' };
    }

    const sig = args.headers[args.signatureHeader.toLowerCase()];
    if (!sig) return { ok: false, reason: 'SIGNATURE_INVALID' };
    const ok = verifyHmacSignature({
      secret: args.secret,
      body: args.rawBody,
      header: sig,
    });
    return ok ? { ok: true } : { ok: false, reason: 'SIGNATURE_INVALID' };
  }
}
