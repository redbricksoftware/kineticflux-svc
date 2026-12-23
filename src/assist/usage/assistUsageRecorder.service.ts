import { Injectable, Logger } from '@nestjs/common';
import { ProviderSourceENUM } from '@kineticflux/shared-dto';
import type { AssistProviderENUM } from '@kineticflux/shared-dto';
import type { KeyedUsage } from '../../token-svc/entities/unsent-usage.entity.js';
import { UsageOutboxService } from '../../token-svc/services/usageOutbox.service.js';
import { KFMetrics } from '../../shared/metrics/kfMetrics.js';

/**
 * token-svc's `usage_events.name` label for each Assist call site. One constant
 * per site rather than a single `'assist'`: these are separately-tuneable spends
 * (a turn is the product, a title is 32 output tokens of housekeeping, a popover
 * proposal is a different feature entirely) and collapsing them would make the
 * ledger unable to answer "what did titling cost us this month".
 */
export type AssistUsageEventName =
  /** A panel/org Assist turn — the dispatch loop plus any compaction summary folded into its totals. */
  | 'assist_turn'
  /** Org-conversation title generation (one short `complete` call per lazily-created conversation). */
  | 'assist_title'
  /** The per-component config-proposal popover (`component-assist`). */
  | 'component_assist'
  /**
   * The pro-service quote draft (`pro-service-quote`). Not an Assist *surface* —
   * the user never sees an assistant — but it drafts on the org's resolved Assist
   * config, so a platform-funded org spends the platform key here exactly as it
   * does on a panel turn, and the spend belongs on the same ledger.
   */
  | 'pro_service_quote'
  /**
   * The community-template LLM moderation screen. Like the quote draft, not an
   * Assist *surface* — the publisher never sees an assistant — but it runs on
   * the PLATFORM Assist config (`resolveForPlatform`, SVC-SEC-165) and its spend
   * belongs on the same ledger.
   */
  | 'community_template_screen';

/**
 * For platform-funded calls only (`source === 'platform'`): whether the org on
 * the row is charged for it.
 *
 * - `'CHARGE_ORG'` (default) — `ProviderSourceENUM.PLATFORM`. We fronted the
 *   provider cost on our key and recover it in flux credits, priced from the
 *   actual cost at the credit peg. This is what an Assist turn does: the org
 *   asked for the work and got the product.
 * - `'COST_CENTER'` — `ProviderSourceENUM.PLATFORM_COST_CENTER`. We fronted the
 *   cost and ABSORB it. Reserved for work the org did not ask for, or asked for
 *   in the course of trying to pay us (ASSIST-PLATFORM-COST-CENTER, ruling #19).
 *
 * Irrelevant when the org's or user's own key paid (`source` is `'org'`/`'user'`
 * → `BYO`): they already paid the provider directly, so there is nothing to
 * charge back and nothing to absorb.
 */
export type AssistPlatformBilling = 'CHARGE_ORG' | 'COST_CENTER';

export interface AssistUsageInput {
  organizationId: string;
  eventName: AssistUsageEventName;
  /**
   * Stable per-unit-of-work key, so a retry or a double-post can never
   * double-charge. Use a durable row id where one exists (the assistant message
   * id for a turn) rather than a synthesized value.
   */
  idempotencyKey: string;
  /** Which key actually paid the provider — the whole billing decision. */
  source: 'user' | 'org' | 'platform';
  /**
   * Whether platform-funded spend is recovered from the org or absorbed.
   * Defaults to `'CHARGE_ORG'`, which is the behaviour every site had before the
   * cost center existed — so omitting it can never silently start absorbing
   * revenue. Only `'COST_CENTER'` is a deliberate act.
   */
  platformBilling?: AssistPlatformBilling;
  provider: AssistProviderENUM;
  modelId: string;
  usage: { inputTokens: number; outputTokens: number; cacheCreationTokens: number; cacheReadTokens: number };
  occurredAt: Date;
  /** Every funding source now takes a hold (bryced ruling 2026-08-06), and only while it is still live (see the caller's liveness check). */
  creditReservationId?: string | null;
  /** Numbers and ids. Never text of a conversation: it is stored with the usage. */
  metadata?: Record<string, unknown>;
}

/**
 * Build the `POST /v1/admin/usage` body for one Assist LLM call.
 *
 * Exported (and pure) so `assistUsageBody.contract.spec.ts` can validate the
 * REAL producer's output against the DTO token-svc whitelists, rather than a
 * hand-copied fixture that can drift away from it silently.
 *
 * ── providerSource is the billing decision ────────────────────────────────
 *   - `source === 'platform'`, `platformBilling` default → `PLATFORM`. The
 *     platform's key funded the call, so token-svc records the cost AND consumes
 *     flux credits for it, priced from that actual cost at the credit peg.
 *   - `source === 'platform'`, `platformBilling === 'COST_CENTER'` →
 *     `PLATFORM_COST_CENTER`. Same key, same recorded cost, but the platform
 *     absorbs it and no credits are consumed. See `AssistPlatformBilling`.
 *   - `source === 'org' | 'user'` → `BYO`. The org's (or the user's) own API key
 *     paid the provider directly; credits are waived and only the cost is
 *     recorded. There is nothing to charge back — but a `creditReservationId`
 *     MAY still ride along (bryced ruling 2026-08-06): BYO turns now take a
 *     pre-flight hold against the org's allotment too, so the caller settles
 *     it here the same way a PLATFORM turn does, and it nets to zero because
 *     the BYO charge itself is zero. `platformBilling` is ignored on this arm
 *     by design: a BYO call is already free to the org, so a cost-center site
 *     that happens to resolve an org key needs no special handling and must not
 *     be relabelled as platform spend we absorbed.
 *
 * ── Why `assistant` is deliberately NEVER set ─────────────────────────────
 * shared-dto's `PostAdminUsageDTO.assistant` means "this is the bundled
 * Assistant — waive credits, still record cost", and token-svc checks it FIRST
 * (`usage.service.ts`: `if (creditCtx?.assistant)` → `CreditWaiverReasonENUM.ASSISTANT`),
 * ahead of the providerSource arms and ahead of any tier intent. Setting it
 * would waive exactly the credits the PLATFORM arm exists to consume, silently
 * reverting platform-funded Assist to the unbilled state this work closes.
 * Verified against token-svc `4e32e65`: the field is optional and, when absent,
 * control falls straight through to the BYO/PLATFORM arms. It is not a field we
 * "forgot" — leave it off.
 *
 * ── Why no cost travels on the wire ───────────────────────────────────────
 * token-svc prices the event from its OWN catalog off these token counts; svc's
 * `CostCalculatorService` figure is an independent estimate used for the
 * assist_messages row and for metrics, never as the billing basis. Diagnosis
 * parity (`diagnosisJob.service.ts`).
 *
 * `tierKey` is likewise never set: `TierKeyENUM` is the SWIFT/FOCUS/DEEP routing
 * catalog, and Assist resolves a direct provider key + modelId from its config
 * rather than being tier-routed. Naming a tier would price the call at a rate it
 * was never served through.
 */
export function buildAssistUsageBody(input: AssistUsageInput): KeyedUsage {
  const platformFunded = input.source === 'platform';
  const absorbed = platformFunded && input.platformBilling === 'COST_CENTER';
  const { usage } = input;
  return {
    orgId: input.organizationId,
    name: input.eventName,
    occurredAt: input.occurredAt.toISOString(),
    llm: input.provider.toLowerCase(),
    model: input.modelId,
    inputTokens: String(usage.inputTokens),
    outputTokens: String(usage.outputTokens),
    // token-svc calls the cache-creation counter `cacheWriteTokens` on the wire.
    cacheWriteTokens: String(usage.cacheCreationTokens),
    cacheReadTokens: String(usage.cacheReadTokens),
    idempotencyKey: input.idempotencyKey,
    providerSource: absorbed ? ProviderSourceENUM.PLATFORM_COST_CENTER : platformFunded ? ProviderSourceENUM.PLATFORM : ProviderSourceENUM.BYO,
    // Spread conditionally so a fail-open reserve (null id) sends no key at all
    // rather than an explicit `undefined` — the body must be byte-identical to
    // the hold-less shape whenever there is no hold to name.
    ...(input.creditReservationId ? { creditReservationId: input.creditReservationId } : {}),
    metadata: {
      ...input.metadata,
      // Which key funded the call is a durable fact about the turn, independent
      // of how token-svc billed it (which it records authoritatively on
      // usage_events.provider_source).
      ...(platformFunded ? { assistPlatformKey: true } : {}),
    },
  };
}

/**
 * Meters Assist LLM spend on token-svc.
 *
 * Every Assist call site funnels through here so the billing decision
 * (`providerSource`), the wire shape, and the failure posture live in exactly
 * one place rather than being re-derived at four sites.
 *
 * ── Failure posture: never throw, never lose ──────────────────────────────
 * A metering failure must not break the user's turn: the LLM work has already
 * happened and the reply is already streaming. So nothing here rejects. What
 * token-svc does not take is kept and sent again until it does, see
 * `UsageOutboxService` (D105). `TokenSvcClientService` turns a 4xx into a thrown
 * `HttpException`, so a refusal takes the same way as an outage.
 *
 * The WARN of a failed post carries every field that a replay by hand needs (org,
 * event name, idempotency key, provider/model and all four token counters): if the
 * database was away as well, the log line IS the record.
 */
@Injectable()
export class AssistUsageRecorder {
  private readonly log = new Logger(AssistUsageRecorder.name);

  constructor(private readonly outbox: UsageOutboxService) {}

  /** Resolves when the post is over. For a caller that gives a credit hold back after it. */
  async recordAssistUsage(input: AssistUsageInput): Promise<'posted' | 'waiting' | 'failed'> {
    const { settled } = await this.start(input);
    return settled;
  }

  /** Resolves when the usage is kept, while the post goes on. For a caller whose answer is still to come. */
  async keepAssistUsage(input: AssistUsageInput): Promise<void> {
    await this.start(input);
  }

  private async start(input: AssistUsageInput): Promise<{ settled: Promise<'posted' | 'waiting' | 'failed'> }> {
    const { settled } = await this.outbox.send(buildAssistUsageBody(input));
    return {
      settled: settled.then((result) => {
        if (result.outcome !== 'posted') {
          this.reportFailedPost(input, result.outcome === 'waiting', result.error);
          return result.outcome === 'waiting' ? 'waiting' : 'failed';
        }
        if (result.creditHoldStatus === 'expired') this.reportExpiredHold(input);
        return 'posted';
      }),
    };
  }

  private reportFailedPost(input: AssistUsageInput, kept: boolean, err: unknown): void {
    KFMetrics.assistUsagePostFailed.add(1, { event: input.eventName, source: input.source });
    const { inputTokens, outputTokens, cacheCreationTokens, cacheReadTokens } = input.usage;
    this.log.warn(
      `assist usage post failed org=${input.organizationId} event=${input.eventName} idempotencyKey=${input.idempotencyKey} source=${input.source} llm=${input.provider.toLowerCase()} model=${input.modelId} ` +
        `in=${inputTokens} out=${outputTokens} cacheWrite=${cacheCreationTokens} cacheRead=${cacheReadTokens} occurredAt=${input.occurredAt.toISOString()} ` +
        `— ${kept ? 'it is kept and sent again until token-svc has it' : 'the spend is NOT billed and could not be kept either; replay from these fields'}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  /**
   * token-svc found the hold this post named already reaped (TOK-BUG-012), a
   * verdict it has reported on the usage response since `4b3e49f`. Before that,
   * the only way to see it was a second `/credit/consume` round-trip that
   * double-counted the hold against its own charge for the width of the request
   * — so this is the workaround being retired, not merely a new log line.
   *
   * Deliberately NOT an error and NOT a failed post: the LLM call already
   * happened, the event was recorded, and token-svc's PLATFORM arm priced the
   * credits from the event's own cost rather than from the hold — so the org is
   * billed correctly. What was lost is the netting, and what it tells us is that
   * this org's capacity went back to the pool mid-turn and this charge may put
   * it over cap. There is nothing to undo and nothing to retry; the next gate
   * reads the true balance on its own. So: report it and move on.
   *
   * The caller's own liveness check (`liveCreditHoldId`) already drops a hold
   * the heartbeat PROVED dead, so reaching here means the hold died in the gap
   * the heartbeat cannot see — between its last tick and this POST.
   */
  private reportExpiredHold(input: AssistUsageInput): void {
    KFMetrics.creditHoldExpiredAtSettle.add(1, { site: input.eventName });
    this.log.warn(
      `assist usage post settled against an EXPIRED credit hold org=${input.organizationId} event=${input.eventName} ` +
        `creditReservationId=${input.creditReservationId ?? 'null'} idempotencyKey=${input.idempotencyKey} — token-svc's reaper had already ` +
        `reclaimed it, so the capacity may be re-reserved and this charge may be over-cap. The spend IS billed (credits are priced from actual ` +
        `cost, not from the hold); only the netting was lost, and the next reserve reads a correct balance.`,
    );
  }
}
