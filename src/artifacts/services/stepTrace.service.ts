import { addAbortSignal, type Readable, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { GetObjectCommand, S3ServiceException } from '@aws-sdk/client-s3';
import { BadGatewayException, HttpException, HttpStatus, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { RunArtifact } from '@kineticflux/shared-dto/run-artifact/run-artifact.entity';
import { runEventForViewers } from '../../runEvents/services/runEventForViewers.js';
import { findWithReplicaFallback } from '../../shared/db/findWithReplicaFallback.js';
import { RUN_SENTINEL_VERTEX_ID, STEP_TRACE_METADATA_KIND, stepTraceKey } from '../artifact.constants.js';
import { S3ArtifactStore } from './s3-artifact-store.service.js';

const NOT_FOUND = 'This run has no step trace, or it has expired';

/** Each server reads so many at once, of one organization and in all. A slow reader keeps its place. */
export const READS_AT_ONCE = { organization: 5, all: 20 };
const RETRY_AFTER_SECONDS = 30;
/** Far more than a step gives; what is longer is not read into memory. */
const MAX_LINE_CHARS = 16 * 1024 * 1024;

/** Reads the step trace of a run from the bucket of the platform, which browsers may not ask themselves. (web-928-06) */
@Injectable()
export class StepTraceService {
  private readonly logger = new Logger(StepTraceService.name);
  private readonly reads = new Map<string, number>();
  /** Fields so that a spec can shorten them. */
  private firstByteMs = 15_000;
  /** Without anything that moves on: a store that falls silent, or a reader that takes nothing. */
  private idleMs = 30_000;
  private longestMs = 5 * 60_000;

  constructor(
    @InjectRepository(RunArtifact, 'read') private readonly artifactsRead: Repository<RunArtifact>,
    @InjectRepository(RunArtifact) private readonly artifacts: Repository<RunArtifact>,
    private readonly store: S3ArtifactStore,
  ) {}

  /**
   * Sends the lines, without the credentials in them, to what `begin` gives. It is called when
   * the first bytes are there: until then a failure can still be told to the reader, and is
   * thrown. Later the connection breaks off. `left` ends the reading.
   */
  async send(organizationId: string, flowRunId: string, left: AbortSignal, begin: () => Writable): Promise<void> {
    const giveBack = this.takePlace(organizationId);
    const idle = new AbortController();
    const signal = AbortSignal.any([left, idle.signal, AbortSignal.timeout(this.longestMs)]);
    let timer: NodeJS.Timeout | undefined;
    const waitFor = (ms: number): void => {
      clearTimeout(timer);
      timer = setTimeout(() => idle.abort(new Error(`nothing moved for ${ms} ms`)), ms);
    };
    let begun = false;
    try {
      const key = await this.keyOf(organizationId, flowRunId);
      waitFor(this.firstByteMs);
      const chunks = (await this.open(key, signal))[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
      let chunk = await chunks.next();
      const { idleMs } = this;
      const lines = async function* (): AsyncGenerator<string> {
        const decoder = new TextDecoder();
        let rest = '';
        for (; !chunk.done; chunk = await chunks.next()) {
          // The next one is asked for when the reader has taken this one.
          waitFor(idleMs);
          const whole = (rest + decoder.decode(chunk.value, { stream: true })).split('\n');
          rest = whole.pop()!;
          if (rest.length > MAX_LINE_CHARS) throw new Error('a line is too long');
          if (whole.length > 0) yield `${whole.map(runEventForViewers).join('\n')}\n`;
        }
        if (rest) yield runEventForViewers(rest);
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
      if (!begun) {
        this.logger.error(`step trace of run ${flowRunId} could not be read: ${why.name}: ${why.message}`);
        throw new BadGatewayException('The step trace could not be read');
      }
      // Often the reader's doing. The pipeline has closed the connection, so they see that something is missing.
      this.logger.warn(`step trace of run ${flowRunId} broke off: ${why.name}: ${why.message}`);
    } finally {
      clearTimeout(timer);
      // Whatever is still open to the store.
      idle.abort();
      giveBack();
    }
  }

  private takePlace(organizationId: string): () => void {
    const busy = (message: string) => ({ code: 'STEP_TRACE_BUSY', message, retryAfterSeconds: RETRY_AFTER_SECONDS });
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

  /** The key is that of this run, whatever the row says of its destination. */
  private async keyOf(organizationId: string, flowRunId: string): Promise<string> {
    const row = await findWithReplicaFallback('step_trace', this.artifactsRead, this.artifacts, (repo) =>
      repo
        .createQueryBuilder('a')
        .select(['a.runArtifactId', 'a.organizationId', 'a.flowRunId', 'a.expiresAt'])
        .where('a.organizationId = :organizationId AND a.flowRunId = :flowRunId', { organizationId, flowRunId })
        .andWhere('a.vertexId = :vertexId', { vertexId: RUN_SENTINEL_VERTEX_ID })
        .andWhere(`a."metadataJson"->>'kind' = :kind`, { kind: STEP_TRACE_METADATA_KIND })
        .getOne(),
    );
    if (!row || (row.expiresAt && row.expiresAt <= new Date())) throw new NotFoundException(NOT_FOUND);
    // As the database writes the ids: a client may send them in capitals.
    return stepTraceKey(row.organizationId, row.flowRunId);
  }

  private async open(key: string, signal: AbortSignal): Promise<Readable> {
    const bucket = this.store.bucketForReaders();
    if (!bucket) throw new Error('KF_S3_BUCKET is not set');
    const { Body } = await bucket.s3.send(new GetObjectCommand({ Bucket: bucket.bucket, Key: key }), { abortSignal: signal });
    return addAbortSignal(signal, Body as Readable);
  }
}
