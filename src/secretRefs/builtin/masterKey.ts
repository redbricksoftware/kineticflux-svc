import { createCipheriv, createDecipheriv, createSecretKey, hkdfSync, type KeyObject, randomBytes } from 'node:crypto';

/** The first byte of everything that is sealed here. Another way to seal gets another number, so that both can be read. */
const FORMAT = 1;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

/** What something sealed belongs to: its kind, organization, name, version. It opens only with exactly the same. */
export type Belonging = readonly [kind: string, ...of: Array<string | number | null>];

/** It was changed, or stands in the place of something else, or the key is another one. */
export class CannotOpenError extends Error {
  constructor() {
    super('it was changed, belongs elsewhere, or is under another key');
  }
}

const additionalData = (belongsTo: Belonging): Buffer => Buffer.from(JSON.stringify(['kf-secret-store', FORMAT, ...belongsTo]));

/** AES-256-GCM with a fresh random nonce: format, nonce, ciphertext, tag. */
export function seal(key: KeyObject | Buffer, plaintext: Buffer, belongsTo: Belonging): Buffer {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce).setAAD(additionalData(belongsTo));
  return Buffer.concat([Buffer.of(FORMAT), nonce, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
}

export function open(key: KeyObject | Buffer, sealed: Buffer, belongsTo: Belonging): Buffer {
  const start = 1 + NONCE_BYTES;
  if (sealed.length < start + TAG_BYTES || sealed[0] !== FORMAT) throw new CannotOpenError();
  const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(1, start), { authTagLength: TAG_BYTES }).setAAD(additionalData(belongsTo));
  decipher.setAuthTag(sealed.subarray(-TAG_BYTES));
  try {
    return Buffer.concat([decipher.update(sealed.subarray(start, -TAG_BYTES)), decipher.final()]);
  } catch {
    throw new CannotOpenError();
  }
}

/** The data key of an organization, or of the platform when it is null, as the database has it. */
export interface WrappedDataKey {
  dataKeyId: string;
  organizationId: string | null;
  masterKeyId: string;
  wrappedKey: Buffer;
}

/**
 * The key that the operator keeps outside the database. It only wraps data keys,
 * so changing it means to wrap those again, and no value is touched.
 *
 * `id` is computed from the key, and does not reveal it. It tells a wrong key
 * before anything is decrypted with it.
 */
export class MasterKey {
  readonly id: string;
  /** A KeyObject: unlike a Buffer, it shows nothing when it is logged. */
  readonly #wrapping: KeyObject;

  /** Takes the bytes over, and overwrites them. */
  constructor(bytes: Buffer) {
    const derive = (use: string, length: number) => Buffer.from(hkdfSync('sha256', bytes, Buffer.alloc(0), `kf-secret-store ${use}`, length));
    this.id = derive('id', 8).toString('hex');
    this.#wrapping = createSecretKey(derive('wrapping', 32));
    bytes.fill(0);
  }

  wrap(dataKey: Buffer, { dataKeyId, organizationId }: Pick<WrappedDataKey, 'dataKeyId' | 'organizationId'>): WrappedDataKey {
    return { dataKeyId, organizationId, masterKeyId: this.id, wrappedKey: seal(this.#wrapping, dataKey, ['data-key', organizationId, dataKeyId, this.id]) };
  }

  /** The caller overwrites the result when it is done. */
  unwrap({ dataKeyId, organizationId, masterKeyId, wrappedKey }: WrappedDataKey): Buffer {
    return open(this.#wrapping, wrappedKey, ['data-key', organizationId, dataKeyId, masterKeyId]);
  }
}
