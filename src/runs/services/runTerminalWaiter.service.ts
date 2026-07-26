import { Inject, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { FlowRun } from '@kineticflux/shared-dto/runs/flowRun.entity';
import { RunStatusENUM } from '@kineticflux/shared-dto/enums/flowRun.enum';
import { runEventsChannel } from '@kineticflux/shared-dto/run-events/keys';
import { RUN_SUBSCRIBE_REDIS_FACTORY, type RunSubscribeRedisFactory } from '../redis/runSubscribe.provider.js';

/**
 * Statuses that end a run's lifecycle — nothing more will be written.
 * shared-dto does not export a consolidated terminal-status set (checked
 * `node_modules/@kineticflux/shared-dto/src/shared/enums/flowRun.enum.ts` —
 * it only exports the bare `RunStatusENUM`), so this is the single shared
 * local declaration; `mcpServerDispatch.service.ts` imports it from here
 * rather than hand-declaring its own copy.
 */
export const TERMINAL_STATUSES: ReadonlySet<RunStatusENUM> = new Set<RunStatusENUM>([RunStatusENUM.SUCCEEDED, RunStatusENUM.FAILED, RunStatusENUM.TIMED_OUT, RunStatusENUM.CANCELLED]);

/**
 * Outcome of a wait. `result`/`error` are the raw `FlowRun.result` (jsonb) and
 * `FlowRun.error` (jsonb) column values — typed `unknown` because the waiter is
 * a low-level primitive that returns them faithfully for the `tools/call`
 * handler to format; it does not reshape them.
 */
export type TerminalOutcome = { state: 'terminal'; status: RunStatusENUM; result: unknown; error: unknown } | { state: 'timeout' };

/** First poll at 1s, then every 2s thereafter. */
const FIRST_POLL_MS = 1_000;
const POLL_INTERVAL_MS = 2_000;

/**
 * Hybrid sync bridge: block until a flow run reaches a terminal state. The
 * shared primitive behind every synchronous svc route layered over the
 * asynchronous worker execution path — a virtual-MCP-server `tools/call`
 * (program D) and the editor's single-vertex test run (`VertexRunService`,
 * decision D1) both enqueue a run and then wait here.
 *
 * Lives in `runs/` rather than with either caller: it is a FlowRun-domain
 * primitive, and `McpServersModule` already imports `RunsModule` (for
 * `RunsEnqueueService`), so consuming it from here introduces no module cycle.
 *
 * Correctness model — **the DB read is authoritative; Redis pub/sub is only a
 * latency-reducing wake hint**:
 *  - On entry, read the run row once. If it is already terminal, return
 *    immediately WITHOUT subscribing or arming any timer.
 *  - Otherwise open a dedicated subscribe-mode connection, SUBSCRIBE
 *    `kf:run:<runId>`, and start a DB poll (first at 1s, then every 2s).
 *  - EVERY wake — a pub/sub message OR a poll tick — triggers a fresh
 *    authoritative DB read. A `run-finished` publish is treated purely as a
 *    hint to read early; its status/payload is NEVER trusted. This is
 *    load-bearing: several terminal outcomes (validation-FAILED, handler-race
 *    TIMED_OUT, uncaught exceptions) write straight to the DB with NO Redis
 *    publish, so the poll — not the message — is what guarantees completion is
 *    observed.
 *  - Returns the first terminal DB read, or `{state:'timeout'}` at `timeoutMs`.
 *  - A `finally` ALWAYS removes the listener, clears every timer, and
 *    `disconnect()`s the dedicated connection — on every exit path (immediate
 *    return excepted, since it never subscribed), including when a read
 *    throws. Teardown deliberately does NOT await `unsubscribe`/`quit`: with
 *    `maxRetriesPerRequest: null` + ioredis's default forever retry strategy
 *    + the offline command queue (`runSubscribe.provider.ts`), those commands
 *    never settle while Redis is unreachable, which would hang this
 *    `finally` — and therefore every MCP `tools/call` request — forever, even
 *    past `timeoutMs`. `disconnect()` is synchronous local socket teardown:
 *    no round trip, so it can't hang; it also sets ioredis's
 *    `manuallyClosing` flag (skips the reconnect loop) and flushes any
 *    still-pending offline-queued command (e.g. a SUBSCRIBE issued while
 *    disconnected) with a rejection that the fire-and-forget `.catch()` below
 *    already swallows — so a connection that never established is cleaned up
 *    exactly the same way as one that did.
 *
 * The lookup is org-scoped (`flowRunId` + `organizationId`) exactly like every
 * other by-run read in svc (see `runInspector.service.ts`): `flow_runs` is a
 * tenant-scoped table, so a PK-only read would both risk a cross-org leak and
 * trip `MissingOrgFilterError` in dev/CI/staging. Every caller enqueued the run
 * itself and so already holds `organizationId`.
 */
@Injectable()
export class RunTerminalWaiter {
  constructor(
    @InjectRepository(FlowRun, 'read') private readonly runsRead: Repository<FlowRun>,
    @Inject(RUN_SUBSCRIBE_REDIS_FACTORY) private readonly subscribeRedisFactory: RunSubscribeRedisFactory,
  ) {}

  /**
   * Authoritative read: returns the terminal outcome, or `null` if the run is
   * not (yet) terminal. Every wake on the hot path (poll tick or pub/sub
   * message) re-runs this, so the projection is narrowed to exactly
   * `status` + `error` + `result` via an explicit `.select(...)` — the entity's
   * default projection would otherwise also pull `inputs` (jsonb, up to
   * 512KB) on every single tick. `result` is `select:false` on the entity
   * (H5), so it is re-selected via `addSelect`.
   */
  private async readTerminal(runId: string, organizationId: string): Promise<TerminalOutcome | null> {
    const row = await this.runsRead
      .createQueryBuilder('run')
      .select(['run.status', 'run.error'])
      .addSelect('run.result')
      .where('run.flowRunId = :flowRunId', { flowRunId: runId })
      .andWhere('run.organizationId = :organizationId', { organizationId })
      .getOne();
    if (row && TERMINAL_STATUSES.has(row.status)) {
      return { state: 'terminal', status: row.status, result: row.result ?? null, error: row.error ?? null };
    }
    return null;
  }

  async waitForTerminal(runId: string, organizationId: string, timeoutMs: number): Promise<TerminalOutcome> {
    // Fast path: DB is authoritative. If already terminal, return without
    // paying for a Redis connection, a subscription, or any timer.
    const immediate = await this.readTerminal(runId, organizationId);
    if (immediate) return immediate;

    const channel = runEventsChannel(runId);
    const sub = this.subscribeRedisFactory(); // dedicated, per-wait connection

    let firstPoll: ReturnType<typeof setTimeout> | undefined;
    let poll: ReturnType<typeof setInterval> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let done = false;

    // Assigned synchronously inside the Promise executor below, before any
    // awaited callback can fire — the definite-assignment `!` is sound.
    let resolveOutcome!: (o: TerminalOutcome) => void;
    let rejectOutcome!: (e: unknown) => void;

    const finish = (o: TerminalOutcome): void => {
      if (!done) {
        done = true;
        resolveOutcome(o);
      }
    };
    const fail = (e: unknown): void => {
      if (!done) {
        done = true;
        rejectOutcome(e);
      }
    };
    // A wake (pub/sub message OR poll tick) → one authoritative DB read.
    const tick = async (): Promise<void> => {
      if (done) return;
      try {
        const outcome = await this.readTerminal(runId, organizationId);
        if (outcome) finish(outcome);
      } catch (err) {
        fail(err);
      }
    };
    // The message payload is never trusted for status, but its `type` IS used
    // to decide whether to wake early at all: the stream→pub-sub bridge
    // publishes EVERY run event on this channel (run-started, per-vertex
    // started/built, LLM content-block/token events for a streaming
    // component), not just terminal ones. Without this filter, a single
    // `tools/call` wait against a streaming flow would trigger dozens–hundreds
    // of authoritative read-replica reads. Only `run-finished` is a wake hint;
    // everything else is left to the 2s poll backstop. A parse failure is
    // treated the same as an uninteresting message — do nothing, since the
    // poll remains authoritative regardless.
    const onMessage = (ch: string, message: string): void => {
      if (ch !== channel) return;
      try {
        const parsed: unknown = JSON.parse(message);
        if (typeof parsed === 'object' && parsed !== null && (parsed as { type?: unknown }).type === 'run-finished') {
          void tick();
        }
      } catch {
        /* malformed message — the poll is the backstop */
      }
    };

    try {
      return await new Promise<TerminalOutcome>((resolve, reject) => {
        resolveOutcome = resolve;
        rejectOutcome = reject;

        sub.on('message', onMessage);
        // Read once more the instant the subscription is active: closes the
        // race where the run terminated (and published) between the entry read
        // and SUBSCRIBE taking effect.
        //
        // A SUBSCRIBE failure (Redis hiccup) is swallowed, NOT propagated: the
        // pub/sub layer is only a wake hint, so losing it degrades this wait to
        // poll-only (up to +2s latency) but never breaks correctness — the DB
        // poll remains authoritative. Contrast with a DB-read error in `tick`,
        // which DOES fail the wait because the authoritative source itself is
        // unavailable.
        void sub
          .subscribe(channel)
          .then(() => tick())
          .catch(() => {
            /* degrade to poll-only */
          });

        // Belt-and-braces poll for terminal outcomes that never publish.
        firstPoll = setTimeout(() => {
          void tick();
          poll = setInterval(() => void tick(), POLL_INTERVAL_MS);
        }, FIRST_POLL_MS);

        deadline = setTimeout(() => finish({ state: 'timeout' }), timeoutMs);
      });
    } finally {
      sub.off('message', onMessage);
      if (firstPoll) clearTimeout(firstPoll);
      if (poll) clearInterval(poll);
      if (deadline) clearTimeout(deadline);
      // Teardown must NEVER block the wait result. `unsubscribe`/`quit` are
      // regular commands: with `maxRetriesPerRequest: null` + ioredis's
      // default forever retry strategy + the offline command queue, an
      // unreachable Redis means those NEVER settle — an awaited
      // `unsubscribe`/`quit` here would hang this `finally` (and thus every
      // MCP `tools/call` request) forever, even though the wait itself
      // already resolved/timed out. `disconnect()` is synchronous, local
      // socket teardown — no round trip, so it cannot hang — and it stops
      // the retry loop (`manuallyClosing`) regardless of whether the
      // connection ever finished establishing.
      sub.disconnect();
    }
  }
}
