import { metrics, ValueType } from '@opentelemetry/api';

const meter = metrics.getMeter('kf-svc');

export const KFMetrics = {
  runEnqueued: meter.createCounter('kf.run.enqueued_total', {
    description: 'Total runs enqueued',
  }),
  runTerminal: meter.createCounter('kf.run.terminal_total', {
    description: 'Total runs reaching terminal status',
  }),
  queueDepth: meter.createObservableGauge('kf.queue.depth', {
    description: 'Current queue depth (waiting + delayed)',
  }),
  webhookDelivery: meter.createCounter('kf.webhook_delivery.total', {
    description: 'Outbound webhook delivery attempts',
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
  // abuse-prevention layer (vs the per-trigger functional layer): it fails CLOSED
  // (429) on a Redis error rather than degrading. Both counters are alertable.
  webhookIpRlExceeded: meter.createCounter('kf.webhook_rate_limit.ip_exceeded_total', {
    description: 'Webhook ingress requests rejected (429) for exceeding the per-source-IP cap',
  }),
  webhookIpRlRedisError: meter.createCounter('kf.webhook_rate_limit.ip_redis_error_total', {
    description: 'Webhook per-IP rate-limit Redis errors (fail-closed → 429); a sustained rate means Redis is down for the ingress guard',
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
  // SVC-DIAG-16: auto-diagnosis gates on the org having flux credits but its usage
  // post is ALWAYS providerSource=BYO, which by definition means "cost recorded,
  // flux credits waived". For an org on the PLATFORM key that is exactly backwards:
  // the platform funded the call and recovers nothing. These two counters are the
  // standing measure of that leak — a KNOWN, quantified gap, not an incident.
  //
  // Both are needed: the cost sum is the money, but it silently under-reports a
  // diagnosis whose model is not in the pricing catalog (cost null), which the
  // occurrence counter still catches. Alert on either rising.
  //
  // Closing the leak requires a token-svc change (see DiagnosisJobService.recordUsage);
  // until then these are the numbers a true-up would be reconciled against.
  diagnosisUnbilledPlatformSpend: meter.createCounter('kf.flow_diagnosis.unbilled_platform_spend_total', {
    description: 'Auto-diagnoses funded by the platform Assist key whose cost was never charged back to the org',
  }),
  diagnosisUnbilledPlatformCostMicroUsd: meter.createCounter('kf.flow_diagnosis.unbilled_platform_cost_micro_usd_total', {
    description: 'Unrecovered platform-funded auto-diagnosis spend, in micro-USD (integer; 1e-6 USD)',
    valueType: ValueType.INT,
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
  // The tool-name reservation write is best-effort on a read path. A sustained
  // non-zero rate means names are NOT being frozen, so the de-dup suffixes can
  // still reshuffle under MCP clients — the exact failure reservations exist
  // to prevent.
  mcpToolNameReservationFailed: meter.createCounter('kf.mcp_tool_name.reservation_failed_total', {
    description: 'Failed writes of an auto-assigned MCP tool-name reservation',
  }),
};
