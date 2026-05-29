import { Injectable } from '@nestjs/common';
import { SignatureStrategyENUM } from '@kineticflux/shared-dto';
import { SignatureStrategy, VerifyArgs, VerifyResult } from './signatureStrategy.js';

/**
 * Explicit "no auth" strategy. Used for trusted-internal-network webhooks
 * (e.g. an internal service that already lives behind mTLS). Off by default
 * — operators must opt in by setting `signatureStrategy: NONE` on the
 * trigger config. Every request is logged as ACCEPTED with `sigHeader: null`.
 */
@Injectable()
export class NoneStrategy implements SignatureStrategy {
  readonly id = SignatureStrategyENUM.NONE;

  verify(_args: VerifyArgs): VerifyResult {
    return { ok: true };
  }
}
