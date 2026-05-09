import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ConnectorInstance, SecretRef, SecretAccessActorTypeENUM, SecretAccessSourceENUM } from '@kineticflux/shared-dto';
import { VaultClient } from '../../secretRefs/services/vault.client';

/**
 * Shape returned by `resolveS3Credentials`. The runner stores this in a
 * per-worker-process Map keyed by `connectorInstanceId` so only one fetch
 * occurs per unique destination per process lifetime.
 *
 * Non-secret fields (region, bucket, endpoint) come from
 * `ConnectorInstance.metadata` jsonb. The secret fields
 * (accessKeyId, secretAccessKey) are decrypted from Vault via the
 * connected SecretRef.
 */
export interface ResolvedS3Credentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly region: string;
  readonly bucket: string;
  readonly endpoint?: string;
}

/**
 * Expected shape of `ConnectorInstance.metadata` for an S3 connector.
 * Operators populate this when creating the connector instance.
 */
interface S3ConnectorMetadata {
  region?: unknown;
  bucket?: unknown;
  endpoint?: unknown;
}

/**
 * Expected JSON stored in Vault for an S3 connector instance's SecretRef.
 */
interface S3VaultSecret {
  accessKeyId?: unknown;
  secretAccessKey?: unknown;
}

/**
 * Internal service used exclusively by the runner-facing endpoint
 * `GET /internal/connector-instances/:id/resolved-credentials`.
 *
 * Resolves S3 credentials for a given `connectorInstanceId` without
 * requiring an `organizationId` — this is intentional because the runner
 * calls this endpoint with only an instance id (it does not carry the
 * org context at credential-fetch time). Access is guarded at the
 * transport level by `InternalRunnerGuard` (SVC_INTERNAL_TOKEN bearer).
 *
 * Only S3 connector instances are accepted; any other vendor results in
 * a 400 BadRequestException so we never inadvertently expose non-S3 creds.
 *
 * See: meta/docs/superpowers/specs/2026-05-08-artifact-storage-design.md §6.3
 */
@Injectable()
export class ConnectorInstanceInternalService {
  private readonly logger = new Logger(ConnectorInstanceInternalService.name);

  constructor(
    @InjectRepository(ConnectorInstance, 'read')
    private readonly instanceRead: Repository<ConnectorInstance>,
    @InjectRepository(SecretRef, 'read')
    private readonly secretRefRead: Repository<SecretRef>,
    private readonly vault: VaultClient,
  ) {}

  async resolveS3Credentials(connectorInstanceId: string): Promise<ResolvedS3Credentials> {
    // Lookup the instance (no org-scoping — internal path, guarded by InternalRunnerGuard)
    const instance = await this.instanceRead.findOne({
      where: { connectorInstanceId },
      relations: ['connector'],
    });

    if (!instance) {
      throw new NotFoundException(`ConnectorInstance ${connectorInstanceId} not found`);
    }

    // Safety gate: only hand out S3 credentials via this endpoint
    const vendor = instance.connector?.vendor;
    if (vendor !== 's3') {
      this.logger.warn(
        `ConnectorInstanceInternalService: refused credential resolution for non-S3 vendor='${vendor}' connectorInstanceId=${connectorInstanceId}`,
      );
      throw new BadRequestException(
        `Credential resolution is only supported for S3 connector instances (vendor='${vendor}')`,
      );
    }

    if (!instance.secretRefId) {
      throw new BadRequestException(
        `ConnectorInstance ${connectorInstanceId} has no associated SecretRef — cannot resolve S3 credentials`,
      );
    }

    // Resolve the SecretRef
    const secretRef = await this.secretRefRead.findOne({
      where: { secretRefId: instance.secretRefId },
    });
    if (!secretRef) {
      throw new NotFoundException(
        `SecretRef ${instance.secretRefId} for ConnectorInstance ${connectorInstanceId} not found`,
      );
    }

    // Decrypt from Vault
    let rawValue: string;
    try {
      rawValue = await this.vault.read(secretRef.vaultPath, {
        organizationId: instance.organizationId,
        secretRefId: secretRef.secretRefId,
        actorType: SecretAccessActorTypeENUM.SYSTEM,
        actorId: 'runner-s3-resolver',
        source: SecretAccessSourceENUM.RUNNER,
      });
    } catch (err) {
      this.logger.error(
        `Failed to read Vault secret for ConnectorInstance ${connectorInstanceId}: ${(err as Error).message}`,
      );
      throw err;
    }

    // Parse Vault JSON
    let parsed: S3VaultSecret;
    try {
      parsed = JSON.parse(rawValue) as S3VaultSecret;
    } catch {
      throw new BadRequestException(
        `Vault secret for ConnectorInstance ${connectorInstanceId} is not valid JSON`,
      );
    }

    if (typeof parsed.accessKeyId !== 'string' || typeof parsed.secretAccessKey !== 'string') {
      throw new BadRequestException(
        `Vault secret for ConnectorInstance ${connectorInstanceId} is missing accessKeyId or secretAccessKey`,
      );
    }

    // Pull non-secret config from metadata jsonb
    const meta = (instance.metadata ?? {}) as S3ConnectorMetadata;

    if (typeof meta.region !== 'string' || !meta.region) {
      throw new BadRequestException(
        `ConnectorInstance ${connectorInstanceId} metadata.region is missing or not a string`,
      );
    }

    if (typeof meta.bucket !== 'string' || !meta.bucket) {
      throw new BadRequestException(
        `ConnectorInstance ${connectorInstanceId} metadata.bucket is missing or not a string`,
      );
    }

    const result: ResolvedS3Credentials = {
      accessKeyId: parsed.accessKeyId,
      secretAccessKey: parsed.secretAccessKey,
      region: meta.region,
      bucket: meta.bucket,
    };

    if (typeof meta.endpoint === 'string' && meta.endpoint) {
      return { ...result, endpoint: meta.endpoint };
    }

    return result;
  }
}
