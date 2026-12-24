import { BadRequestException, type HttpException, ServiceUnavailableException } from '@nestjs/common';
import type { CredentialSchemaDTO } from '@kineticflux/shared-dto';
import { isTransientMintError } from '../mintErrorClassifier.js';
import { CONNECTOR_HOST_NOT_ALLOWED } from '../../services/credentialSsrfGuard.service.js';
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
/** 400 of the credential endpoints with a `userMessage` that the runner shows in the run (runner-238-01). */
export const CONNECTION_NOT_USABLE = 'CONNECTION_NOT_USABLE';

/** Credentials that a person must enter again, or a connection to change; `forUser` says how. */
export class ReconnectException extends BadRequestException {
  constructor(
    message: string,
    readonly forUser: string,
    options?: { cause: Error },
  ) {
    super(message, options);
  }
}

/**
 * Gives every 400 for a connection a text for the user. `message` can hold what the vendor answered,
 * and the runner drops it for that reason, so the text is made here and says nothing of it. Of the
 * refusals with a code of their own, the runner shows only that of a host that is not allowed.
 */
export function withTextForUser(err: unknown, vendorName: string, connectionName: string): unknown {
  if (!(err instanceof BadRequestException)) return err;
  const response = err.getResponse();
  const code = typeof response === 'object' && 'code' in response ? response.code : undefined;
  if (code === CONNECTION_NOT_USABLE || code === CONNECTOR_HOST_NOT_ALLOWED) return err;
  const what =
    err instanceof ReconnectException
      ? err.forUser
      : code === undefined
        ? 'Its credentials are incomplete or were not accepted. Open the connection, check or enter them again, and test it.'
        : 'One of its settings is not valid. Open the connection, check the address and the other settings, and test it.';
  return new BadRequestException({ statusCode: 400, code: CONNECTION_NOT_USABLE, message: err.message, userMessage: `The ${vendorName} connection "${connectionName}" cannot be used. ${what}` }, { cause: err });
}

/** Why a token could not be renewed, for the person who tests the connection: never what the vendor answered, nor an id (svc-1009-07). */
export function reasonForUser(err: HttpException, vendorName: string, connectionName: string): string {
  const response = (withTextForUser(err, vendorName, connectionName) as HttpException).getResponse();
  if (typeof response === 'object') {
    const { userMessage, code, message } = response as { userMessage?: string; code?: string; message?: string };
    if (userMessage) return userMessage;
    // One with a code is of svc itself, and written for people.
    if (code && message) return message;
  }
  return `The access to ${vendorName} could not be renewed just now. Try again in a moment.`;
}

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
