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

import { hostname } from 'node:os';
import { requirePosIntEnv } from '../shared/config/requirePosIntEnv.js';

/**
 * Shared Redis Stream key — must match the runner's `RUN_EVENTS_STREAM_KEY`
 * (Option A migration step 1, spec §4).
 *
 * Override via `RUN_EVENTS_STREAM_KEY` env var for isolated test environments
 * where a local dev server shares the same Redis instance.
 */
export const RUN_EVENTS_STREAM_KEY = process.env.RUN_EVENTS_STREAM_KEY ?? 'kf:run-events';

/**
 * The Redis connections of the loops that read the stream (svc-905-03, svc-091-01).
 * Redis answers the commands of one connection in order, so a blocking read holds up
 * everything behind it. Each loop therefore has a connection of its own, and none
 * shares `STREAM_REDIS_CLIENT`, on which nothing may block. The number is fixed for
 * each process: all browser streams together have one loop.
 */
export const RUN_EVENTS_CONSUMER_REDIS_CLIENT = 'RUN_EVENTS_CONSUMER_REDIS_CLIENT';
export const SSE_BRIDGE_REDIS_CLIENT = 'SSE_BRIDGE_REDIS_CLIENT';
export const RUN_EVENTS_TAIL_REDIS_CLIENT = 'RUN_EVENTS_TAIL_REDIS_CLIENT';

/** Persistence consumer group for the FlowRunVertexResult writer pipeline. */
export const RUN_EVENTS_CONSUMER_GROUP = process.env.RUN_EVENTS_CONSUMER_GROUP ?? 'vertex-results-persistence';

/**
 * Boot deadline for the `XGROUP CREATE` both stream consumers issue from
 * `onModuleInit` (RES-SVC-2).
 *
 * Their Redis clients are built with `maxRetriesPerRequest: null` and the
 * ioredis default `enableOfflineQueue: true`, and — correctly, because the read
 * loops issue a BLOCKing `XREADGROUP` — carry no `commandTimeout`. With Redis
 * unreachable a command on such a client therefore parks in the offline queue and
 * its promise NEVER settles (ioredis only flushes the queue with an error when
 * `maxRetriesPerRequest` is a number: `built/redis/event_handler.js`).
 *
 * That matters at boot specifically: Nest runs `onModuleInit` inside
 * `app.init()`, which `listen()` calls BEFORE binding the port. An unbounded
 * await there means the process never serves, never logs a fatal, and gets
 * restart-looped by the orchestrator with no diagnostic at all.
 *
 * 5s is far above a healthy `XGROUP CREATE` (sub-millisecond) and short enough
 * to stay inside a normal readiness grace period. Raise it via
 * `RUN_EVENTS_XGROUP_CREATE_TIMEOUT_MS` if a deployment's Redis is genuinely
 * slow to accept connections at rollout time.
 */
export const XGROUP_CREATE_TIMEOUT_MS = requirePosIntEnv('RUN_EVENTS_XGROUP_CREATE_TIMEOUT_MS', process.env['RUN_EVENTS_XGROUP_CREATE_TIMEOUT_MS'], 5_000);

/**
 * Dead-letter stream for entries that fail upsert 3 times in a row. The reaper
 * writes the original entry payload here and ACKs the original to release it
 * from the pending list.
 */
export const RUN_EVENTS_DLQ_STREAM_KEY = process.env.RUN_EVENTS_DLQ_STREAM_KEY ?? 'kf:run-events:dlq';

/**
 * Whether this replica runs the run-events metering consumer subsystem — the
 * XREADGROUP read loop (`RunEventsConsumerService`). Default ON; explicit `false`/`0` opts
 * out. Read at call time so tests/ops can toggle without re-instantiating.
 *
 * Production: run svc as an HTTP-only replica while a dedicated metering
 * replica (flag left on) owns stream draining. Test: every
 * route-level e2e/int suite boots AppModule with the subsystem OFF by default
 * (see test/setup-env-vars.ts) so a cross-suite-leaked usage entry
 * can't POST to a nock-disabled token-svc and crash the suite as an async
 * NetConnect rejection on the keepAlive socket; the two producer suites
 * (run-cost*, which assert the consumer path) opt back in.
 */
export function isRunEventsConsumerEnabled(): boolean {
  const v = (process.env.RUN_EVENTS_CONSUMER_ENABLED ?? 'true').toLowerCase();
  return v !== 'false' && v !== '0';
}

/** The name of this server in the group. */
export function runEventsConsumerName(): string {
  return process.env.POD_NAME ?? hostname();
}

/** Approximate cap of the shared stream. The runner uses the same. */
export const RUN_EVENTS_STREAM_MAXLEN = 100_000;

/**
 * How long an entry must sit un-ACKed before the reaper treats its consumer as
 * dead and claims it.
 *
 * This is now also the RETRY INTERVAL, which it was not before: XCLAIM resets an
 * entry's idle clock, so a claimed-and-failed entry is not sweepable again for
 * another full threshold. Previously nothing claimed, the idle clock never
 * reset, and the entry was re-attempted on every 60s tick — which burned all
 * three retries inside three minutes and dead-lettered the whole in-flight
 * backlog during a Postgres blip barely longer than that. Spacing retries by
 * the idle threshold instead gives a transient outage ~15 minutes to clear.
 */
export const REAPER_IDLE_THRESHOLD_MS = requirePosIntEnv('RUN_EVENTS_REAPER_IDLE_THRESHOLD_MS', process.env.RUN_EVENTS_REAPER_IDLE_THRESHOLD_MS, 5 * 60 * 1_000);
