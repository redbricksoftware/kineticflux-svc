import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import type { Response } from 'express';
import type { Redis } from 'ioredis';
import { FlowRun } from '@kineticflux/shared-dto';
import type { RunEvent } from '@kineticflux/shared-dto';
// Use the env-overridable constant from runEvents.constants so that
// integration/e2e tests can redirect the stream key via RUN_EVENTS_STREAM_KEY
// env var. The shared-dto export is hardcoded 'kf:run-events' — it does not
// read from env, so using it here would cause the SSE endpoint to read from
// the production stream even when tests isolate to ':e2e-test'.
import { RUN_EVENTS_STREAM_KEY } from '../runEvents.constants.js';
import { redactSecrets } from '@kineticflux/runner/dist/engine/content-blocks/redactor.js';
import { KFMetrics } from '../../shared/metrics/kfMetrics.js';
import { xread as xreadHelper, xrevrange as xrevrangeHelper } from './redisStreamHelpers.js';
import { maskKfTierUsageIdentity } from './kfTierUsageMasking.js';
// Re-export so streamToPubSubBridge can share the already-loaded runner module
// rather than importing runner a second time (avoids duplicate module load cost).
export { redactSecrets };

/** Validates a Redis Stream ID shape: <ms>-<seq> (e.g. 1748392847123-42). */
const STREAM_ID_RE = /^\d+-\d+$/;

export const IB_REDIS_CLIENT = 'IB_REDIS_CLIENT';
export const STREAM_REDIS_CLIENT = 'STREAM_REDIS_CLIENT';

// SECURITY (audit L5): 5-minute idle timeout (was 30 min). Aggressive enough
// to reclaim connections from idle browsers without disrupting a long-running
// flow execution (flows are expected to complete within this window for now).
const IDLE_TIMEOUT_MS = 5 * 60 * 1000;

// SECURITY (audit L5): per-org concurrent SSE connection cap. In-process only
// (each svc pod enforces independently). Default 50; override via SSE_PER_ORG_LIMIT.
const PER_ORG_CONCURRENT_LIMIT = Number(process.env.SSE_PER_ORG_LIMIT ?? 50);

@Injectable()
export class RunEventsService {
  private readonly logger = new Logger(RunEventsService.name);
  // Tracks the number of live SSE connections per org on this pod.
  // In-process map; a second pod would have its own counter.
  private readonly orgConnections = new Map<string, number>();

  constructor(
    @InjectRepository(FlowRun, 'read')
    private readonly runs: Repository<FlowRun>,
    @Inject(STREAM_REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  async assertOwnership(orgId: string, flowRunId: string): Promise<void> {
    // Scope by org in the WHERE clause itself — both because that's the right
    // shape (no point fetching cross-org rows just to reject them) and because
    // the MissingOrgFilter guard requires an organizationId predicate on every
    // query against tenant-scoped tables. A miss collapses both "wrong org" and
    // "no such run" into the same 404 — svc-flows-runs-9 standardizes on the
    // "don't confirm existence" 404 idiom (the runs detail/list paths already use
    // 404 for the same condition), so a cross-org probe gets a consistent answer
    // across every run-scoped route instead of 403 here and 404 there.
    const run = await this.runs.findOne({
      where: { flowRunId, organizationId: orgId },
      select: { flowRunId: true },
    });
    if (!run) {
      throw new NotFoundException('flow run not found');
    }
  }

  async pipeStream(orgId: string, flowRunId: string, lastEventId: string | undefined, res: Response): Promise<void> {
    // SECURITY (audit L5): enforce per-org concurrent connection cap before
    // writing any SSE headers. If capped, return JSON 429 and exit early.
    const current = this.orgConnections.get(orgId) ?? 0;
    if (current >= PER_ORG_CONCURRENT_LIMIT) {
      res.statusCode = 429;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'too_many_streams', limit: PER_ORG_CONCURRENT_LIMIT }));
      return;
    }
    this.orgConnections.set(orgId, current + 1);
    KFMetrics.sseConnections.add(1, { org_id: orgId });

    // Write SSE headers here (moved from controller so cap-rejection can
    // return JSON instead of partially-committed text/event-stream headers).
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    try {
      // Per spec §4 (Option A migration step 2): all runs share one stream
      // key. SSE filters per-connection by `parsed.runId === flowRunId`.
      // Tradeoff: more entries scanned per connection vs simpler consumer
      // model + no pattern subscribe. Worst-case scan is bounded by the
      // shared stream's MAXLEN (default 100k entries).
      const streamKey = RUN_EVENTS_STREAM_KEY;
      // Cursor resolution (svc-flows-runs-7 / THEME-MULTIREPLICA):
      //  - A valid Last-Event-ID (<ms>-<seq>) resumes from exactly there. This is
      //    the reconnect path; a client that drops the EventSource mid-run MUST send
      //    its last id so no events are missed. Invalid shapes are rejected to
      //    prevent injection into XREAD.
      //  - With NO Last-Event-ID (a FRESH connection), default to the stream TAIL
      //    (the newest entry's id via XREVRANGE COUNT 1) rather than '0'. Starting
      //    at '0' made every fresh connection re-scan the whole MAXLEN-bounded shared
      //    stream (up to ~100k entries) and discard other runs' events — O(stream)
      //    per connection. The tail cursor makes a fresh connection O(new events).
      //    Trade-off: a fresh connection will NOT replay events emitted BEFORE it
      //    opened. That is correct for new connections (the reconnect path carries
      //    Last-Event-ID); the proper scale fix is routing SSE through sse-gateway's
      //    per-run pub/sub channel (set SSE_GATEWAY_DEPLOYED=true in prod) so svc
      //    never serves the direct shared-stream path at all.
      const validatedLastEventId = lastEventId && STREAM_ID_RE.test(lastEventId) ? lastEventId : undefined;
      if (lastEventId && !validatedLastEventId) {
        // PATTERN-NOLOG-SECRET: value in structured field, not message string.
        this.logger.warn('SSE: invalid Last-Event-ID shape — falling back to stream tail', { lastEventId });
      }
      let cursor: string;
      if (validatedLastEventId) {
        cursor = validatedLastEventId;
      } else {
        // Newest entry id, or '0' if the stream is empty (no events yet → nothing
        // to skip; '0' on an empty stream is also O(1)).
        const tail = await xrevrangeHelper(this.redis, streamKey, '+', '-', 1);
        cursor = tail.length > 0 ? tail[0][0] : '0';
      }
      const startedAt = Date.now();

      while (!res.writableEnded && Date.now() - startedAt < IDLE_TIMEOUT_MS) {
        const result = await xreadHelper(this.redis, streamKey, cursor, 50, 30000);

        if (!result) continue;

        const entries = result[0][1];
        let done = false;
        for (const [id, fields] of entries) {
          cursor = id;
          const eventIdx = fields.indexOf('event');
          if (eventIdx === -1) continue;
          const payload = fields[eventIdx + 1];
          let parsed: RunEvent;
          try {
            parsed = JSON.parse(payload) as RunEvent;
          } catch {
            continue;
          }
          // Shared-stream filter: drop events for other runs.
          if (parsed.runId !== flowRunId) continue;
          // §9.3 layer 3: defense-in-depth secret redaction backstop at the HTTP boundary.
          // Pattern-only backstop; the runner's emit-path redaction (with the run's
          // resolved secretValues) is the PRIMARY gate. A custom non-prefixed secret
          // relies on that first pass — svc has no secretValues so only vendor-prefixed
          // formats are caught here. Follow-up R1-FU1: propagate secretValues to svc.
          // SEC-B-01: mask KF-tier served provider/model in usage[] — see
          // maskKfTierUsageIdentity's doc comment (this is the direct-SSE sibling of
          // StreamToPubSubBridge's same fix; billing fidelity is untouched upstream).
          const safePayload = maskKfTierUsageIdentity(redactSecrets(payload));
          res.write(`id: ${id}\nevent: ${parsed.type}\ndata: ${safePayload}\n\n`);
          if (parsed.type === 'run-finished') {
            res.end();
            done = true;
            break;
          }
        }
        if (done) break;
      }

      if (!res.writableEnded) res.end();
    } finally {
      // Decrement the per-org connection counter regardless of how the stream ends.
      const next = (this.orgConnections.get(orgId) ?? 1) - 1;
      if (next <= 0) this.orgConnections.delete(orgId);
      else this.orgConnections.set(orgId, next);
      KFMetrics.sseConnections.add(-1, { org_id: orgId });
    }
  }
}

/**
 * Single shared Redis Stream key for run events (Option A migration, spec §4).
 * Re-exported under the existing name so the persistence consumer + e2e tests
 * keep their import; the value now comes from the cross-package shared-dto
 * constant so the runner/svc/sse-gateway pipeline can never drift.
 */
export const SHARED_RUN_EVENTS_STREAM_KEY = RUN_EVENTS_STREAM_KEY;
