import { addAbortSignal, type Readable, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { GetObjectCommand, S3ServiceException } from '@aws-sdk/client-s3';
import { BadGatewayException, HttpException, HttpStatus, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { RunArtifact } from '@kineticflux/shared-dto/run-artifact/run-artifact.entity';
import { runEventForViewers } from '../../runEvents/services/runEventForViewers.js';
import { findWithReplicaFallback } from '../../shared/db/findWithReplicaFallback.js';
import { omittedTraceLine, RUN_SENTINEL_VERTEX_ID, STEP_TRACE_MAX_LINE_CHARS, STEP_TRACE_METADATA_KIND, stepTraceKeyOfRow } from '../artifact.constants.js';
import { S3ArtifactStore } from './s3-artifact-store.service.js';

const NOT_FOUND = 'This run has no step trace, or it has expired';

/** Each server reads so many at once, of one organization and in all. A slow reader keeps its place. */
export const READS_AT_ONCE = { organization: 5, all: 20 };
const RETRY_AFTER_SECONDS = 30;
/** Who takes less keeps a place from others. */
const LEAST_BYTES_PER_MS = 64;

const busy = (message: string) => ({ code: 'STEP_TRACE_BUSY', message, retryAfterSeconds: RETRY_AFTER_SECONDS });

function forViewers(line: string): string {
  if (line.length > STEP_TRACE_MAX_LINE_CHARS) return omittedTraceLine('too long');
  try {
    return runEventForViewers(line);
  } catch {
    // Not passed on: what is in it cannot be known.
    return omittedTraceLine('unreadable');
  }
}

/** Reads the step trace of a run from the bucket of the platform, which browsers may not ask themselves. (web-928-06) */
@Injectable()
export class StepTraceService {
  private readonly logger = new Logger(StepTraceService.name);
  private readonly reads = new Map<string, number>();
  /** What each person reads now, by run. */
  private readonly open = new Map<string, { stop: AbortController; ended: Promise<unknown> }>();
  /** Fields so that a spec can shorten them. */
  private firstByteMs = 15_000;
  /** Without anything that moves on: a store that falls silent, or a reader that takes nothing. */
  private idleMs = 30_000;
  /** For a small file; a larger one has the time that it takes at the least speed. */
  private leastMs = 30_000;
  private longestMs = 5 * 60_000;

  constructor(
    @InjectRepository(RunArtifact, 'read') private readonly artifactsRead: Repository<RunArtifact>,
    @InjectRepository(RunArtifact) private readonly artifacts: Repository<RunArtifact>,
    private readonly store: S3ArtifactStore,
  ) {}

  /**
   * Sends the lines, without the credentials in them, to what `begin` gives. It is called when
   * the first bytes are there: until then a failure can still be told to the reader, and is
   * thrown. Later the connection breaks off. `left` ends the reading, and so does the same
   * person who opens the same trace again.
   */
  async send(organizationId: string, flowRunId: string, userId: string, left: AbortSignal, begin: () => Writable): Promise<void> {
    const reading = `${flowRunId.toLowerCase()} ${userId}`;
    for (let before = this.open.get(reading); before; before = this.open.get(reading)) {
      before.stop.abort(new HttpException(busy('You have opened this step trace again elsewhere.'), HttpStatus.TOO_MANY_REQUESTS));
      await before.ended;
    }
    if (left.aborted) return;
    const giveBack = this.takePlace(organizationId);
    const stop = new AbortController();
    const ended = this.read(organizationId, flowRunId, stop, left, begin).finally(() => {
      this.open.delete(reading);
      giveBack();
    });
    this.open.set(reading, { stop, ended: ended.catch(() => undefined) });
    await ended;
  }

  private async read(organizationId: string, flowRunId: string, stop: AbortController, left: AbortSignal, begin: () => Writable): Promise<void> {
    const signal = AbortSignal.any([left, stop.signal, AbortSignal.timeout(this.longestMs)]);
    let timer: NodeJS.Timeout | undefined;
    let slowest: NodeJS.Timeout | undefined;
    const waitFor = (ms: number): void => {
      clearTimeout(timer);
      timer = setTimeout(() => stop.abort(new Error(`nothing moved for ${ms} ms`)), ms);
    };
    let begun = false;
    try {
      const key = await this.keyOf(organizationId, flowRunId);
      waitFor(this.firstByteMs);
      const { body, bytes } = await this.fetch(key, signal);
      const chunks = body[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
      let chunk = await chunks.next();
      slowest = setTimeout(() => stop.abort(new Error('it was taken too slowly')), Math.max(this.leastMs, bytes / LEAST_BYTES_PER_MS));
      const { idleMs } = this;
      const lines = async function* (): AsyncGenerator<string> {
        const decoder = new TextDecoder();
        let rest = '';
        let skipping = false;
        for (; !chunk.done; chunk = await chunks.next()) {
          // The next one is asked for when the reader has taken this one.
          waitFor(idleMs);
          const whole = decoder.decode(chunk.value, { stream: true }).split('\n');
          whole[0] = rest + whole[0];
          rest = whole.pop()!;
          const shown = whole.map(forViewers);
          if (shown.length > 0) {
            if (skipping) shown[0] = omittedTraceLine('too long');
            skipping = false;
            yield `${shown.join('\n')}\n`;
          }
          // The rest of such a line is dropped as it comes.
          skipping ||= rest.length > STEP_TRACE_MAX_LINE_CHARS;
          if (skipping) rest = '';
        }
        if (skipping) yield omittedTraceLine('too long');
        else if (rest) yield forViewers(rest);
      };
      const to = begin();
      begun = true;
      await pipeline(lines, to, { signal });
    } catch (err) {
      // Also `left` when we broke off ourselves: the connection is closed then as well.
      if (left.aborted && (!begun || ((err as Error).name === 'AbortError' && signal.reason === left.reason) || (err as NodeJS.ErrnoException).code === 'ERR_STREAM_PREMATURE_CLOSE')) return;
      if (err instanceof HttpException) throw err;
      if (!begun && err instanceof S3ServiceException && err.name === 'NoSuchKey') throw new NotFoundException(NOT_FOUND);
      const why = signal.aborted ? (signal.reason as Error) : (err as Error);
      if (!begun && why instanceof HttpException) throw why;
      if (!begun) {
        this.logger.error(`step trace of run ${flowRunId} could not be read: ${why.name}: ${why.message}`);
        throw new BadGatewayException('The step trace could not be read');
      }
      // Often the reader's doing. The pipeline has closed the connection, so they see that something is missing.
      this.logger.warn(`step trace of run ${flowRunId} broke off: ${why.name}: ${why.message}`);
    } finally {
      clearTimeout(timer);
      clearTimeout(slowest);
      // Whatever is still open to the store.
      stop.abort();
    }
  }

  private takePlace(organizationId: string): () => void {
    const org = organizationId.toLowerCase();
    const own = this.reads.get(org) ?? 0;
    if (own >= READS_AT_ONCE.organization) throw new HttpException(busy('Your organization reads too many step traces at once. Try again shortly.'), HttpStatus.TOO_MANY_REQUESTS);
    if ([...this.reads.values()].reduce((sum, n) => sum + n, 0) >= READS_AT_ONCE.all) throw new ServiceUnavailableException(busy('Too many step traces are read at once. Try again shortly.'));
    this.reads.set(org, own + 1);
    return () => {
      const left = this.reads.get(org)! - 1;
      if (left > 0) this.reads.set(org, left);
      else this.reads.delete(org);
    };
  }

  /** The key is one of this run, whatever the row says of its destination. */
  private async keyOf(organizationId: string, flowRunId: string): Promise<string> {
    const row = await findWithReplicaFallback('step_trace', this.artifactsRead, this.artifacts, (repo) =>
      repo
        .createQueryBuilder('a')
        .select(['a.runArtifactId', 'a.organizationId', 'a.flowRunId', 'a.expiresAt', 'a.checksum', 'a.destinationRef'])
        .where('a.organizationId = :organizationId AND a.flowRunId = :flowRunId', { organizationId, flowRunId })
        .andWhere('a.vertexId = :vertexId', { vertexId: RUN_SENTINEL_VERTEX_ID })
        .andWhere(`a."metadataJson"->>'kind' = :kind`, { kind: STEP_TRACE_METADATA_KIND })
        .getOne(),
    );
    if (!row || (row.expiresAt && row.expiresAt <= new Date())) throw new NotFoundException(NOT_FOUND);
    // As the database writes the ids: a client may send them in capitals.
    return stepTraceKeyOfRow(row);
  }

  private async fetch(key: string, signal: AbortSignal): Promise<{ body: Readable; bytes: number }> {
    const bucket = this.store.bucketForReaders();
    if (!bucket) throw new Error('KF_S3_BUCKET is not set');
    const { Body, ContentLength = 0 } = await bucket.s3.send(new GetObjectCommand({ Bucket: bucket.bucket, Key: key }), { abortSignal: signal });
    return { body: addAbortSignal(signal, Body as Readable), bytes: ContentLength };
  }
}
