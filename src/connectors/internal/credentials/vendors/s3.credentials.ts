import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from '../context.js';

/**
 * Shape returned for S3 connector instances. The runner stores this in a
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
 * Expected JSON stored in Vault for an S3 connector instance's SecretRef.
 */
interface S3VaultSecret {
  accessKeyId?: unknown;
  secretAccessKey?: unknown;
}

/**
 * The S3 key pair of a connector instance, plus the merged field view it came
 * from. Shared with `SignedUrlService`, which once read only the Vault half and
 * so found no accessKeyId on any connector the create path had written
 * (svc-006-01).
 */
export function readS3KeyPair(connectorInstanceId: string, instance: Pick<ConnectorInstance, 'metadata'>, parsed: S3VaultSecret): { accessKeyId: string; secretAccessKey: string; merged: Record<string, unknown> } {
  // Post-Task-3: schema-driven `splitCredsByClassification` puts secret-typed
  // fields (password/file/pem) in vault and everything else in metadata. The
  // two objects are disjoint by construction, so a single merged view lets
  // each field be read from wherever the classifier placed it. Vault wins on
  // any (defensive) overlap so a regression that double-stores a secret can
  // never leak the metadata copy.
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...(parsed as Record<string, unknown>) };

  if (typeof merged.accessKeyId !== 'string' || !merged.accessKeyId) {
    throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing accessKeyId`);
  }
  if (typeof merged.secretAccessKey !== 'string' || !merged.secretAccessKey) {
    throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing secretAccessKey`);
  }
  return { accessKeyId: merged.accessKeyId, secretAccessKey: merged.secretAccessKey, merged };
}

function materialiseS3(connectorInstanceId: string, instance: ConnectorInstance, parsed: S3VaultSecret): ResolvedS3Credentials {
  const { accessKeyId, secretAccessKey, merged } = readS3KeyPair(connectorInstanceId, instance, parsed);

  if (typeof merged.region !== 'string' || !merged.region) {
    throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.region is missing or not a string`);
  }
  if (typeof merged.bucket !== 'string' || !merged.bucket) {
    throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.bucket is missing or not a string`);
  }

  const result: ResolvedS3Credentials = {
    accessKeyId,
    secretAccessKey,
    region: merged.region,
    bucket: merged.bucket,
  };

  if (typeof merged.endpoint === 'string' && merged.endpoint) {
    return { ...result, endpoint: merged.endpoint };
  }

  return result;
}

export const s3Entries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.S3_ACCESS_KEY,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.S3_ACCESS_KEY, creds: materialiseS3(ctx.connectorInstanceId, ctx.instance, ctx.parsed) }),
  },
];
