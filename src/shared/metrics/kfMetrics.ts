import { metrics, ValueType } from '@opentelemetry/api';

const meter = metrics.getMeter('kf-svc');

export const KFMetrics = {
  runEnqueued: meter.createCounter('kf.run.enqueued_total', {
    description: 'Total runs enqueued',
  }),
  agentSecretsRefused: meter.createCounter('kf.agent_secrets.refused_total', {
    description: 'Requests of on-prem agents for secrets that were refused, by code',
  }),
  runTerminal: meter.createCounter('kf.run.terminal_total', {
    description: 'Total runs reaching terminal status',
  }),
  queueDepth: meter.createObservableGauge('kf.queue.depth', {
    description: 'Current queue depth (waiting + delayed)',
  }),
  reaperUp: meter.createObservableGauge('kf.reaper.up', {
    description: 'Whether a run reaper is alive (1) or not (0). Without one the runs of lost workers stay RUNNING',
  }),
  partitionArchivalUp: meter.createObservableGauge('kf.partition_archival.up', {
    description: 'Whether the archiving of old partitions runs (1) or not (0)',
  }),
  partitionsOverdue: meter.createObservableGauge('kf.partitions.overdue', {
    description: 'Old partitions that the archiving should have removed weeks ago',
  }),
  unsentUsage: meter.createObservableGauge('kf.usage.unsent', {
    description: 'Usage of the assistant and of the diagnosis that token-svc has not taken yet, by vendor and model',
  }),
  stepTraceBucketUp: meter.createObservableGauge('kf.step_trace.bucket_up', {
    description: 'Whether the bucket of the platform takes the step traces of this server (1) or not (0)',
  }),
  stepTracesWaiting: meter.createObservableGauge('kf.step_trace.waiting', {
    description: 'Step traces that this server has yet to store',
  }),
  webhookDelivery: meter.createCounter('kf.webhook_delivery.total', {
    description: 'Outbound webhook delivery attempts',
  }),
  // Per-host outbound-webhook circuit breaker (RES-SVC-11r). Counts TRIP
  // TRANSITIONS — one per host per cooldown, claimed with SET NX across all
  // replicas — not deferred jobs, so the rate reads as "how many receivers went
  // dark", which is the operator question. A re-trip after a failed half-open
  // probe is a new transition and counts again.
  //
  // `host` is customer-authored, so this label's cardinality is technically
  // unbounded; in practice it is bounded by hosts that actually fail 10 times in
  // a 10-minute window, which is small and is exactly the set worth naming.
  webhookCbTripped: meter.createCounter('kf.webhook.cb_tripped_total', {
    description: 'Outbound-webhook circuit breaker trip transitions, labelled by receiver host',
  }),
  requestBodiesRefused: meter.createCounter('kf.http.request_bodies_refused_total', {
    description: 'Request bodies refused before any guard, by reason (too_large, too_slow, no_room, too_many)',
  }),
  sseConnections: meter.createUpDownCounter('kf.sse.active_connections', {
    description: 'Active SSE connections',
  }),
  // Incremented every time the webhook-ingress rate-limit guard's Redis path
  // throws and it falls back to the in-process per-replica counter. A sustained
  // non-zero rate means Redis is unavailable to the ingress guards and the
  // cluster-global cap has degraded to a per-replica one — alert on it.
  webhookRlFailOpen: meter.createCounter('kf.webhook_rate_limit.redis_failopen_total', {
    description: 'Webhook rate-limit guard Redis failures that fell back to the in-process counter',
  }),
  // Per-source-IP webhook ingress cap (svc-flows-runs-4). The IP layer is the
  // coarse abuse-prevention layer (vs the per-trigger functional layer). This
  // fires whenever the per-IP cap is exceeded, whether the count came from Redis
  // or, during a Redis outage, from the in-process per-replica fallback counter.
  webhookIpRlExceeded: meter.createCounter('kf.webhook_rate_limit.ip_exceeded_total', {
    description: 'Webhook ingress requests rejected (429) for exceeding the per-source-IP cap',
  }),
  // Per-source-IP layer Redis errors. Since webhookratel-1-1 the IP layer degrades
  // to a coarse in-process per-replica counter on a Redis error (it no longer
  // fails closed → 429; a Redis blip must never hard-outage webhooks), so this is
  // the per-IP sibling of `webhookRlFailOpen`: a sustained rate means Redis is
  // down for the ingress guard and the per-IP cap has degraded to per-replica.
  webhookIpRlRedisError: meter.createCounter('kf.webhook_rate_limit.ip_redis_error_total', {
    description: 'Webhook per-IP rate-limit Redis errors that fell back to the in-process per-replica counter; a sustained rate means Redis is down for the ingress guard',
  }),
  // Per-trigger functional cap (svc-flows-runs-12). Sibling of webhookIpRlExceeded
  // for the per-trigger layer (webhookratel-1-5): fires whenever the per-trigger
  // cap is exceeded, whether the count came from Redis or the in-process fallback.
  webhookTriggerRlExceeded: meter.createCounter('kf.webhook_rate_limit.trigger_exceeded_total', {
    description: 'Webhook ingress requests rejected (429) for exceeding the per-trigger cap',
  }),
  // Cross-vendor inbound-webhook replay guard (MED-3). `suppressed` counts
  // signature-verified deliveries whose identity was already seen inside the
  // guard's TTL — i.e. duplicate executions that did NOT happen. A sustained
  // non-zero rate on one trigger is either a sender retrying hard or a genuine
  // replay; both are worth a look.
  webhookReplaySuppressed: meter.createCounter('kf.webhook_replay.suppressed_total', {
    description: 'Signature-verified webhook deliveries suppressed as replays of an already-seen delivery identity',
  }),
  // The guard fails OPEN on a Redis error (see WebhookReplayGuardService).
  // A sustained rate means the extended replay window is gone and only the
  // 5-minute database dedup claim remains — alert on it.
  webhookReplayDegraded: meter.createCounter('kf.webhook_replay.degraded_total', {
    description: 'Webhook replay-guard Redis failures that degraded to the database dedup claim alone',
  }),
  // Single-flight lease over connector-credential materialisation. `contended`
  // counts resolves that had to WAIT for another resolve of the same instance —
  // each one is a concurrent OAuth refresh that did NOT double-spend a
  // single-use refresh token.
  connectorRefreshLeaseContended: meter.createCounter('kf.connector_refresh_lease.contended_total', {
    description: 'Connector-credential resolves that waited for a concurrent resolve of the same instance to finish',
  }),
  // The lease fails OPEN (see ConnectorRefreshLeaseService): a Redis error, or a
  // holder outlasting the wait budget, resolves lock-free. A sustained rate means
  // concurrent refreshes are once again possible — alert on it.
  connectorRefreshLeaseDegraded: meter.createCounter('kf.connector_refresh_lease.degraded_total', {
    description: 'Connector-credential resolves that proceeded without the single-flight lease (Redis error or exhausted wait budget)',
  }),
  // Per-source-IP cap on the run-status polling endpoint (svc-35-F4). Same
  // fail-CLOSED semantics as the inbound webhook IP layer: an unauthenticated
  // caller doing a DB/Vault work-amplification attack is stopped here before
  // WebhookPollApiKeyGuard runs.
  webhookPollIpRlExceeded: meter.createCounter('kf.webhook_poll_rate_limit.ip_exceeded_total', {
    description: 'Webhook-poll requests rejected (429) for exceeding the per-source-IP cap before auth',
  }),
  webhookPollIpRlRedisError: meter.createCounter('kf.webhook_poll_rate_limit.ip_redis_error_total', {
    description: 'Webhook-poll per-IP rate-limit Redis errors (fail-closed → 429)',
  }),
  // Auto-diagnoses funded by the PLATFORM Assist key. These began life (SVC-DIAG-16)
  // as `unbilled_platform_*`, measuring a real credit leak: every diagnosis posted
  // providerSource=BYO ("cost recorded, credits waived"), so platform-funded calls
  // recovered nothing while the org was still gated on credits it never spent. R1
  // closed that — the platform branch now posts providerSource=PLATFORM and token-svc
  // charges credits from the actual cost — so the counters were RENAMED rather than
  // deleted: the volume and the money are still worth watching (platform-key spend is
  // cash the platform fronts), they just no longer measure a loss. A rise is a cost
  // signal, not an incident; alerts written against the old `unbilled_*` names must be
  // repointed, and any that treated non-zero as a defect should be retired outright.
  //
  // Both are needed: the cost sum is the money, but it silently under-reports a
  // diagnosis whose model is not in the pricing catalog (cost null), which the
  // occurrence counter still catches.
  //
  // The amounts are svc's OWN CostCalculatorService estimate, recorded at post time.
  // token-svc prices the authoritative charge from its own catalog, so these are a
  // leading indicator, never the billing record.
  diagnosisBilledPlatformSpend: meter.createCounter('kf.flow_diagnosis.billed_platform_spend_total', {
    description: 'Auto-diagnoses funded by the platform Assist key and charged back to the org as providerSource=PLATFORM',
  }),
  diagnosisBilledPlatformCostMicroUsd: meter.createCounter('kf.flow_diagnosis.billed_platform_cost_micro_usd_total', {
    description: "Platform-funded auto-diagnosis spend charged back to orgs, in micro-USD (integer; 1e-6 USD); svc's own cost estimate",
    valueType: ValueType.INT,
  }),
  // A diagnosis whose LLM call SUCCEEDED — real provider tokens spent — but whose
  // COMPLETED write found the row already terminal, because the boot orphan sweep
  // force-failed it to ORPHANED while the call was in flight. The result is thrown
  // away; the spend is metered anyway (see `diagnosisJob.service` step 5), so this
  // is deliberately NOT a sibling of `assistUsagePostFailed` — nothing is missing
  // from the ledger. What it counts is the org's side of that trade: a diagnosis
  // that was paid for and will never be seen.
  //
  // Reaching it takes a job that outlived DIAGNOSIS_ORPHAN_STALE_MS (10m, versus a
  // 120s LLM ceiling) AND an svc boot in that window, so a sustained non-zero rate
  // is a real signal: jobs are stalling far past their bound, or the stale
  // threshold has been tuned below what a legitimate diagnosis can take.
  // `source` says which key funded the discarded call.
  diagnosisResultDiscardedAfterSpend: meter.createCounter('kf.flow_diagnosis.result_discarded_after_spend_total', {
    description: 'Auto-diagnoses whose result the orphan sweep discarded after the LLM spend had already happened; the spend is still metered',
  }),
  // An Assist LLM call whose usage POST to token-svc failed. Every non-zero
  // increment is spend that happened and was NOT billed: the org consumed real
  // provider tokens (and, on a platform-funded turn, real platform cash) with no
  // usage_event to charge it against, and there is no automatic retry — the post
  // is fire-and-forget by design so a token-svc blip can never break a live turn.
  // `event` says which call site (assist_turn | assist_title | component_assist)
  // and `source` which key funded it, so a spike on source=platform is a revenue
  // leak while the same spike on source=org is only a lost cost record.
  assistUsagePostFailed: meter.createCounter('kf.assist.usage_post_failed_total', {
    description: 'Assist LLM usage posts to token-svc that failed — spend that happened but was not billed',
  }),
  // A credit hold that token-svc found ALREADY EXPIRED when the usage POST that
  // named it tried to settle it (TOK-BUG-012, surfaced to svc by token-svc
  // `4b3e49f`). Unlike the counter above, nothing was lost from the ledger: the
  // charge landed and the PLATFORM arm priced it from actual cost, not from the
  // hold. What was lost is the CAP — the reaper handed this run's capacity back
  // mid-work and it may already have been re-reserved, so the charge that just
  // landed can put the org over its allotment.
  //
  // The local heartbeat catches the same condition when it can (and those cases
  // never reach here: the holder drops the id instead of naming it), so a
  // non-zero rate here is specifically the gap the heartbeat CANNOT see — a hold
  // reaped between its last five-minute tick and the POST. Sustained non-zero
  // means the heartbeat interval is too slack for token-svc's max-hold TTL, or
  // token-svc was unreachable long enough for holds to lapse under it.
  // `site` says which settle path observed it.
  creditHoldExpiredAtSettle: meter.createCounter('kf.credit.hold_expired_at_settle_total', {
    description: 'Credit holds token-svc reported as already expired when the usage POST settled them — the charge landed but may be over-cap',
  }),
  // FLOWIO-TYPES-FU (f): a flow whose PUBLISHED interface was valid when it was
  // saved but no longer derives to a schema — a field `type` that fell out of
  // the I/O vocabulary, an ENUM with no values. Nothing re-validates rows at
  // rest, so these flows go dark on their own: the scheduler stops firing them
  // and their MCP tool disappears, each with only a log line. The `surface`
  // attribute says which use site noticed (`schedule_poll` | `mcp_toolset`).
  // Any sustained non-zero rate is a real outage for those flows — alert on it
  // and reconcile against GET /platform/flow-interface-health, which lists them.
  flowInterfaceUnderivable: meter.createCounter('kf.flow_interface.underivable_total', {
    description: 'Uses of a published flow interface that could not be derived to a schema, by surface',
  }),
  // Polls that did not touch the customer's queue because no run could be started
  // (RUN-BUG-021). `reason` is a fixed set: FLOW_DISABLED, OVER_BUDGET, … A
  // sustained BUDGET_CHECK_UNAVAILABLE means every queue trigger is waiting.
  triggerPollBlocked: meter.createCounter('kf.trigger_poll.blocked_total', {
    description: 'Queue-trigger polls skipped because the flow may not start runs, by reason',
  }),
  // The tool-name reservation write is best-effort on a read path. A sustained
  // non-zero rate means names are NOT being frozen, so the de-dup suffixes can
  // still reshuffle under MCP clients — the exact failure reservations exist
  // to prevent.
  mcpToolNameReservationFailed: meter.createCounter('kf.mcp_tool_name.reservation_failed_total', {
    description: 'Failed writes of an auto-assigned MCP tool-name reservation',
  }),
  // SVC-SEC-054 — every BudgetGate call that could not reach a verdict from
  // token-svc and therefore ALLOWED the work through.
  //
  // Since ruling #18 (2026-08-03) fail-open is no longer the universal posture:
  // this counter is now the MID-WORK half of the split (plus settlement), and
  // its fail-closed sibling below is the admission half. The two are separate
  // instruments rather than one counter with a posture label because they are
  // different operational events with different owners and different urgency —
  // see `budgetGateFailClosed`.
  //
  // Attributes (all bounded — never put orgId here, it is unbounded):
  //  - `op`    — which token-svc call degraded: credit_check | credit_reserve |
  //              credit_peg | credit_extend | credit_consume | credit_release.
  //  - `gate`  — `enforcement` (credit_check / credit_reserve / credit_peg: a
  //              spend cutoff, credit-exhaustion block or SUSPENDED-billing
  //              block did NOT run) vs `settlement` (extend/consume/release: a
  //              hold was mis-accounted, money is not at risk in the same way) vs
  //              `no_limits` (a start that was let through because the last known
  //              state of the organization has no credit limits: nothing was skipped).
  //  - `reason`— `timeout` (the 2s BUDGET_CHECK_TIMEOUT_MS won the race) vs
  //              `error` (token-svc refused/5xx/network).
  //
  // ALERT on a sustained non-zero rate of `gate="enforcement"`: for as long as
  // it is firing, in-flight runs are spending unmetered and uncapped. A
  // `reason="timeout"` burst points at token-svc latency; `reason="error"` at
  // an outage or a bad deploy. `gate="settlement"` is a lower-urgency
  // accounting-drift signal.
  budgetGateFailOpen: meter.createCounter('kf.budget_gate.fail_open_total', {
    description: 'BudgetGate checks that could not reach a token-svc verdict and allowed the work through (fail-open)',
  }),
  // SVC-SEC-054 ruling #18 — the admission half: a BudgetGate check that could
  // not reach a verdict and therefore REFUSED to admit new work.
  //
  // Same `op` / `gate` / `reason` attributes as `budgetGateFailOpen`, so the two
  // are directly comparable and a single degradation event can be read from both
  // sides.
  //
  // WHY A SEPARATE INSTRUMENT rather than a `posture` label on the fail-open
  // counter: these are different incidents. Fail-open means money is leaving
  // ungated. Fail-closed means CUSTOMERS ARE BEING TURNED AWAY — run enqueues
  // and Assist turns are refused — which is the user-visible outage the ruling
  // accepted as the price of enforcement. Alerts, dashboards and pager routing
  // differ, and folding them into one series means every existing fail-open
  // alert silently starts firing on user-facing refusals too.
  //
  // Just as important: this counter is what separates "denied because billing is
  // down" from "denied because the org is genuinely out of credits". The latter
  // is a HEALTHY gate doing its job and is deliberately counted NOWHERE here, so
  // a non-zero rate on this series always means a dependency problem.
  //
  // An organization that is known to have no credit limits is not refused; it is
  // counted on the fail-open counter as `gate="no_limits"`.
  //
  // ALERT on any sustained non-zero rate — it is a direct measure of refused
  // customer work.
  budgetGateFailClosed: meter.createCounter('kf.budget_gate.fail_closed_total', {
    description: 'BudgetGate checks that could not reach a token-svc verdict and refused to admit the work (fail-closed)',
  }),
  // BUG-QA-5 — wall-clock time RunEventsConsumerService spends on ONE stream
  // entry, from parse through ACK.
  //
  // The consumer processes entries STRICTLY SERIALLY, so this is not an ordinary
  // latency series: it is head-of-line blocking time for every event behind the
  // slow one, across every run in the deployment. An entry that took ~80s
  // (unbounded pool-acquire + advisory-lock wait) delayed the terminal status of
  // a run that had already finished, and emitted NOT ONE log line — the stall
  // was only visible as "the UI is wrong", which is why this instrument exists.
  //
  // Watch p99 and max, not the mean; a handful of slow entries is the whole
  // failure mode and averages hide them. Pair with the `slow run-event entry`
  // WARN, which fires per occurrence with the entry id.
  //
  // Attributes (bounded — never add runId/vertexId/orgId, they are unbounded):
  //  - `event_type` — the RunEvent discriminator, or `unknown` when the entry was
  //    unparseable/malformed.
  //  - `outcome`    — `ok` (upserted + ACKed) | `dropped` (ACKed without a DB
  //                   write: malformed, unparseable, or content-category) |
  //                   `failed` (left un-ACKed for the reaper to redeliver).
  runEventEntryDuration: meter.createHistogram('kf.run_events.entry_duration_ms', {
    description: 'Wall-clock time to process one kf:run-events stream entry; the consumer is serial, so this is head-of-line blocking time',
    unit: 'ms',
    valueType: ValueType.INT,
  }),
  // Every cost estimate that fell back to $0 because the modelId is not in
  // PricingCacheService's snapshot (uncatalogued, or the refresh never ran —
  // see pricing-cache.service.ts). Previously silent at every Assist/diagnosis
  // call site, which is exactly how a working turn recorded costUsd=0.000000
  // with nothing to alert on. `site` names the call site (assist_turn,
  // assist_turn_estimate, assist_title, flow_diagnosis_estimate) and `model`
  // the uncatalogued modelId, so a sustained non-zero rate on one model points
  // straight at a stale BOOTSTRAP_PRICING table or a broken catalog refresh.
  costPricingMiss: meter.createCounter('kf.cost.pricing_miss_total', {
    description: 'Cost estimates that fell back to $0 because the modelId is not in the pricing cache — by call site and model',
  }),
  // RW-SVC — a SecretRef the MigrationSweeper has now failed to recover for
  // longer than VAULT_MIGRATION_SWEEP_ABANDON_AFTER_MS (default 60 min, ~12
  // attempts at the 5-minute tick). Incremented ONCE per row per stuck episode,
  // not per attempt, so it counts rows needing a human — not retry volume.
  //
  // These rows are not merely slow: a `loop="rollback"` row is stuck MIGRATING,
  // and every resolve of that secret 503s for as long as it stays there. The
  // sweeper keeps retrying hourly, so a burst that decays on its own was a Vault
  // outage healing itself; a count that stays flat is a row Vault will never
  // recover on its own. `loop` is rollback | destroy — bounded, and the only
  // attribute (secretRefId/orgId are unbounded and stay in the log line).
  // RES-SVC-12r — an /internal/* bootstrap lookup that missed on the read
  // replica and was found on the primary. Every increment is a request that
  // WOULD have returned a spurious 404, which the runner treats as permanent:
  // an abandoned artifact batch or a dropped terminal write for a run that
  // exists. `lookup` names the call site (bounded; ids never go here).
  //
  // A low background rate is the mechanism working. A sustained or rising rate
  // means replica lag now routinely exceeds the runner's write→call turnaround,
  // which is a replica problem to fix, not a fallback to widen.
  internalReplicaLagFallback: meter.createCounter('kf.internal.replica_lag_fallback_total', {
    description: 'Internal-plane bootstrap lookups that missed the read replica and were served from the primary',
  }),
  // RES-SVC-12r — a POST /internal/conversations/append suppressed because its
  // Idempotency-Key had already been recorded. Each one is a DUPLICATED
  // CONVERSATION TURN that did not happen: without it a runner retry after a
  // committed-but-timed-out append doubles a turn in the memory window every
  // later LLM call reads. `outcome` is `replayed` (the original response was
  // returned) or `in_flight` (the first attempt is still running → 409).
  conversationAppendDeduped: meter.createCounter('kf.conversation_append.deduped_total', {
    description: 'Internal conversation appends suppressed as duplicates of an already-seen Idempotency-Key',
  }),
  vaultMigrationSweepRetryBudgetExhausted: meter.createCounter('kf.vault_migration_sweep.retry_budget_exhausted_total', {
    description: 'SecretRefs whose MigrationSweeper recovery exceeded its retry budget and dropped to the slow cadence — each one needs operator attention',
  }),
};
