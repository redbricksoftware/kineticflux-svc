import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from '../context.js';

/**
 * Credential shape for an Azure Blob Storage ConnectorInstance
 * (authType=AZURE_BLOB_KEY). accountName comes from metadata; accountKey
 * comes from Vault. Mirrors ResolvedS3Credentials.
 */
export interface ResolvedAzureBlobCredentials {
  readonly accountName: string;
  readonly accountKey: string;
}

/**
 * Credential shape for an Azure Cosmos DB ConnectorInstance
 * (authType=AZURE_COSMOS_KEY). endpoint is non-sensitive and lives on
 * instance.metadata; key is the Vault-backed master key.
 * The `@azure/cosmos` SDK signs outbound requests locally using HMAC-SHA256 —
 * no JIT token mint.
 */
export interface ResolvedAzureCosmosCredentials {
  readonly endpoint: string;
  readonly key: string;
}

function materialiseAzureBlob(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedAzureBlobCredentials {
  const accountKey = parsed.accountKey;
  if (typeof accountKey !== 'string' || !accountKey) {
    throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing accountKey`);
  }
  const meta = (instance.metadata ?? {}) as { accountName?: unknown };
  if (typeof meta.accountName !== 'string' || !meta.accountName) {
    throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.accountName is missing or not a string`);
  }
  return { accountName: meta.accountName, accountKey };
}

function materialiseAzureCosmos(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedAzureCosmosCredentials {
  // endpoint is type=text in the credential schema → instance.metadata (non-sensitive).
  // key is type=password → Vault payload (parsed). Vault wins on collision so a
  // regression that double-stores the key can never leak the metadata copy.
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

  if (typeof merged.endpoint !== 'string' || !merged.endpoint) {
    throw new BadRequestException(`Azure Cosmos DB ConnectorInstance ${connectorInstanceId} is missing endpoint on metadata`);
  }
  if (typeof merged.key !== 'string' || !merged.key) {
    throw new BadRequestException(`Azure Cosmos DB vault secret for ConnectorInstance ${connectorInstanceId} is missing key`);
  }

  return {
    endpoint: merged.endpoint,
    key: merged.key,
  };
}

export const azureEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.AZURE_BLOB_KEY,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.AZURE_BLOB_KEY, creds: materialiseAzureBlob(ctx.connectorInstanceId, ctx.instance, ctx.parsed) }),
  },
  {
    authType: ConnectorAuthTypeENUM.AZURE_COSMOS_KEY,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.AZURE_COSMOS_KEY, creds: materialiseAzureCosmos(ctx.connectorInstanceId, ctx.instance, ctx.parsed) }),
  },
];
