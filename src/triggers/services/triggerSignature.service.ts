import { Injectable, InternalServerErrorException } from '@nestjs/common';
import { SignatureStrategyENUM } from '@kineticflux/shared-dto';
import { AdpSharedSecretStrategy } from '../strategies/adpSharedSecret.strategy.js';
import { ApiKeyStrategy } from '../strategies/apiKey.strategy.js';
import { HmacSha256Strategy } from '../strategies/hmacSha256.strategy.js';
import { NoneStrategy } from '../strategies/none.strategy.js';
import { AirtableHmacSha256Strategy } from '../strategies/airtableHmacSha256.strategy.js';
import { MondayJwtStrategy } from '../strategies/mondayJwt.strategy.js';
import type { SignatureStrategy, VerifyArgs, VerifyResult } from '../strategies/signatureStrategy.js';

/**
 * Routes a signature-strategy enum to its concrete verifier. New strategies
 * (Phase 2: ADP, future: Slack, GitHub, Stripe) plug in by registering in
 * the strategies map — no other call site changes.
 */
@Injectable()
export class TriggerSignatureService {
  private readonly byId: ReadonlyMap<SignatureStrategyENUM, SignatureStrategy>;

  constructor(
    private readonly apiKey: ApiKeyStrategy,
    private readonly hmac: HmacSha256Strategy,
    private readonly adp: AdpSharedSecretStrategy,
    private readonly none: NoneStrategy,
    private readonly airtableHmac: AirtableHmacSha256Strategy,
    private readonly mondayJwt: MondayJwtStrategy,
  ) {
    this.byId = new Map<SignatureStrategyENUM, SignatureStrategy>([
      [apiKey.id, apiKey],
      [hmac.id, hmac],
      [adp.id, adp],
      [none.id, none],
      [airtableHmac.id, airtableHmac],
      [mondayJwt.id, mondayJwt],
    ]);
  }

  verify(strategy: SignatureStrategyENUM, args: VerifyArgs): VerifyResult {
    const impl = this.byId.get(strategy);
    if (!impl) {
      throw new InternalServerErrorException(`Unknown signature strategy: ${strategy}`);
    }
    return impl.verify(args);
  }
}
