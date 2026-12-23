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
 * would silently coerce e.g. a number to a bad URL.
 */
export function readMetadataString(metadata: Record<string, unknown> | null, key: string): string | undefined {
  const value = metadata?.[key];
  return typeof value === 'string' ? value : undefined;
}

/**
 * Pull a required string field out of the merged metadata + vault view. If
 * the value is absent or empty, throw `BadRequestException` naming both the
 * field key and the expected storage location ('metadata' vs 'vault secret').
 * Location is DERIVED from the schema's field `type` so new vendors do NOT
 * need a hand-coded location map — the schema is the single source of truth.
 *
 * If the field key isn't found in the schema at all (regression / drift),
 * the location falls back to the generic 'credsJson' so the error is still
 * actionable.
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

/**
 * Classify a JIT token-mint failure (M16). The token services throw a plain
 * Error whose message encodes the failure cause:
 *   - "Unable to reach …"          → transport/network failure (transient)
 *   - "returned HTTP 5xx"          → upstream IdP outage           (transient)
 *   - "returned HTTP 4xx" / other  → genuine invalid-cred / config (caller's fault)
 *
 * Transient failures must surface as 503 (retryable) so a downstream run
 * retries rather than permanently failing on a momentary IdP blip; genuine
 * credential problems stay 400. Never reuses `err` as the cause (it may carry
 * the secret in its message) — we rebuild a redacted message upstream already.
 */
export function throwClassifiedMintError(vendor: string, connectorInstanceId: string, err: unknown): never {
  const msg = err instanceof Error ? err.message : String(err);
  if (isTransientMintError(err)) {
    throw new ServiceUnavailableException(`${vendor} token mint temporarily unavailable for ConnectorInstance ${connectorInstanceId}: ${msg}`);
  }
  throw new BadRequestException(`${vendor} token mint failed for ConnectorInstance ${connectorInstanceId}: ${msg}`);
}

/**
 * How long before its expiry a stored token is renewed. Longer than the runner keeps a
 * resolved credential (15 minutes), so a token cannot expire while a run holds it.
 */
export const TOKEN_EXPIRY_SAFETY_MS = 20 * 60 * 1000;

/** Coerce a stored `accessTokenExpiresAt` (epoch ms number, or ISO/number string) to epoch ms. */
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
