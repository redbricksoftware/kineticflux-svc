import { InternalServerErrorException, ServiceUnavailableException } from '@nestjs/common';
import type { SecretAccessActionENUM, SecretAccessActorTypeENUM, SecretAccessSourceENUM } from '@kineticflux/shared-dto';

/*
 * The names here, and in the database, are from when HashiCorp Vault was the only
 * store: "Vault", "Transit" and "KV" stand for whichever store is in use.
 */

/**
 * Thrown by a {@link SecretStore} when an operation fails. Extends
 * InternalServerErrorException, so every existing caller keeps the exact same
 * HTTP 500 + message it got before — but it additionally carries the raw Vault
 * HTTP status in `vaultStatus`, so a caller can distinguish "secret missing"
 * (404) from other failures WITHOUT string-matching the message. See
 * `AssistConfigService.resolveForOrg`, which maps a 404 (the DB row/path exists
 * but Vault holds no value — e.g. after a dev-vault reset) to NOT_CONFIGURED
 * instead of surfacing an opaque 500.
 */
export class VaultOperationError extends InternalServerErrorException {
  constructor(
    message: string,
    readonly vaultStatus: number,
    /** What Vault refused: the access to a stored value, or something else, like using a key or a policy. */
    readonly about: 'value' | 'other' = 'value',
  ) {
    super(message);
  }
}

/**
 * Vault answered, and there is no value at the path. Not true for a 404 to
 * anything else, like a Transit engine that is not mounted: callers go on without
 * the value, and some of them then store what they have in its place.
 */
export function isVaultValueMissing(err: unknown): boolean {
  return err instanceof VaultOperationError && err.vaultStatus === 404 && err.about === 'value';
}

/** How long a caller should wait before retrying a Vault-unavailable 503. */
export const VAULT_UNAVAILABLE_RETRY_AFTER_SECONDS = 5;

/**
 * Thrown when Vault could not be REACHED (timeout, connection refused, DNS/TLS
 * failure) or answered 5xx — as opposed to answering with a decision (404 no
 * such secret, 403 denied), which stays a {@link VaultOperationError} 500.
 *
 * Being a 503 is the point (RES-SVC-5). The same Vault outage previously
 * surfaced as 503 on the PHASE2 transit path, 500 on PHASE1, and 500 on
 * `GET /internal/connector-instances/:id/resolved-credentials` — one outage,
 * three contracts, none of which told the runner whether to retry.
 *
 * Carries `vaultStatus` so the existing `vaultStatus === 404` call sites keep
 * their shape if this class ever appears where they look, and
 * `retryAfterSeconds`, which the global exception filter turns into a
 * `Retry-After` header.
 */
export class VaultUnavailableException extends ServiceUnavailableException {
  readonly retryAfterSeconds = VAULT_UNAVAILABLE_RETRY_AFTER_SECONDS;

  constructor(
    message: string,
    /** Vault's HTTP status, or 0 when no response was ever received. */
    readonly vaultStatus: number,
  ) {
    super(message);
  }
}

/** A value of a KV-v2 path, with the number of its version and when Vault made it. */
export interface StoredVersion {
  value: string | null;
  version: number;
  writtenAt: Date | null;
}

export interface AccessContext {
  // null = platform-level operation with no owning organization.
  organizationId: string | null;
  secretRefId?: string;
  actorType: SecretAccessActorTypeENUM;
  actorId: string;
  source: SecretAccessSourceENUM;
  ipAddress?: string;
}

export interface SecretAccessLogEntry extends AccessContext {
  action: SecretAccessActionENUM;
  succeeded: boolean;
  errorReason?: string;
  ts: Date;
}

// Awaited, so that the audit row is written before the operation returns (SVC-SEC-012).
export type RecordAccess = (entry: SecretAccessLogEntry) => void | Promise<void>;

/** What `kvReadVersion` says when there is no value. AssistConfigService knows it by this text. */
export const VALUE_MISSING_MESSAGE = 'Vault has no data at the requested path';

/**
 * Where the values of secrets are, and the keys that protect the keys of
 * organizations. All that svc needs of such a store, whichever it is:
 *
 *  - VALUES at a path, `orgs/<organization>/<id>`, or `connector-apps/…` and
 *    `assist/platform/…` for those of the platform. Each write makes a new
 *    version, and the last ten are kept. Deleted can be undone by who runs the
 *    store, destroyed cannot.
 *  - KEYS with versions, which never leave the store: it encrypts and decrypts
 *    with them. Always with the last version, and with every one from a limit on.
 *
 * It fails with a {@link VaultUnavailableException} when it cannot be reached, and
 * with a {@link VaultOperationError} when it refuses.
 *
 * Implementations: VaultClient, and BuiltinSecretStore in Postgres. Which one is in
 * use says SECRET_STORE. `secretStore.contract.int-spec.ts` holds both to this.
 */
export abstract class SecretStore {
  // Values. These record the access in the audit log.

  abstract read(path: string, ctx: AccessContext): Promise<string>;
  /** `read` with the version, for `writeAtVersion`. Without a value it is null; the version is 0 if there never was one. */
  abstract readWithVersion(path: string, ctx: AccessContext): Promise<StoredVersion>;
  abstract write(path: string, value: string, ctx: AccessContext): Promise<void>;
  /** Writes only when the path still has this version (0: nothing). The new version, or null when somebody else wrote meanwhile. */
  abstract writeAtVersion(path: string, value: string, version: number, ctx: AccessContext): Promise<number | null>;
  /** Hides the current version. {@link kvDeleteMetadata} and {@link destroyVersions} are for what has to be gone. */
  abstract delete(path: string, ctx: AccessContext): Promise<void>;
  /** Removes the path with all its versions for ever. Also right when there is nothing. */
  abstract kvDeleteMetadata(path: string, ctx: AccessContext, recordAccess?: RecordAccess): Promise<void>;
  /** Removes these versions for ever; the path and its count of versions stay. Passes over numbers that do not exist. */
  abstract destroyVersions(path: string, versions: number[], ctx: AccessContext): Promise<void>;

  // Values. Here the caller records the access.

  abstract kvWriteVersion(path: string, value: string): Promise<{ version: number }>;
  /** Without a version, the current one. A NotFoundException when there is no value. */
  abstract kvReadVersion(path: string, version?: number): Promise<{ value: string; version: number }>;
  abstract kvDestroyVersions(path: string, versions: number[]): Promise<void>;
  /** The number of the last version written, 0 when there is none. */
  abstract kvCurrentVersion(path: string): Promise<number>;
  /** What an earlier svc noted at a path when it migrated a secret. Only Vault can have such notes. */
  abstract kvReadCustomMetadata(path: string): Promise<Record<string, string>>;
  /** Writes the value of an old version again, as the current one. */
  async kvRollback(path: string, version: number): Promise<void> {
    const old = await this.kvReadVersion(path, version);
    await this.kvWriteVersion(path, old.value);
  }

  // Keys.

  /** Also right when the key exists. */
  abstract transitCreateKey(name: string): Promise<void>;
  abstract transitEncrypt(keyName: string, plaintext: Buffer): Promise<string>;
  /** With a token from {@link tokenCreate}, which can do nothing else. */
  abstract transitDecrypt(keyName: string, ciphertext: string, opts: { childToken: string }): Promise<Buffer>;
  abstract transitDecryptServiceToken(keyName: string, ciphertext: string): Promise<Buffer>;
  /** Adds a version, which is used from now on. */
  abstract transitRotateKey(keyName: string): Promise<void>;
  abstract transitReadLatestVersion(keyName: string): Promise<number>;
  abstract transitReadMinDecryptionVersion(keyName: string): Promise<number>;
  /** From now on, no version below this one decrypts. */
  abstract transitConfigKey(keyName: string, opts: { minDecryptionVersion?: number }): Promise<void>;
  abstract transitListKeys(): Promise<string[]>;
  /** For {@link transitDecrypt}. A store that has no tokens gives an empty one. */
  abstract tokenCreate(opts: { policies: string[]; metadata: Record<string, string>; ttlSeconds: number }): Promise<{ clientToken: string }>;
  /** An identity for an organization in the log of the store, if the store has such a thing. */
  abstract identityCreateEntity(name: string, metadata: Record<string, string>): Promise<{ entityId?: string }>;
}
