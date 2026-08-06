/**
 * The single source of truth for Assist usage-event idempotency keys.
 *
 * The sibling of `src/token-svc/usageIdempotencyKey.ts`, which owns the same
 * concern for FLOW-RUN usage. That module cannot serve these: its grammar is
 * `<flowRunId>:<vertexId>:<eventSeq>[:<recordIndex>|:aggregate]`, and an Assist
 * turn has no run, no vertex and no event seq. Two modules, two key spaces, one
 * rule each — never hand-roll a key at a call site.
 *
 * ── Why this exists (precedent, not tidiness) ─────────────────────────────
 * Before ROULETTE-2B-FU(a) the flow-run paths each hand-rolled their own
 * template literal, the multi-record shapes drifted, and a trace written under
 * a non-matching key became invisible to token-svc's dedup — so replaying it
 * billed the same tokens twice. Assist arrived at the identical setup: several
 * call sites, several hand-rolled keys, no shared definition. Centralising the
 * derivation is what stops the next site from inventing a shape that collides
 * with (or silently fails to match) an existing one.
 *
 * ── The contract every key here honours ───────────────────────────────────
 * token-svc dedups on `(orgId, idempotencyKey)`. A key must therefore be:
 *   1. ONE value per unit of billable work — stable across retries within that
 *      unit (a validation retry, a re-post), so a double-post cannot
 *      double-charge; and
 *   2. never reused by a DIFFERENT unit of work in the same org, or the second
 *      event dedups into the first and its spend is silently lost.
 *
 * ── Durable-row keys vs. minted keys ──────────────────────────────────────
 * Where the work produces a durable row, that row's PK IS the key: it survives
 * a process restart, so a replay reproduces it exactly. Where the surface
 * persists nothing (the popover), the key is minted once at the start of the
 * request and shared by every attempt inside it. A minted key cannot survive a
 * crash — but neither can the request, so there is nothing to replay.
 *
 * ── KNOWN HAZARD, deliberately not fixed here ─────────────────────────────
 * Two of these shapes are bare UUIDs in a single flat key space per org. They
 * cannot collide today (an `assist_messages` PK and a per-request uuidv7 are
 * drawn from disjoint populations in practice), but nothing STRUCTURALLY
 * prevents it the way a per-site prefix would. Namespacing them would change
 * the emitted values, which would orphan every key already written to
 * token-svc's ledger — a migration, not a refactor. Tracked as a follow-up;
 * see the byte-identical assertions in `assistUsageIdempotencyKey.spec.ts`,
 * which exist precisely so this module can never quietly start emitting
 * different values.
 *
 * ── The two platform-cost-center sites ────────────────────────────────────
 * The pro-service quote draft and the community-template LLM screen landed with
 * ASSIST-PLATFORM-COST-CENTER (ruling #19) and are represented below. Both are
 * PREFIXED, unlike the two bare-UUID shapes above: they are new key spaces with
 * nothing yet written against them, so namespacing them costs nothing here,
 * whereas retrofitting it onto the existing shapes would orphan live ledger
 * rows. New shapes get the prefix; that is the direction this module moves in.
 */

/**
 * A panel or org Assist turn, keyed by the assistant message it produced.
 *
 * The durable PK of the row this spend created, so a replay of the same turn
 * can never double-charge. Compaction usage folds into this same event (its
 * counters are seeded into the turn totals before the dispatch loop), so it
 * deliberately has NO key of its own.
 */
export function assistTurnUsageKey(assistantMessageId: string): string {
  return assistantMessageId;
}

/**
 * Org-conversation title generation, keyed by the conversation.
 *
 * The one PREFIXED shape, and it has to be: the title call runs concurrently
 * with the turn on a separate provider request, so it belongs to no assistant
 * message row. The conversation id keys it instead — titling fires once per
 * conversation, so that is exactly one key per unit of work. The prefix is what
 * stops it colliding with any other event that might key on a conversation id.
 */
export function assistTitleUsageKey(conversationId: string): string {
  return `assist-title:${conversationId}`;
}

/**
 * One component-assist popover request, keyed by its minted message id.
 *
 * Not a durable row id — the popover persists nothing — but it is minted once
 * per request and shared by BOTH validation attempts, which is what the key has
 * to be: one value per unit of work, stable for as long as that work lasts.
 */
export function componentAssistUsageKey(messageId: string): string {
  return messageId;
}

/**
 * One pro-service quote draft, keyed by the request that asked for it.
 *
 * The preview endpoint persists no draft row — the quote the user eventually
 * submits is a separate, later write — so there is no durable id to key on. The
 * request id is minted once per HTTP request and is therefore exactly one value
 * per unit of billable work, on the popover's precedent: a crash loses the
 * request too, so there is nothing left to replay.
 *
 * NOT keyed on `flowId`. A user may legitimately preview a quote for the same
 * flow more than once (they edited the flow, or re-opened the dialog), and each
 * preview is a separate LLM call that really was paid for. Keying on the flow
 * would dedup the second one into the first and silently lose its spend.
 */
export function proServiceQuoteUsageKey(requestId: string): string {
  return `pro-service-quote:${requestId}`;
}

/**
 * One community-template LLM moderation screen, keyed by the screening pass.
 *
 * `screenId` is minted per `CommunityTemplateLlmScreen.screen()` call rather
 * than derived from the template, because a template is screened MORE THAN ONCE
 * over its life: on first publish, again on a pending update, and again after a
 * stale-SCANNING reconcile hands it back to the pipeline. Every one of those is
 * a real provider call that was really paid for, so keying on `templateId`
 * would dedup all later passes into the first and under-record the cost of
 * exactly the templates that needed the most moderation.
 */
export function communityTemplateScreenUsageKey(screenId: string): string {
  return `community-template-screen:${screenId}`;
}
