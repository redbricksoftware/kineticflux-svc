import { randomUUID } from 'node:crypto';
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
import { redactSecrets } from '@kineticflux/runner/engine';
import { KFMetrics } from '../../shared/metrics/kfMetrics.js';
import { xread as xreadHelper, xrevrange as xrevrangeHelper } from './redisStreamHelpers.js';
import { maskKfTierUsageIdentity } from './kfTierUsageMasking.js';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';
import { SseSlotAccountingService } from '../../shared/sse/sseSlotAccounting.service.js';
import { runEventsSseSlotsKey, SSE_SLOT_HEARTBEAT_MS } from '../../shared/sse/sseSlots.constants.js';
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

// SECURITY (audit L5): per-org concurrent SSE connection cap. Default 50;
// override via SSE_PER_ORG_LIMIT.
//
// ADR 2026-08-02 B3: enforced CLUSTER-WIDE via SseSlotAccountingService's Redis
// ZSET, with the in-process `orgConnections` map retained as a second bound so a
// Redis outage degrades to the previous per-pod behaviour instead of removing
// the cap. Before B3 only the local map existed, making the effective cluster
// cap N × this value.
export const ssePerOrgLimit = (): number => requirePosIntEnv('SSE_PER_ORG_LIMIT', process.env.SSE_PER_ORG_LIMIT, 50);
const PER_ORG_CONCURRENT_LIMIT = ssePerOrgLimit();

// roulette 5-5 follow-up: bound writeSse's backpressure wait. Without a bound,
// a socket wedged under backpressure that never emits 'drain' or 'close' parks
// the read loop indefinitely awaiting the write — the idle-timeout check at
// the top of the loop (IDLE_TIMEOUT_MS) never gets a chance to re-run, so a
// dead-but-open socket holds its per-org cap slot forever. 30s mirrors the
// XREAD BLOCK window already used for the read side of this same loop (see
// the xreadHelper call in pipeStream) — long enough that momentary contention
// on a busy shared stream won't misfire, short enough to reclaim the slot
// promptly. Not env-overridable, matching IDLE_TIMEOUT_MS (its closest
// sibling) rather than PER_ORG_CONCURRENT_LIMIT.
const DRAIN_TIMEOUT_MS = 30 * 1000;

@Injectable()
export class RunEventsService {
  private readonly logger = new Logger(RunEventsService.name);
  // Live SSE connections per org ON THIS POD. Retained after B3 as the
  // fail-open floor: when Redis is unreachable the cluster-wide ZSET admission
  // returns `admitted: true, count: -1` and this map is the only bound left,
  // which is exactly the pre-B3 behaviour.
  private readonly orgConnections = new Map<string, number>();

  constructor(
    @InjectRepository(FlowRun, 'read')
    private readonly runs: Repository<FlowRun>,
    @Inject(STREAM_REDIS_CLIENT) private readonly redis: Redis,
    private readonly slots: SseSlotAccountingService,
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
    //
    // Local bound first — it is free and needs no round trip, so an org already
    // over the cap on this pod alone is rejected without touching Redis. The
    // cluster-wide check runs second; neither increments any state until BOTH
    // pass, so a Redis-rejected connection cannot leak a local slot.
    const current = this.orgConnections.get(orgId) ?? 0;
    if (current >= PER_ORG_CONCURRENT_LIMIT) {
      res.statusCode = 429;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'too_many_streams', limit: PER_ORG_CONCURRENT_LIMIT }));
      return;
    }

    // ADR B3: cluster-wide slot. `connId` is per-connection (not per-run) — one
    // org may legitimately hold several streams on the same run, and the ZSET
    // member must be unique per socket or two viewers would share one slot and
    // the first to disconnect would release the second's.
    const slotKey = runEventsSseSlotsKey(orgId);
    const connId = randomUUID();
    const admission = await this.slots.admit(slotKey, connId, PER_ORG_CONCURRENT_LIMIT);
    if (!admission.admitted) {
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
    // roulette 5-2: disable proxy buffering so heartbeats/events reach the client
    // promptly and quiet streams aren't cut by a buffering reverse proxy.
    res.setHeader('X-Accel-Buffering', 'no');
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
      let lastEventAt = Date.now();
      // `admit()` just scored this slot, so the first refresh is due one cadence
      // from now.
      let lastSlotTouchAt = Date.now();

      // roulette 5-2: detect client disconnect (dropped TCP without run-finished)
      // so the loop stops holding a per-org cap slot for the full idle window.
      // Race the 30s BLOCK read against this signal so a disconnect breaks the
      // loop IMMEDIATELY rather than after the current BLOCK cycle elapses.
      let clientClosed = false;
      const closed = new Promise<'closed'>((resolve) => {
        res.on('close', () => {
          clientClosed = true;
          resolve('closed');
        });
      });

      while (!res.writableEnded && !clientClosed && Date.now() - lastEventAt < IDLE_TIMEOUT_MS) {
        // ADR B3: keep the cluster-wide slot alive. Rides this loop's existing
        // tick — bounded above by the 30s XREAD BLOCK below — rather than
        // adding a timer, and is elapsed-gated so a busy run that iterates
        // hundreds of times a second doesn't issue a ZADD per batch. Fired and
        // forgotten: a refresh must never delay or fail the read loop, and a
        // missed one only ages the slot out sooner.
        if (Date.now() - lastSlotTouchAt >= SSE_SLOT_HEARTBEAT_MS) {
          lastSlotTouchAt = Date.now();
          void this.slots.touch(slotKey, connId);
        }

        let result: Awaited<ReturnType<typeof xreadHelper>>;
        try {
          const readPromise = xreadHelper(this.redis, streamKey, cursor, 50, 30000);
          const raced = await Promise.race([readPromise, closed]);
          if (raced === 'closed') {
            // Swallow a later rejection of the now-orphaned BLOCK read (the
            // connection may error after we've stopped awaiting it) so it can't
            // surface as an unhandledRejection.
            readPromise.catch(() => {});
            break;
          }
          result = raced;
        } catch (err) {
          // roulette 5-4: a transient Redis condition (failover, idle-connection
          // reset during BLOCK) must not 500 after headers are flushed. Mirror
          // streamToPubSubBridge.pollLoop: log, back off 1s, retry.
          this.logger.error('SSE stream read error — backing off before retry', { err: String(err) });
          await new Promise((r) => setTimeout(r, 1000));
          continue;
        }

        if (clientClosed || res.writableEnded) break;

        if (!result) {
          // roulette 5-2: idle tick — write a heartbeat comment. Surfaces dead
          // sockets (write to a closed socket triggers 'close') and keeps
          // buffering proxies from cutting a quiet stream. Does NOT reset the
          // idle window (heartbeats are keepalive, not activity).
          if (!(await this.writeSse(res, ': heartbeat\n\n'))) break;
          continue;
        }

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
          const wrote = await this.writeSse(res, `id: ${id}\nevent: ${parsed.type}\ndata: ${safePayload}\n\n`);
          // roulette 5-1: reset the idle window on each written event so the
          // 5-minute bound is a TRUE idle timeout, not an absolute lifetime cap.
          lastEventAt = Date.now();
          // roulette review: a mid-batch client disconnect must stop further writes
          // into the dead socket rather than churning through the rest of the batch.
          if (clientClosed) {
            done = true;
            break;
          }
          if (!wrote) {
            done = true;
            break;
          }
          if (parsed.type === 'run-finished') {
            res.end();
            done = true;
            break;
          }
        }
        if (done) break;
      }

      // roulette 5-5 follow-up: a drain-wait timeout already destroyed the
      // response (see writeSse) — don't call end() on an already-destroyed
      // stream.
      if (!res.writableEnded && !res.destroyed) res.end();
    } finally {
      // Release BOTH bounds regardless of how the stream ends (clean disconnect,
      // run-finished, idle timeout, wedged-socket teardown, or a throw from the
      // read loop). `release()` swallows its own errors, so this can never mask
      // the original failure; a release that does fail leaves the ZSET member to
      // age out via the staleness prune rather than leaking the slot forever.
      const next = (this.orgConnections.get(orgId) ?? 1) - 1;
      if (next <= 0) this.orgConnections.delete(orgId);
      else this.orgConnections.set(orgId, next);
      await this.slots.release(slotKey, connId);
      KFMetrics.sseConnections.add(-1, { org_id: orgId });
    }
  }

  /**
   * roulette 5-5: write an SSE chunk honoring backpressure. If res.write() signals
   * a full buffer, wait for 'drain' (or 'close') before returning so a slow
   * consumer on the busy shared stream can't accumulate unbounded buffered writes.
   *
   * roulette 5-5 follow-up: that wait is BOUNDED by DRAIN_TIMEOUT_MS. A socket
   * that is wedged under backpressure but never emits 'drain' or 'close' is
   * treated as dead: destroying the response emits 'close', which the 'close'
   * listener pipeStream registers before the read loop (for real client
   * disconnects) also observes — so the SAME cleanup path a disconnect takes
   * (loop break → per-org cap release + metrics in pipeStream's `finally`)
   * runs here too, without duplicating it.
   */
  private async writeSse(res: Response, chunk: string): Promise<boolean> {
    // roulette review: a real client disconnect leaves writableEnded === false but
    // destroys the socket, so guard BOTH — otherwise remaining batch entries write
    // into a dead socket.
    if (res.writableEnded || res.destroyed) return false;
    if (res.write(chunk)) return true;
    const drained = await new Promise<boolean>((resolve) => {
      const done = (ok: boolean): void => {
        res.off('drain', onDrain);
        res.off('close', onClose);
        clearTimeout(timer);
        resolve(ok);
      };
      const onDrain = (): void => done(true);
      const onClose = (): void => done(true);
      const onTimeout = (): void => {
        // PATTERN-NOLOG-SECRET: no payload/user data in this log line.
        this.logger.warn('SSE write drain-wait exceeded bound — tearing down wedged connection', { drainTimeoutMs: DRAIN_TIMEOUT_MS });
        // Resolve (and unregister listeners/timer) BEFORE destroying, so the
        // synchronous 'close' that destroy() emits on this mock/response
        // can't re-enter onClose and race the resolution.
        done(false);
        if (!res.destroyed) res.destroy();
      };
      const timer = setTimeout(onTimeout, DRAIN_TIMEOUT_MS);
      timer.unref?.();
      res.once('drain', onDrain);
      res.once('close', onClose);
    });
    if (!drained) return false;
    return !res.writableEnded && !res.destroyed;
  }
}

/**
 * Single shared Redis Stream key for run events (Option A migration, spec §4).
 * Re-exported under the existing name so the persistence consumer + e2e tests
 * keep their import; the value now comes from the cross-package shared-dto
 * constant so the runner/svc/sse-gateway pipeline can never drift.
 */
export const SHARED_RUN_EVENTS_STREAM_KEY = RUN_EVENTS_STREAM_KEY;
