/**
 * Redis-stream key/group constants for the run-events pipeline.
 *
 * Extracted from runEventsConsumer.service.ts to break the
 * runEventsConsumer.service ↔ stepTraceFlush.service import cycle:
 * stepTraceFlush needs RUN_EVENTS_STREAM_KEY, and runEventsConsumer needs
 * StepTraceFlushService (a DI provider). Under native ESM that cycle caused a
 * module-eval TDZ ("Cannot access 'StepTraceFlushService' before
 * initialization"). Both now import these from this leaf module.
 *
 * runEventsConsumer.service.ts re-exports these names, so existing importers
 * that pull them from there keep working.
 */

/**
 * Shared Redis Stream key — must match the runner's `RUN_EVENTS_STREAM_KEY`
 * (Option A migration step 1, spec §4).
 *
 * Override via `RUN_EVENTS_STREAM_KEY` env var for isolated test environments
 * where a local dev server shares the same Redis instance.
 */
export const RUN_EVENTS_STREAM_KEY = process.env.RUN_EVENTS_STREAM_KEY ?? 'kf:run-events';

/** Persistence consumer group for the FlowRunVertexResult writer pipeline. */
export const RUN_EVENTS_CONSUMER_GROUP = process.env.RUN_EVENTS_CONSUMER_GROUP ?? 'vertex-results-persistence';

/**
 * Dead-letter stream for entries that fail upsert 3 times in a row. The reaper
 * writes the original entry payload here and ACKs the original to release it
 * from the pending list.
 */
export const RUN_EVENTS_DLQ_STREAM_KEY = process.env.RUN_EVENTS_DLQ_STREAM_KEY ?? 'kf:run-events:dlq';
