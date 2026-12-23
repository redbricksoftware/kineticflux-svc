import type { Readable } from 'node:stream';
import { once } from 'node:events';
import { GetObjectCommand, S3ServiceException } from '@aws-sdk/client-s3';
import { BadGatewayException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { RunArtifact } from '@kineticflux/shared-dto/run-artifact/run-artifact.entity';
import { findWithReplicaFallback } from '../../shared/db/findWithReplicaFallback.js';
import { RUN_SENTINEL_VERTEX_ID, STEP_TRACE_METADATA_KIND, stepTraceKey } from '../artifact.constants.js';
import { S3ArtifactStore } from './s3-artifact-store.service.js';

const NOT_FOUND = 'This run has no step trace, or it has expired';

/** Reads the step trace of a run from the bucket of the platform, which browsers may not ask themselves. (web-928-06) */
@Injectable()
export class StepTraceService {
  private readonly logger = new Logger(StepTraceService.name);

  constructor(
    @InjectRepository(RunArtifact, 'read') private readonly artifactsRead: Repository<RunArtifact>,
    @InjectRepository(RunArtifact) private readonly artifacts: Repository<RunArtifact>,
    private readonly store: S3ArtifactStore,
  ) {}

  /**
   * The file, with its first bytes there: until then a failure can still be told to the
   * reader. The key is that of this run, whatever the row says. `signal` ends the reading.
   */
  async open(organizationId: string, flowRunId: string, signal: AbortSignal): Promise<{ body: Readable; bytes: number | undefined }> {
    const row = await findWithReplicaFallback('step_trace', this.artifactsRead, this.artifacts, (repo) =>
      repo
        .createQueryBuilder('a')
        .select(['a.runArtifactId', 'a.expiresAt'])
        .where('a.organizationId = :organizationId AND a.flowRunId = :flowRunId', { organizationId, flowRunId })
        .andWhere('a.vertexId = :vertexId', { vertexId: RUN_SENTINEL_VERTEX_ID })
        .andWhere(`a."metadataJson"->>'kind' = :kind`, { kind: STEP_TRACE_METADATA_KIND })
        .getOne(),
    );
    if (!row || (row.expiresAt && row.expiresAt <= new Date())) throw new NotFoundException(NOT_FOUND);

    let body: Readable | undefined;
    try {
      const platform = this.store.platformBucket();
      if (!platform) throw new Error('KF_S3_BUCKET is not set');
      const object = await platform.s3.send(new GetObjectCommand({ Bucket: platform.bucket, Key: stepTraceKey(organizationId, flowRunId) }), { abortSignal: signal });
      body = object.Body as Readable;
      await once(body, 'readable', { signal });
      return { body, bytes: object.ContentLength };
    } catch (err) {
      body?.destroy();
      if (err instanceof S3ServiceException && err.name === 'NoSuchKey') throw new NotFoundException(NOT_FOUND);
      if (!signal.aborted) this.logger.error(`step trace of run ${flowRunId} could not be read: ${(err as Error).name}: ${(err as Error).message}`);
      throw new BadGatewayException('The step trace could not be read');
    }
  }
}
