import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import type { CredentialSchemaDTO } from '@kineticflux/shared-dto';
import { isTransientMintError } from '../mintErrorClassifier.js';
import { isVaultField } from '../../utils/vaultField.util.js';

/**
 * Read a string field off a ConnectorInstance.metadata record without an unsafe
 * `as string` cast. `metadata` is typed `Record<string, unknown> | null`, so the
 * value is `unknown` — this narrows it to `string | undefined`, returning
 * undefined for null metadata, a missing key, or a non-string value. Lets the
 * caller throw its own actionable error instead of trusting an `as string` that
 * will crash at runtime if the svc-authored metadata is wrong or an attacker
 * sent a non-string value.
 */
export function readMetadataString(metadata: Record<string, unknown> | null, key: string): string | undefined {
  const value = metadata?.[key];
  return typeof value === 'string' ? value : undefined;
}

/**
 * Verify a merged credential field exists and is a non-empty string, throwing
 * if not. Infer the source location (vault secret vs. metadata vs. credsJson)
 * from the credential schema for a clearer error message. Used to fail fast on
 * common missing-field bugs when materialising credentials.
 */
export function requireFieldFromMerged(connectorInstanceId: string, schema: CredentialSchemaDTO, merged: Record<string, unknown>, key: string): string {
  const value = merged[key];
  if (typeof value !== 'string' || value.trim() === '') {
    const field = schema.fields.find((f) => f.key === key);
    const location = field ? (isVaultField(field) ? 'vault secret' : 'metadata') : 'credsJson';
    throw new BadRequestException(`ConnectorInstance ${connectorInstanceId}: missing or invalid \`${key}\` on ${location}`);
  }
  return value;
}

export function throwClassifiedMintError(vendor: string, connectorInstanceId: string, err: unknown): never {
  const msg = err instanceof Error ? err.message : String(err);
  if (isTransientMintError(err)) {
    throw new ServiceUnavailableException(`${vendor} token mint temporarily unavailable for ConnectorInstance ${connectorInstanceId}: ${msg}`);
  }
  throw new BadRequestException(`${vendor} token mint failed for ConnectorInstance ${connectorInstanceId}: ${msg}`);
}

export function parseEpochMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value) {
    const asNum = Number(value);
    if (Number.isFinite(asNum)) return asNum;
    const asDate = Date.parse(value);
    if (Number.isFinite(asDate)) return asDate;
  }
  return undefined;
}
