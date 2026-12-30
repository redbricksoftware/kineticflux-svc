import { Injectable, Inject, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash } from 'node:crypto';
import type { Redis } from 'ioredis';
import { QueryFailedError, Repository } from 'typeorm';
import { FlowRun } from '@kineticflux/shared-dto';
import { DestinationKindENUM } from '@kineticflux/shared-dto/enums/index';
import { isRedisReady } from '../../shared/redisShutdownGuard.js';
import { withTimeout } from '../../shared/withTimeout.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { omittedTraceLine, STEP_TRACE_MAX_LINE_CHARS, stepTraceKey, stepTraceKeyOfRow } from '../../artifacts/artifact.constants.js';
import { vertexPayloadRetentionDays } from '../../flowRunVertexResults/services/vertexPayloadPurge.schedule.js';
import { PlatformSettingsService } from '../../platform-settings/services/platform-settings.service.js';
import { BucketUnavailableError, S3ArtifactStore } from '../../artifacts/services/s3-artifact-store.service.js';
import { RunArtifactService } from '../../artifacts/services/run-artifact.service.js';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';
import { REAPER_IDLE_THRESHOLD_MS, RUN_EVENTS_CONSUMER_GROUP, RUN_EVENTS_CONSUMER_REDIS_CLIENT, RUN_EVENTS_STREAM_KEY, runEventsConsumerName } from '../runEvents.constants.js';
import { entriesOf, giveBackClaims, renewClaims, sayWhetherAble, xack, xdel, xpending } from './redisStreamHelpers.js';
import { runEventForViewers } from './runEventForViewers.js';
import { STREAM_REDIS_CLIENT } from './runEvents.service.js';

/** How many pending ids are asked for in one round trip. */
const FETCH_CHUNK = 1000;

/** Longer than an entry stays in the stream of a run that still goes on. */
const CONTENT_INDEX_TTL_S = 7 * 24 * 60 * 60;

/** The objects of a run, while they are of use. Longer than an end of a run is tried. */
const OBJECTS_TTL_S = 24 * 60 * 60;

/** Each server stores so many traces at once. */
export const STORED_AT_ONCE = 4;
/** One organization never has all places: a slow upload of its own must not be what the others wait for. */
export const STORED_AT_ONCE_FOR_ONE = STORED_AT_ONCE - 1;
/** While those that are being stored take more, no further one is read. */
const MEMORY_BYTES = 32 * 1024 * 1024;
/** What one organization takes beyond this keeps nobody else waiting, and it reads no further one unless it is alone. */
const MEMORY_BYTES_FOR_ONE = MEMORY_BYTES / 2;
/** On top, for an organization of which nothing is under way: two others may have taken all the rest. */
const MEMORY_BYTES_FOR_NEXT = MEMORY_BYTES / 4;
/** One trace. What is beyond is named in it and left out. */
const MAX_TRACE_BYTES = requirePosIntEnv('STEP_TRACE_MAX_MB', process.env.STEP_TRACE_MAX_MB, 64) * 1024 * 1024;
const LINE_END = Buffer.from('\n');
const UPLOAD_WITHIN_MS = REAPER_IDLE_THRESHOLD_MS / 2;
/** On a connection that is away a command waits, and on one that has fallen silent for ever. */
export const READ_WITHIN_MS = REAPER_IDLE_THRESHOLD_MS / 5;
/** With the upload in it. */
export const STORE_WITHIN_MS = UPLOAD_WITHIN_MS + REAPER_IDLE_THRESHOLD_MS / 5;
/** Often enough that some may fail before the reaper takes an entry for abandoned. */
export const RENEW_EVERY_MS = REAPER_IDLE_THRESHOLD_MS / 5;
/** After the bucket failed, and then twice as long each time until the most. */
export const FIRST_PAUSE_MS = 5_000;
export const LONGEST_PAUSE_MS = 2 * 60 * 1000;
/** A server that stores nothing for so long leaves its traces to the others, if they can store. */
export const HAND_OVER_AFTER_MS = 5 * 60 * 1000;
/** The servers that can store, as far as they know, and when they last said so. */
const ABLE_KEY = `${RUN_EVENTS_STREAM_KEY}:trace-servers`;
/** Each says so once a minute. */
const ABLE_FOR_MS = 3 * 60 * 1000;
/** The clocks of the database and of Redis may differ. */
const CLOCK_SKEW_MS = 10 * 60 * 1000;

/** The end of a run whose content is to be stored. `entryId` is its id in the stream. */
export interface FinishedRun {
  runId: string;
  organizationId: string;
  entryId: string;
}

interface Trace {
  body: Buffer;
  /** The content entries in it. */
  ids: string[];
}

/** Nothing can be stored at present. */
interface Outage {
  /** What failed last: the bucket, or the database or Redis. */
  of: 'bucket' | 'svc';
  since: number;
  pauseMs: number;
  /** Runs while nothing is tried. */
  timer: NodeJS.Timeout | null;
  /** The one that is tried, to see whether the bucket answers again. */
  probe: FinishedRun | null;
  /** One was tried in this pause already. */
  triedEarly: boolean;
}

interface ContentEntry {
  id: string;
  ev: Record<string, unknown>;
}

/** The bucket answers, and does not want this object. */
class TraceRefusedError extends Error {}

/** Whether another trace could be stored all the same. Everything else is taken for a failure that all of them meet. */
function isOfTheTrace(err: unknown): boolean {
  // The text is longer than Node takes, or the content is not what the code expects.
  if (err instanceof TraceRefusedError || err instanceof RangeError || err instanceof TypeError || (err as NodeJS.ErrnoException)?.code === 'ERR_STRING_TOO_LONG') return true;
  // Classes 22 and 23 of Postgres: a value that it does not take, a run or an organization that is gone.
  return err instanceof QueryFailedError && /^2[23]/.test((err.driverError as { code?: string } | undefined)?.code ?? '');
}

const LATE = Symbol('late');

/** `signal` tells the work that nobody waits for it any more. */
async function within<T>(ms: number, what: string, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const stop = new AbortController();
  const done = await withTimeout<T | typeof LATE>(work(stop.signal), ms, () => LATE);
  if (done !== LATE) return done;
  const late = new Error(`${what} did not end in ${ms / 1000} s`);
  stop.abort(late);
  throw late;
}

/** The ids of the content entries of a run. */
function contentIndexKey(runId: string): string {
  return `${RUN_EVENTS_STREAM_KEY}:content:${runId}`;
}

/** The keys under which a trace of this run was or is being uploaded. */
function objectsKey(runId: string): string {
  return `${RUN_EVENTS_STREAM_KEY}:trace-objects:${runId}`;
}

/** Stream ids are `<ms>-<n>` and must be compared by number. */
function byStreamId(a: string, b: string): number {
  const [aMs, aN] = a.split('-').map(Number);
  const [bMs, bN] = b.split('-').map(Number);
  return aMs - bMs || aN - bN;
}

/**
 * Stores the content events of a run that has ended as a JSONL artifact (spec §7.2).
 *
 * The consumer hands the end of the run over and goes on: a bucket that does not answer must
 * not hold up the events of all organizations. (svc-1014-01) The entry stays unacknowledged
 * until its trace is stored. So one that fails or is cut off by a restart comes again through
 * the reaper, and in the end is kept as a dead letter. (svc-1011-01)
 *
 * Waiting is no failed attempt: this server renews its claim on what it holds, which does not
 * count as a delivery. The ends that wait need no limit of their own, the stream has one.
 *
 * Nor is a failure of the bucket, the database or Redis. All traces wait then, and one is tried now and
 * then, each time another one, until one is stored. A trace that fails while others are stored has a
 * problem of its own and does use up its attempts: it must not stop the others again and again.
 * A server that can store nothing for minutes, while others can, gives them what waits (`shareHealth`).
 * A bucket that never answers piles up no more than the stream holds (RUN_EVENTS_STREAM_MAXLEN):
 * what is trimmed there is forgotten here with the next renewal, and its trace is lost. So is one
 * that waits longer than its index lives (CONTENT_INDEX_TTL_S). `kf_step_trace_bucket_up` tells.
 *
 * The organizations take turns. One trace is read at a time, and none while the ones being
 * stored take too much memory. One organization alone never takes so much of it that others wait.
 *
 * What was stored already is not stored again: `findStepTraceKey`, and `createInternal` for two
 * servers at the same moment. Of the traces of one run, each server stores one at a time, and
 * each has an object of its own; those that the row does not name are deleted. The content is
 * then deleted from the stream by id (NOT MINID: terminal events of the same run lie in
 * between, spec §7.4).
 */
@Injectable()
export class StepTraceFlushService {
  private readonly logger = new Logger(StepTraceFlushService.name);
  /** By organization. The first has the next turn. */
  private readonly waiting = new Map<string, FinishedRun[]>();
  /** What waits or is being stored, by the id of its entry. */
  private readonly held = new Map<string, FinishedRun>();
  /** What is read or stored now, with its size, and with `stored` as it was at the beginning. */
  private readonly active = new Map<FinishedRun, { bytes: number; before: number }>();
  private readonly consumerName = runEventsConsumerName();
  private renewTimer: NodeJS.Timeout | null = null;
  private renewing = false;
  private reading: Promise<void> | null = null;
  private readonly storing = new Set<Promise<void>>();
  private outage: Outage | null = null;
  /** Others can store, and this server cannot. */
  private handsOver = false;
  /** How many traces were stored here. */
  private stored = 0;
  /** What could not be stored in an outage, with `stored` as it was then. By the id of the entry. */
  private readonly suspects = new Map<string, number>();
  private stopped = false;

  constructor(
    // The connection of the consumer, for what it waits for between two of its reads.
    @Inject(RUN_EVENTS_CONSUMER_REDIS_CLIENT) private readonly consumerRedis: Redis,
    // For the rest: a command on that of the consumer would wait for the end of its blocking read.
    @Inject(STREAM_REDIS_CLIENT) private readonly redis: Redis,
    private readonly artifactStore: S3ArtifactStore,
    private readonly runArtifactService: RunArtifactService,
    private readonly kfEvents: KFEventEmitterV2,
    @InjectRepository(FlowRun, 'read')
    private readonly flowRunRead: Repository<FlowRun>,
    private readonly settings: PlatformSettingsService,
  ) {}

  /**
   * Keeps the id of a content entry, so that the end of the run reads those entries and not
   * the stream of all runs. Must be done before the entry is acknowledged. (svc-092-05)
   */
  async noteContent(runId: string, entryId: string): Promise<void> {
    const key = contentIndexKey(runId);
    const replies = await this.consumerRedis.multi().sadd(key, entryId).expire(key, CONTENT_INDEX_TTL_S).exec();
    const failed = replies?.find(([err]) => err)?.[0];
    if (!replies || failed) throw failed ?? new Error('the transaction was discarded');
  }

  /** Is there something to store? Most runs have no content, and are done with this. */
  async hasContent({ runId, organizationId, entryId }: FinishedRun): Promise<boolean> {
    const redis = this.consumerRedis;
    const isNoted = async () => (await redis.scard(contentIndexKey(runId))) > 0;
    if (await isNoted()) return true;
    const pending = await this.pendingIds(redis, organizationId, runId, entryId);
    // What another server was still at work on may have been noted meanwhile.
    for await (const _ of this.contentOf(redis, runId, pending)) return true;
    return isNoted();
  }

  /** Stores the trace in its turn and then acknowledges the entry. Never throws. */
  storeLater(run: FinishedRun): void {
    // Not acknowledged, so it comes again. One that is held here may come again too, after Redis was away for long.
    if (this.stopped || this.held.has(run.entryId)) return;
    if (this.handsOver && (this.outage?.timer || this.outage?.probe)) return void this.giveBack([run.entryId]);
    this.held.set(run.entryId, run);
    this.queue(run.organizationId).push(run);
    this.renewTimer ??= setInterval(() => void this.renew(), RENEW_EVERY_MS).unref();
    this.next(true);
  }

  /** For the gauges. Without anything to store nobody knows whether the bucket answers. */
  state(): { bucketUp: boolean; waiting: number } {
    return { bucketUp: this.outage?.of !== 'bucket' || this.held.size === 0, waiting: this.held.size };
  }

  /**
   * Once a minute. A fault of this server alone, such as a way to the bucket that is closed for it, must not
   * keep the traces from the others: it leaves them what waits, and tries one now and then. While no other
   * server can store either, each keeps what it holds.
   */
  async shareHealth(): Promise<void> {
    if (this.stopped || !isRedisReady(this.redis)) return;
    try {
      await within(READ_WITHIN_MS, 'the look for other servers', async () => {
        const others = await sayWhetherAble(this.redis, ABLE_KEY, this.consumerName, !this.outage, ABLE_FOR_MS);
        const handsOver = this.outage !== null && Date.now() - this.outage.since >= HAND_OVER_AFTER_MS && others > 0;
        if (handsOver && !this.handsOver) this.logger.error('this server cannot store step traces, and others can: it leaves them to those');
        this.handsOver = handsOver;
        if (handsOver) await this.giveBackWaiting();
      });
    } catch (err) {
      this.logger.warn(`could not tell the other servers whether step traces are stored here: ${(err as Error).message}`);
    }
  }

  /** For the shutdown: finishes what has begun. What waits is left to another server, at once. */
  async drain(): Promise<void> {
    this.stopped = true;
    if (this.outage?.timer) clearTimeout(this.outage.timer);
    if (isRedisReady(this.redis)) void this.redis.zrem(ABLE_KEY, this.consumerName).catch(() => undefined);
    await this.giveBackWaiting();
    await this.reading;
    await Promise.all(this.storing);
    // What could not be stored in the meantime.
    await this.giveBackWaiting();
    this.stopRenewing();
  }

  private async giveBackWaiting(): Promise<void> {
    // On a connection that is away the command would wait for it. After a shutdown the reaper has them later then.
    if (!this.stopped && !isRedisReady(this.redis)) return;
    const waiting = [...this.waiting.values()].flat();
    this.waiting.clear();
    for (const run of waiting) this.release(run);
    await this.giveBack(waiting.map(({ entryId }) => entryId));
  }

  private async giveBack(ids: string[]): Promise<void> {
    if (ids.length === 0 || !isRedisReady(this.redis)) return;
    await giveBackClaims(this.redis, RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, this.consumerName, REAPER_IDLE_THRESHOLD_MS, ids).catch((err: unknown) =>
      this.logger.warn(`waiting step traces could not be given back, tried again later: ${(err as Error).message}`),
    );
  }

  private queue(organizationId: string): FinishedRun[] {
    const known = this.waiting.get(organizationId);
    if (known) return known;
    const queue: FinishedRun[] = [];
    this.waiting.set(organizationId, queue);
    return queue;
  }

  private release(run: FinishedRun): void {
    this.active.delete(run);
    this.held.delete(run.entryId);
    this.suspects.delete(run.entryId);
    if (this.outage?.probe === run) this.outage.probe = null;
    if (this.held.size === 0) this.stopRenewing();
  }

  private stopRenewing(): void {
    if (this.renewTimer) clearInterval(this.renewTimer);
    this.renewTimer = null;
  }

  /** What is no longer of this server is stored by another, so it does not wait here any longer. */
  private async renew(): Promise<void> {
    if (this.renewing) return;
    this.renewing = true;
    try {
      const ids = [...this.held.keys()];
      const mine = new Set(await within(RENEW_EVERY_MS, 'the renewal', () => renewClaims(this.redis, RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, this.consumerName, ids, (id) => this.held.has(id))));
      const gone: FinishedRun[] = [];
      for (const id of ids) {
        const run = this.held.get(id);
        if (mine.has(id) || !run || this.active.has(run)) continue;
        const queue = this.waiting.get(run.organizationId) ?? [];
        queue.splice(queue.indexOf(run), 1);
        if (queue.length === 0) this.waiting.delete(run.organizationId);
        this.release(run);
        gone.push(run);
      }
      await this.tellTrimmed(gone);
    } catch (err) {
      this.logger.warn(`the claims on waiting step traces could not be renewed, tried again shortly: ${(err as Error).message}`);
    } finally {
      this.renewing = false;
    }
  }

  /** Of those that are no longer held here, the ones that no other server has either. */
  private async tellTrimmed(gone: FinishedRun[]): Promise<void> {
    for (const { runId, entryId } of gone) {
      const entry = await within(RENEW_EVERY_MS, 'the look for a trimmed entry', () => this.redis.xrange(RUN_EVENTS_STREAM_KEY, entryId, entryId));
      if (entry.length === 0) this.logger.warn(`the step trace of run ${runId} is lost: the stream was full, and trimmed the end of the run while it waited`);
    }
  }

  private next(hasCome = false): void {
    if (this.reading) return;
    const first = this.take(hasCome);
    if (!first) return;
    this.reading = this.readWaiting(first).finally(() => {
      this.reading = null;
      // A place may have become free, or a run have come, since the last look.
      this.next();
    });
  }

  /** The next one of the organization whose turn it is, if there is room for it. */
  private take(hasCome = false): FinishedRun | null {
    if (this.stopped || this.outage?.probe) return null;
    if (this.outage?.timer) {
      if (!hasCome || !this.mayTryEarly()) return null;
      this.outage.triedEarly = true;
    }
    if (this.active.size >= STORED_AT_ONCE) return null;
    // Whether it works again is best seen with one that has not failed yet.
    const run = (this.outage && this.takeWhere(({ entryId }) => !this.suspects.has(entryId))) ?? this.takeWhere(() => true);
    if (run && this.outage) this.outage.probe = run;
    return run;
  }

  /**
   * A trace may have a fault of its own that looks like an outage, and with no other one nobody can tell. So when only
   * such wait that failed before, the next that comes is tried at once, but one in each pause at most.
   */
  private mayTryEarly(): boolean {
    if (this.outage?.triedEarly || this.active.size > 0) return false;
    let fresh = 0;
    for (const queue of this.waiting.values()) for (const { entryId } of queue) if (!this.suspects.has(entryId) && ++fresh > 1) return false;
    return fresh === 1;
  }

  private takeWhere(isWanted: (run: FinishedRun) => boolean): FinishedRun | null {
    const active = [...this.active.keys()];
    for (const [organizationId, queue] of this.waiting) {
      if (active.filter((run) => run.organizationId === organizationId).length >= STORED_AT_ONCE_FOR_ONE || !this.hasMemoryFor(organizationId)) continue;
      // The second end of a run waits for the first: then its trace is there already.
      const at = queue.findIndex((run) => isWanted(run) && !active.some(({ runId }) => run.runId === runId));
      if (at < 0) continue;
      const [run] = queue.splice(at, 1);
      this.waiting.delete(organizationId);
      if (queue.length > 0) this.waiting.set(organizationId, queue);
      this.active.set(run, { bytes: 0, before: this.stored });
      return run;
    }
    return null;
  }

  private hasMemoryFor(organizationId: string): boolean {
    const taken = new Map<string, number>();
    for (const [run, { bytes }] of this.active) taken.set(run.organizationId, (taken.get(run.organizationId) ?? 0) + bytes);
    let all = 0;
    for (const bytes of taken.values()) all += Math.min(bytes, MEMORY_BYTES_FOR_ONE);
    const own = taken.get(organizationId) ?? 0;
    const isAlone = [...taken.keys(), ...this.waiting.keys()].every((id) => id === organizationId);
    return all < MEMORY_BYTES + (taken.has(organizationId) ? 0 : MEMORY_BYTES_FOR_NEXT) && own < (isAlone ? MEMORY_BYTES : MEMORY_BYTES_FOR_ONE);
  }

  private async readWaiting(first: FinishedRun): Promise<void> {
    for (let run: FinishedRun | null = first; run; run = this.take()) {
      const one = run;
      try {
        const trace = await within(READ_WITHIN_MS, 'the reading', async (signal) => {
          const read = await this.read(one, signal);
          if (!read) await this.ack(one);
          return read;
        });
        if (trace) this.begin(one, trace);
        else this.release(one);
      } catch (err) {
        this.settleFailure(one, err);
      }
    }
  }

  private begin(run: FinishedRun, trace: Trace): void {
    this.active.get(run)!.bytes = trace.body.byteLength;
    const storing = within(STORE_WITHIN_MS, 'the storing', async (signal) => {
      await this.store(run, trace, signal);
      await this.ack(run);
    })
      .then(
        () => {
          this.stored++;
          this.recovered();
          this.release(run);
        },
        (err: unknown) => this.settleFailure(run, err),
      )
      .finally(() => {
        this.storing.delete(storing);
        this.next();
      });
    this.storing.add(storing);
  }

  private settleFailure(run: FinishedRun, err: unknown): void {
    const others = this.stored > (this.suspects.get(run.entryId) ?? this.active.get(run)!.before);
    if (!isOfTheTrace(err) && (this.outage || !others)) return this.waitForRecovery(run, err as Error);
    this.logger.warn(`step-trace flush failed for run ${run.runId}, tried again later: ${(err as Error).message}`);
    this.release(run);
  }

  /** The run waits again, behind the others, so that the next try is with another one. */
  private waitForRecovery(run: FinishedRun, err: Error): void {
    this.active.delete(run);
    this.suspects.set(run.entryId, this.stored);
    this.queue(run.organizationId).push(run);
    const of = err instanceof BucketUnavailableError ? 'bucket' : 'svc';
    if (!this.outage) {
      this.outage = { of, since: Date.now(), pauseMs: FIRST_PAUSE_MS, timer: null, probe: null, triedEarly: false };
      this.logger.error(`${of === 'bucket' ? 'the bucket for step traces takes nothing' : 'step traces cannot be stored'} (${err.message}). They wait, and it is tried again until it works`);
    } else if (this.outage.probe === run) {
      this.outage.of = of;
      this.outage.probe = null;
      // Tried early: the pause goes on.
      if (this.outage.timer) return;
      this.outage.pauseMs = Math.min(2 * this.outage.pauseMs, LONGEST_PAUSE_MS);
    } else return; // Had begun before the pause.
    if (this.stopped) return;
    const outage = this.outage;
    outage.timer = setTimeout(() => {
      outage.timer = null;
      outage.triedEarly = false;
      this.next();
    }, outage.pauseMs).unref();
    if (this.handsOver) void this.giveBackWaiting();
  }

  private recovered(): void {
    if (!this.outage) return;
    if (this.outage.timer) clearTimeout(this.outage.timer);
    this.logger.log(`step traces can be stored again after ${Math.round((Date.now() - this.outage.since) / 1000)} s; ${this.held.size} wait`);
    this.outage = null;
    this.handsOver = false;
  }

  private async ack({ entryId }: FinishedRun): Promise<void> {
    await xack(this.redis, RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, entryId);
  }

  /** Null when there is nothing to store, or no more. */
  private async read({ runId, organizationId, entryId }: FinishedRun, signal: AbortSignal): Promise<Trace | null> {
    const stored = await this.runArtifactService.findStepTraceKey(organizationId, runId);
    if (stored) {
      await this.deleteUnnamedObjects(runId, stored);
      this.logger.log(`step-trace already flushed for run runId=${runId} org=${organizationId}; skipping`);
      return null;
    }
    // Another replica may still be at work on an entry of this run. The group delivers in
    // order, so it is then pending; and what is no longer pending is in the index. So the
    // pending ones first, then the index.
    const pending = await this.pendingIds(this.redis, organizationId, runId, entryId, signal);
    const noted = await this.redis.smembers(contentIndexKey(runId));
    const ids: string[] = [];
    const lines: Buffer[] = [];
    let bytes = 0;
    const isKept = this.artifactStore.isConfigured();
    // In the order of the stream = ts order. Only the lines stay in memory, and not the events.
    for await (const { id, ev } of this.contentOf(this.redis, runId, [...pending, ...noted], signal)) {
      ids.push(id);
      if (!isKept) break;
      let line = Buffer.from(this.lineOf(ev), 'utf8');
      if (bytes + line.length > MAX_TRACE_BYTES) line = Buffer.from(omittedTraceLine('too much', ev), 'utf8');
      bytes += line.length + 1;
      if (lines.length > 0) lines.push(LINE_END);
      lines.push(line);
    }
    if (ids.length === 0) {
      // There was some when the run was handed over.
      this.logger.warn(`the step trace of run ${runId} is lost: its content is no longer in the stream`);
      return null;
    }

    // Trying again does not help, so this is no failure.
    if (!isKept) {
      this.logger.warn(`step trace of run ${runId} is not kept: KF_S3_BUCKET is not set`);
      return null;
    }

    return { body: Buffer.concat(lines), ids };
  }

  private lineOf(ev: Record<string, unknown>): string {
    // What the live view hides is not stored either. (svc-1011-01)
    const line = runEventForViewers(
      JSON.stringify({
        vertexId: ev.vertexId,
        ts: ev.ts,
        block: ev.block,
        ...(ev.sessionId !== undefined ? { sessionId: ev.sessionId } : {}),
        ...(ev.agentDepth !== undefined ? { agentDepth: ev.agentDepth } : {}),
      }),
    );
    return line.length > STEP_TRACE_MAX_LINE_CHARS ? omittedTraceLine('too long', ev) : line;
  }

  private async store({ runId, organizationId }: FinishedRun, { body, ids }: Trace, signal: AbortSignal): Promise<void> {
    const flowId = await this.resolveFlowId(organizationId, runId);
    const checksum = createHash('sha256').update(body).digest('hex');

    // Before the upload, so that a failure leaves no object without a row.
    const expiresAt = new Date(Date.now() + (await vertexPayloadRetentionDays(this.settings)) * 24 * 60 * 60 * 1000);

    // The content decides the key, so what is stored again after a failure is the same object. An object
    // that gets no row is found by this list, also after a crash (svc-1014-01).
    const key = stepTraceKey(organizationId, runId, checksum);
    const noted = await this.redis.multi().sadd(objectsKey(runId), key).expire(objectsKey(runId), OBJECTS_TTL_S).exec();
    const notNoted = noted?.find(([err]) => err)?.[0];
    if (!noted || notNoted) throw notNoted ?? new Error('the transaction was discarded');

    const destination = await this.artifactStore
      .upload({
        organizationId,
        flowRunId: runId,
        key,
        body,
        mimeType: 'application/x-ndjson',
        withinMs: UPLOAD_WITHIN_MS,
      })
      .catch((err: unknown) => {
        if (err instanceof BucketUnavailableError) throw err;
        // So it does answer.
        this.recovered();
        throw new TraceRefusedError((err as Error).message, { cause: err });
      });
    // The bucket answers. When the rest fails, that is another outage.
    if (this.outage?.of === 'bucket') this.recovered();
    signal.throwIfAborted();

    // vertexId='run' is the sentinel for run-scoped artifacts (spec §7.3).
    const row = await this.runArtifactService.createInternal({
      organizationId,
      flowRunId: runId,
      vertexId: 'run',
      destinationKind: DestinationKindENUM.S3,
      destination,
      filename: 'steps.jsonl',
      mimeType: 'application/x-ndjson',
      sizeBytes: body.byteLength,
      checksum,
      metadataJson: { kind: 'step-trace', schemaVersion: 1 },
      expiresAt,
    });

    await xdel(this.redis, RUN_EVENTS_STREAM_KEY, ...ids);
    await this.redis.del(contentIndexKey(runId));

    const named = stepTraceKeyOfRow(row);
    await this.deleteUnnamedObjects(runId, named, key);
    // Another trace of this run was stored in the meantime: this one is not.
    if (named !== key) return;

    // For the mutation audit consumer.
    this.kfEvents.emit('step_trace.flushed', {
      runId,
      organizationId,
      flowId: flowId ?? '',
      blockCount: ids.length,
      sizeBytes: body.byteLength,
    });
  }

  /** `own` is the key of an upload that has ended. Others may still be under way: they stay in the list, and so does what could not be deleted. */
  private async deleteUnnamedObjects(runId: string, named: string, own = named): Promise<void> {
    const list = objectsKey(runId);
    const unnamed = (await this.redis.smembers(list)).filter((key) => key !== named);
    const deleted = new Set([named]);
    for (const key of unnamed) {
      // The trace is stored, so this is no reason to store it again.
      await this.artifactStore.delete(key).then(
        () => deleted.add(key),
        (err: unknown) => this.logger.warn(`the unused object ${key} could not be deleted: ${(err as Error).message}`),
      );
    }
    const settled = [named, own].filter((key) => deleted.has(key));
    await this.redis.srem(list, ...settled);
  }

  /** What was delivered since the run came to be (or ever, if that is not known), up to its end, and is not acknowledged. Of any run: the content tells. */
  private async pendingIds(redis: Redis, organizationId: string, runId: string, finishedId: string, signal?: AbortSignal): Promise<string[]> {
    const run = await this.flowRunRead.findOne({ where: { flowRunId: runId, organizationId }, select: { enqueuedAt: true } }).catch(() => null);
    const pending: string[] = [];
    let start = run?.enqueuedAt ? `${Math.max(0, run.enqueuedAt.getTime() - CLOCK_SKEW_MS)}-0` : '-';
    for (;;) {
      signal?.throwIfAborted();
      const page = await xpending(redis, RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, start, finishedId, FETCH_CHUNK);
      // Those held here are ends of runs. There can be many.
      pending.push(...page.map(([id]) => id).filter((id) => !this.held.has(id)));
      if (page.length < FETCH_CHUNK) break;
      start = `(${page[page.length - 1][0]}`;
    }
    return pending;
  }

  /** Those of these entries that are content of the run, in the order of the stream. */
  private async *contentOf(redis: Redis, runId: string, ids: string[], signal?: AbortSignal): AsyncGenerator<ContentEntry> {
    for await (const entries of entriesOf(redis, RUN_EVENTS_STREAM_KEY, [...new Set(ids)].sort(byStreamId))) {
      signal?.throwIfAborted();
      for (const [id, fields] of entries) {
        const eventIdx = fields.indexOf('event');
        if (eventIdx < 0) continue;
        let ev: Record<string, unknown>;
        try {
          ev = JSON.parse(fields[eventIdx + 1]) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (ev.category === 'content' && ev.runId === runId) yield { id, ev };
      }
    }
  }

  /**
   * Look up flowId for a run, org-scoped to prevent cross-tenant lookups.
   * Returns null if the run cannot be found.
   */
  private async resolveFlowId(organizationId: string, flowRunId: string): Promise<string | null> {
    const run = await this.flowRunRead.findOne({
      where: { flowRunId, organizationId },
      select: { flowId: true },
    });
    return run?.flowId ?? null;
  }
}
