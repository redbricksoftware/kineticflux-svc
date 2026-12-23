import { Injectable, Inject, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash } from 'node:crypto';
import type { Redis } from 'ioredis';
import { Repository } from 'typeorm';
import { FlowRun } from '@kineticflux/shared-dto';
import { DestinationKindENUM } from '@kineticflux/shared-dto/enums/index';
import { isRedisReady } from '../../shared/redisShutdownGuard.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { omittedTraceLine, STEP_TRACE_MAX_LINE_CHARS, stepTraceKey, stepTraceKeyOfRow } from '../../artifacts/artifact.constants.js';
import { vertexPayloadRetentionDays } from '../../flowRunVertexResults/services/vertexPayloadPurge.schedule.js';
import { PlatformSettingsService } from '../../platform-settings/services/platform-settings.service.js';
import { S3ArtifactStore } from '../../artifacts/services/s3-artifact-store.service.js';
import { RunArtifactService } from '../../artifacts/services/run-artifact.service.js';
import { REAPER_IDLE_THRESHOLD_MS, RUN_EVENTS_CONSUMER_GROUP, RUN_EVENTS_CONSUMER_REDIS_CLIENT, RUN_EVENTS_STREAM_KEY, runEventsConsumerName } from '../runEvents.constants.js';
import { type StreamEntry, giveBackClaims, renewClaims, xack, xdel, xpending } from './redisStreamHelpers.js';
import { runEventForViewers } from './runEventForViewers.js';
import { STREAM_REDIS_CLIENT } from './runEvents.service.js';

/** How many entries are asked for in one round trip. */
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
const UPLOAD_WITHIN_MS = REAPER_IDLE_THRESHOLD_MS / 2;
/** Often enough that some may fail before the reaper takes an entry for abandoned. */
export const RENEW_EVERY_MS = REAPER_IDLE_THRESHOLD_MS / 5;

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

interface ContentEntry {
  id: string;
  ev: Record<string, unknown>;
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
 * The organizations take turns. One trace is read at a time, and none while the ones being
 * stored take too much memory.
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
  /** What is read or stored now. */
  private readonly active = new Set<FinishedRun>();
  private readonly consumerName = runEventsConsumerName();
  private renewTimer: NodeJS.Timeout | null = null;
  private renewing = false;
  private reading: Promise<void> | null = null;
  private readonly storing = new Set<Promise<void>>();
  private bytes = 0;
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
  async hasContent(runId: string, entryId: string): Promise<boolean> {
    const { pending, noted } = await this.contentIds(this.consumerRedis, runId, entryId);
    return noted.length > 0 || (await this.readEntries(this.consumerRedis, runId, pending)).length > 0;
  }

  /** Stores the trace in its turn and then acknowledges the entry. Never throws. */
  storeLater(run: FinishedRun): void {
    // Not acknowledged, so it comes again. One that is held here may come again too, after Redis was away for long.
    if (this.stopped || this.held.has(run.entryId)) return;
    this.held.set(run.entryId, run);
    this.queue(run.organizationId).push(run);
    this.renewTimer ??= setInterval(() => void this.renew(), RENEW_EVERY_MS).unref();
    this.next();
  }

  /** For the shutdown: finishes what has begun. What waits is left to another server, at once. */
  async drain(): Promise<void> {
    this.stopped = true;
    const waiting = [...this.waiting.values()].flat().map(({ entryId }) => entryId);
    this.waiting.clear();
    for (const id of waiting) this.held.delete(id);
    // On a connection that is away the command would wait for it. The reaper has them later then.
    if (waiting.length > 0 && isRedisReady(this.redis)) {
      await giveBackClaims(this.redis, RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, this.consumerName, REAPER_IDLE_THRESHOLD_MS, waiting).catch((err: unknown) =>
        this.logger.warn(`waiting step traces could not be given back, tried again later: ${(err as Error).message}`),
      );
    }
    await this.reading;
    await Promise.all(this.storing);
    this.stopRenewing();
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
      const mine = new Set(await renewClaims(this.redis, RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, this.consumerName, ids));
      for (const id of ids) {
        const run = this.held.get(id);
        if (mine.has(id) || !run || this.active.has(run)) continue;
        const queue = this.waiting.get(run.organizationId) ?? [];
        queue.splice(queue.indexOf(run), 1);
        if (queue.length === 0) this.waiting.delete(run.organizationId);
        this.release(run);
      }
    } catch (err) {
      this.logger.warn(`the claims on waiting step traces could not be renewed, tried again shortly: ${(err as Error).message}`);
    } finally {
      this.renewing = false;
    }
  }

  private next(): void {
    if (this.reading) return;
    const first = this.take();
    if (!first) return;
    this.reading = this.readWaiting(first).finally(() => {
      this.reading = null;
      // A place may have become free, or a run have come, since the last look.
      this.next();
    });
  }

  /** The next one of the organization whose turn it is, if there is room for it. */
  private take(): FinishedRun | null {
    if (this.active.size >= STORED_AT_ONCE || this.bytes >= MEMORY_BYTES) return null;
    const active = [...this.active];
    for (const [organizationId, queue] of this.waiting) {
      if (active.filter((run) => run.organizationId === organizationId).length >= STORED_AT_ONCE_FOR_ONE) continue;
      // The second end of a run waits for the first: then its trace is there already.
      const at = queue.findIndex(({ runId }) => !active.some((run) => run.runId === runId));
      if (at < 0) continue;
      const [run] = queue.splice(at, 1);
      this.waiting.delete(organizationId);
      if (queue.length > 0) this.waiting.set(organizationId, queue);
      this.active.add(run);
      return run;
    }
    return null;
  }

  private async readWaiting(first: FinishedRun): Promise<void> {
    for (let run: FinishedRun | null = first; run; run = this.take()) {
      try {
        const trace = await this.read(run);
        if (trace) {
          this.begin(run, trace);
          continue;
        }
        await this.ack(run);
      } catch (err) {
        this.failed(run, err);
      }
      this.release(run);
    }
  }

  private begin(run: FinishedRun, trace: Trace): void {
    const size = trace.body.byteLength;
    this.bytes += size;
    const storing = this.store(run, trace)
      .then(() => this.ack(run))
      .catch((err: unknown) => this.failed(run, err))
      .finally(() => {
        this.bytes -= size;
        this.storing.delete(storing);
        this.release(run);
        this.next();
      });
    this.storing.add(storing);
  }

  private async ack({ entryId }: FinishedRun): Promise<void> {
    await xack(this.redis, RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, entryId);
  }

  private failed({ runId }: FinishedRun, err: unknown): void {
    this.logger.warn(`step-trace flush failed for run ${runId}, tried again later: ${(err as Error).message}`);
  }

  /** Null when there is nothing to store, or no more. */
  private async read({ runId, organizationId, entryId }: FinishedRun): Promise<Trace | null> {
    const stored = await this.runArtifactService.findStepTraceKey(organizationId, runId);
    if (stored) {
      await this.deleteUnnamedObjects(runId, stored);
      this.logger.log(`step-trace already flushed for run runId=${runId} org=${organizationId}; skipping`);
      return null;
    }
    const { pending, noted } = await this.contentIds(this.redis, runId, entryId);
    const contentEntries = await this.readEntries(this.redis, runId, [...pending, ...noted]);
    if (contentEntries.length === 0) return null;

    // Trying again does not help, so this is no failure.
    if (!this.artifactStore.isConfigured()) {
      this.logger.warn(`step trace of run ${runId} is not kept: KF_S3_BUCKET is not set`);
      return null;
    }

    // In the order of the stream = ts order.
    const jsonl = contentEntries
      .map(({ ev }) => {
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
      })
      .join('\n');
    return { body: Buffer.from(jsonl, 'utf8'), ids: contentEntries.map(({ id }) => id) };
  }

  private async store({ runId, organizationId }: FinishedRun, { body, ids }: Trace): Promise<void> {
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

    const destination = await this.artifactStore.upload({
      organizationId,
      flowRunId: runId,
      key,
      body,
      mimeType: 'application/x-ndjson',
      withinMs: UPLOAD_WITHIN_MS,
    });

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

  /** `own` is the key of an upload that has ended. Others may still be under way: they stay in the list. */
  private async deleteUnnamedObjects(runId: string, named: string, own = named): Promise<void> {
    const list = objectsKey(runId);
    const unnamed = (await this.redis.smembers(list)).filter((key) => key !== named);
    for (const key of unnamed) {
      // The trace is stored, so this is no reason to store it again.
      await this.artifactStore.delete(key).catch((err: unknown) => this.logger.warn(`the unused object ${key} could not be deleted: ${(err as Error).message}`));
    }
    await this.redis.srem(list, named, own);
  }

  private async contentIds(redis: Redis, runId: string, finishedId: string): Promise<{ pending: string[]; noted: string[] }> {
    // Another replica may still be at work on an entry of this run. The group delivers in
    // order, so it is then pending; and what is no longer pending is in the index. So the
    // pending ones first, then the index.
    const pending: string[] = [];
    let start = '-';
    for (;;) {
      const page = await xpending(redis, RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, start, finishedId, FETCH_CHUNK);
      // Those held here are ends of runs. There can be many.
      pending.push(...page.map(([id]) => id).filter((id) => !this.held.has(id)));
      if (page.length < FETCH_CHUNK) break;
      start = `(${page[page.length - 1][0]}`;
    }
    return { pending, noted: await redis.smembers(contentIndexKey(runId)) };
  }

  /** Those of these entries that are content of the run. */
  private async readEntries(redis: Redis, runId: string, ids: string[]): Promise<ContentEntry[]> {
    const sorted = [...new Set(ids)].sort(byStreamId);
    const content: ContentEntry[] = [];
    for (let i = 0; i < sorted.length; i += FETCH_CHUNK) {
      const pipeline = redis.pipeline();
      for (const id of sorted.slice(i, i + FETCH_CHUNK)) pipeline.xrange(RUN_EVENTS_STREAM_KEY, id, id);
      for (const [err, reply] of (await pipeline.exec()) ?? []) {
        if (err) throw err;
        // Empty when the entry was trimmed away.
        for (const [id, fields] of reply as StreamEntry[]) {
          const eventIdx = fields.indexOf('event');
          if (eventIdx < 0) continue;
          let ev: Record<string, unknown>;
          try {
            ev = JSON.parse(fields[eventIdx + 1]) as Record<string, unknown>;
          } catch {
            continue;
          }
          if (ev.category === 'content' && ev.runId === runId) content.push({ id, ev });
        }
      }
    }
    return content;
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
