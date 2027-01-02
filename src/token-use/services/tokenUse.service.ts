import { Injectable, Logger, UnprocessableEntityException } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import type { LlmUsageWireDTO } from '@kineticflux/shared-dto';
import type { DroppedLlmUsageWireDTO } from '@kineticflux/shared-dto/runs/runEvent.dto';
import { computeCostMicrosLocal } from '../../cost/compute-cost-micros.js';
import { PricingCacheService } from '../../cost/pricing-cache.service.js';
import { withStorableText } from '../../shared/storableText.js';
import { catalogProviderOf } from '../../token-svc/catalogProvider.js';
import type { UsageRecord } from '../../token-svc/usage/usageRecord.js';
import type { TokenUseRowDTO, TokenUseTotalsDTO } from '../dto/tokenUse.dto.js';
import { TokenUseCounted, TokenUseDay } from '../entities/tokenUse.entity.js';

/** The names of what no single model can be named for. The migration writes them, too. */
export const TIER_VENDOR = 'kf-tier';
export const UNKNOWN = 'unknown';

const MAX_NAME_LENGTH = 200;
const DAY_MS = 86_400_000;
/** Longer than any message is repeated. */
const COUNTED_KEPT_DAYS = 90;
/** A slow database does not hold up an answer longer than this. */
const COUNT_WAIT_MS = 2_000;
export const MAX_ROWS = 20_000;

const COUNTERS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const;
type Counter = (typeof COUNTERS)[number];

/** One reported call. */
export type TokenUse = { vendor: string; model: string } & Record<Counter, string>;

/** Counts come from workers and agents, unchecked. What is no count is 0. */
function countOf(value: unknown): string {
  const n = Number(value ?? 0);
  return Number.isFinite(n) && n > 0 ? String(Math.min(Math.trunc(n), Number.MAX_SAFE_INTEGER)) : '0';
}

function nameOf(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : '';
  return name ? withStorableText(name.slice(0, MAX_NAME_LENGTH)) : UNKNOWN;
}

/** A tier hides its model also from the organization, so the model is not even stored here. */
function useOf(call: { vendor: unknown; model: unknown; tier: unknown; isTier: boolean } & Record<Counter, unknown>): TokenUse {
  const name = call.isTier ? { vendor: TIER_VENDOR, model: nameOf(call.tier) } : { vendor: catalogProviderOf(nameOf(call.vendor)), model: nameOf(call.model) };
  return { ...name, ...(Object.fromEntries(COUNTERS.map((c) => [c, countOf(call[c])])) as Record<Counter, string>) };
}

/**
 * What a step reports. Only Anthropic's client in the worker tells the cache apart, and there the
 * input is without it. For the other vendors cached tokens are part of the input and not named, so
 * nothing is counted twice here either.
 */
export function useOfStep(wire: LlmUsageWireDTO | DroppedLlmUsageWireDTO): TokenUse {
  const { provider, model, providerSource, tierKey, cacheCreationTokens, ...counters } = (wire ?? {}) as Partial<LlmUsageWireDTO>;
  return useOf({
    vendor: provider,
    model,
    tier: tierKey,
    isTier: providerSource === 'KF_TIER',
    inputTokens: counters.inputTokens,
    outputTokens: counters.outputTokens,
    cacheReadTokens: counters.cacheReadTokens,
    cacheWriteTokens: cacheCreationTokens,
  });
}

function useOfRecord({ llm, model, payer, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }: UsageRecord): TokenUse {
  return useOf({ vendor: llm, model, tier: 'tierKey' in payer ? payer.tierKey : undefined, isTier: payer.source === 'KF_TIER', inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens });
}

/** The day in UTC. A time that cannot be read or lies ahead comes from a wrong clock: then it is today. */
function dayOf(at: unknown): string {
  const time = typeof at === 'string' || typeof at === 'number' ? new Date(at).getTime() : NaN;
  const now = Date.now();
  return new Date(time > 0 && time < now + DAY_MS ? time : now).toISOString().slice(0, 10);
}

/**
 * Totals of the tokens that an organization uses, in svc's own database, with and without token-svc.
 *
 * The key and the totals are written by one statement: either both are there or neither, and of two
 * deliveries at once the second waits for the first and then adds nothing.
 */
@Injectable()
export class TokenUseService {
  private readonly log = new Logger(TokenUseService.name);

  constructor(
    @InjectRepository(TokenUseCounted) private readonly counted: Repository<TokenUseCounted>,
    @InjectRepository(TokenUseDay, 'read') private readonly days: Repository<TokenUseDay>,
    private readonly pricing: PricingCacheService,
  ) {}

  /** Rejects when the database is away. The caller then keeps its message and comes again with the same key. */
  async count(organizationId: string, key: string, at: unknown, uses: TokenUse[]): Promise<void> {
    // Speech is measured in seconds and characters.
    const withTokens = uses.filter((use) => COUNTERS.some((c) => use[c] !== '0'));
    if (withTokens.length === 0) return;
    await this.counted.query(
      `WITH "new" AS (
         INSERT INTO "token_use_counted" ("key") VALUES (sha256(convert_to($1::text || ':' || $2::text, 'UTF8'))) ON CONFLICT DO NOTHING RETURNING 1
       )
       INSERT INTO "token_use_days" AS t ("organizationId", "day", "vendor", "model", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "calls")
       SELECT $1::uuid, $3::date, u."vendor", u."model", SUM(u."inputTokens"), SUM(u."outputTokens"), SUM(u."cacheReadTokens"), SUM(u."cacheWriteTokens"), COUNT(*)
         FROM jsonb_to_recordset($4::jsonb) AS u("vendor" text, "model" text, "inputTokens" bigint, "outputTokens" bigint, "cacheReadTokens" bigint, "cacheWriteTokens" bigint)
        WHERE EXISTS (SELECT 1 FROM "new")
        GROUP BY u."vendor", u."model"
        ORDER BY u."vendor", u."model" -- always in this order, or two events could wait for each other
       ON CONFLICT ("organizationId", "day", "vendor", "model") DO UPDATE SET
         "inputTokens" = t."inputTokens" + EXCLUDED."inputTokens",
         "outputTokens" = t."outputTokens" + EXCLUDED."outputTokens",
         "cacheReadTokens" = t."cacheReadTokens" + EXCLUDED."cacheReadTokens",
         "cacheWriteTokens" = t."cacheWriteTokens" + EXCLUDED."cacheWriteTokens",
         "calls" = t."calls" + EXCLUDED."calls"`,
      [organizationId, key, dayOf(at), JSON.stringify(withTokens)],
    );
  }

  /** For a call that svc made itself, whose answer must not fail or wait for this. Never rejects. */
  async countOwnCall(record: UsageRecord): Promise<void> {
    const use = useOfRecord(record);
    const counting = this.count(record.orgId, record.idempotencyKey, record.occurredAt, [use]).catch((err: unknown) =>
      // The line has all that is needed to add it by hand.
      this.log.error(`token use could not be counted org=${record.orgId} key=${record.idempotencyKey} at=${record.occurredAt} ${JSON.stringify(use)}: ${(err as Error).message}`),
    );
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([counting, new Promise((resolve) => (timer = setTimeout(resolve, COUNT_WAIT_MS)))]);
    clearTimeout(timer);
  }

  /** `from` and `to` are days, both included. */
  async read(organizationId: string, from: string, to: string): Promise<{ totals: TokenUseTotalsDTO; rows: TokenUseRowDTO[] }> {
    const found = await this.days.query<Array<Omit<TokenUseRowDTO, 'estimatedCostMicros'>>>(
      `SELECT "day"::text AS "day", "vendor", "model", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "calls"
         FROM "token_use_days" WHERE "organizationId" = $1 AND "day" BETWEEN $2::date AND $3::date
        ORDER BY "day", "vendor", "model" LIMIT $4`,
      [organizationId, from, to, MAX_ROWS + 1],
    );
    if (found.length > MAX_ROWS) throw new UnprocessableEntityException({ code: 'TOKEN_USE_TOO_MUCH', message: 'There is too much to show for this period. Choose a shorter one.' });
    const sum = (c: Counter | 'calls') => found.reduce((total, row) => total + BigInt(row[c]), 0n).toString();
    return {
      totals: { inputTokens: sum('inputTokens'), outputTokens: sum('outputTokens'), cacheReadTokens: sum('cacheReadTokens'), cacheWriteTokens: sum('cacheWriteTokens'), calls: sum('calls') },
      rows: found.map((row) => ({ ...row, estimatedCostMicros: this.estimate(row) })),
    };
  }

  /** At today's prices. Null when svc has none for the model. */
  private estimate({ vendor, model, ...row }: Omit<TokenUseRowDTO, 'estimatedCostMicros'>): string | null {
    const price = vendor === TIER_VENDOR ? null : this.pricing.lookup(model);
    if (!price) return null;
    return computeCostMicrosLocal(price, {
      provider: vendor,
      model,
      inputTokens: Number(row.inputTokens),
      outputTokens: Number(row.outputTokens),
      cacheReadTokens: Number(row.cacheReadTokens),
      cacheCreationTokens: Number(row.cacheWriteTokens),
    }).toString();
  }

  /** On every server: the second finds nothing left to delete. */
  @Cron(CronExpression.EVERY_DAY_AT_4AM)
  async forgetCounted(): Promise<void> {
    try {
      await this.counted.query(`DELETE FROM "token_use_counted" WHERE "countedAt" < now() - $1 * interval '1 day'`, [COUNTED_KEPT_DAYS]);
    } catch (err) {
      this.log.warn(`old keys of counted token use could not be deleted, tried again tomorrow: ${(err as Error).message}`);
    }
  }
}
