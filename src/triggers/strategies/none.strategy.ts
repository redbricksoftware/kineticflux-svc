import { Injectable, Logger } from '@nestjs/common';
import { SignatureStrategyENUM } from '@kineticflux/shared-dto';
import { SignatureStrategy, VerifyArgs, VerifyResult } from './signatureStrategy.js';

/**
 * Explicit "no auth" strategy. Used for trusted-internal-network webhooks
 * (e.g. an internal service that already lives behind mTLS). Off by default
 * — operators must opt in by setting `signatureStrategy: NONE` on the
 * trigger config. Every request is accepted with `reason: 'NO_SIGNATURE_STRATEGY'`
 * and a WARN log so unsigned acceptance is always observable in the audit trail.
 */
@Injectable()
export class NoneStrategy implements SignatureStrategy {
  readonly id = SignatureStrategyENUM.NONE;

  private readonly logger = new Logger(NoneStrategy.name);

  verify(args: VerifyArgs): VerifyResult {
    this.logger.warn('Accepting webhook without signature verification (NO_SIGNATURE_STRATEGY)', {
      signatureHeader: args.signatureHeader,
      timestampHeader: args.timestampHeader,
    });
    return { ok: true, reason: 'NO_SIGNATURE_STRATEGY' };
  }
}
