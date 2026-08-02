import { Injectable, Logger } from '@nestjs/common';
import type { CreditEstimateDTO, CreditEstimateRequestDTO } from '@kineticflux/shared-dto/token-svc/creditEstimate.dto';
import { TokenSvcClientService } from './token-svc-client.service.js';
import type { PublicModelDTO } from '../dto/index.js';
import { MICRO_CREDITS_PER_CREDIT, roundDivHalfUp } from '../creditEstimate.js';

/** Nothing to price yields this, never a confident zero. */
const UNPRICEABLE: CreditEstimateDTO = { modelKnown: false, estimatedCreditsMicro: null };

/**
 * FLUX-UX-1 C3 (T7d) — prices a planned LLM call in CREDITS.
 *
 * Replaces the pricing half of the retired cents pre-flight. That arithmetic
 * used to run in the browser, off the public catalog's micro-cents-per-token
 * figures; it moved here because credits are token-svc's unit and the peg is
 * its pricing data, so a browser cannot denominate a charge without being
 * handed the pricing internals it would need to do it.
 *
 * The conversion is NOT re-derived: it goes through the same
 * `creditEstimate.ts` helpers the credit-hold path uses, whose spec is the
 * contract test against token-svc's own formula. That is what keeps the number
 * the user reads and the number they are billed from drifting apart.
 */
@Injectable()
export class CreditEstimateService {
  private readonly log = new Logger(CreditEstimateService.name);

  constructor(private readonly client: TokenSvcClientService) {}

  async estimate(req: CreditEstimateRequestDTO): Promise<CreditEstimateDTO> {
    const price = await this.currentPriceFor(req.llm, req.model);
    if (!price) return UNPRICEABLE;

    // Catalog prices are micro-cents PER TOKEN, so the product is already in
    // micro-cents — no intermediate rounding to whole cents, which on a small
    // estimate would floor an entire call to zero.
    const costMicroCents =
      this.tokens(req.estimate.inputTokens) * BigInt(price.inputMicroCentsPerToken) +
      this.tokens(req.estimate.outputTokens) * BigInt(price.outputMicroCentsPerToken) +
      this.tokens(req.estimate.cacheWriteTokens) * BigInt(price.cacheWriteMicroCentsPerToken) +
      this.tokens(req.estimate.cacheReadTokens) * BigInt(price.cacheReadMicroCentsPerToken);

    const peg = await this.peg();
    // A missing or non-positive peg is a token-svc misconfiguration or outage,
    // never the caller's fault — and never a reason to render "0 credits".
    if (peg === null) return { modelKnown: true, estimatedCreditsMicro: null };

    // Identical to platformCreditsMicroForCostCents(costCents, peg), expanded
    // one factor so the input can stay in micro-cents:
    //   costCents * MICRO_CENTS_PER_CENT === costMicroCents
    return { modelKnown: true, estimatedCreditsMicro: roundDivHalfUp(costMicroCents * MICRO_CREDITS_PER_CREDIT, peg).toString() };
  }

  /** Validated by `@IsNumberString({ no_symbols: true })` upstream; absent means zero. */
  private tokens(raw: string | undefined): bigint {
    return raw ? BigInt(raw) : 0n;
  }

  private async currentPriceFor(llm: string, model: string): Promise<PublicModelDTO['currentPrice']> {
    try {
      const res = await this.client.adminGet<{ items: PublicModelDTO[] }>('/v1/catalog/models', { llm });
      return res.items?.find((m) => m.slug === model)?.currentPrice ?? null;
    } catch (err) {
      this.log.warn(`credit-estimate catalog lookup failed llm=${llm} model=${model} err=${String(err)} — reporting unpriceable`);
      return null;
    }
  }

  private async peg(): Promise<bigint | null> {
    try {
      const { creditValueMicroCents } = await this.client.getCreditPeg();
      if (!/^\d+$/.test(creditValueMicroCents)) return null;
      const peg = BigInt(creditValueMicroCents);
      return peg > 0n ? peg : null;
    } catch (err) {
      this.log.warn(`credit-estimate peg fetch failed err=${String(err)} — reporting unpriceable`);
      return null;
    }
  }
}
