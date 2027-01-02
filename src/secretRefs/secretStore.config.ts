import { readFileSync, statSync } from 'node:fs';
import { MasterKey } from './builtin/masterKey.js';

export type SecretStoreKind = 'vault' | 'builtin';

/**
 * Which store has the secrets. Vault when nothing is said: that is what every
 * installation from before there was a choice has, and none of them says so. A new
 * one that wants the built-in store says it (the compose files do).
 */
export function secretStoreKind(env: NodeJS.ProcessEnv = process.env): SecretStoreKind {
  const kind = env.SECRET_STORE?.trim() || 'vault';
  if (kind === 'vault' || kind === 'builtin') return kind;
  throw new Error(`SECRET_STORE must be "builtin" (encrypted in Postgres) or "vault" (HashiCorp Vault), not "${kind}".`);
}

const KEY_BYTES = 32;
const HOW_TO_MAKE_ONE = 'Make one with `openssl rand -base64 32`, and keep a copy of it apart from the backups of the database: without it the secrets are lost.';

/** The names of the two variables that can give a key, of which one must be set. */
export interface KeyVariables {
  file: string;
  value: string;
}
export const MASTER_KEY: KeyVariables = { file: 'SECRET_STORE_KEY_FILE', value: 'SECRET_STORE_KEY' };
export const NEW_MASTER_KEY: KeyVariables = { file: 'SECRET_STORE_NEW_KEY_FILE', value: 'SECRET_STORE_NEW_KEY' };

export function readMasterKey({ file, value }: KeyVariables = MASTER_KEY, env: NodeJS.ProcessEnv = process.env): MasterKey {
  const path = env[file]?.trim();
  const text = env[value]?.trim();
  if (path && text) throw new Error(`Set ${file} or ${value}, not both.`);
  if (text) return new MasterKey(decodeKey(Buffer.from(text), value));
  if (path) return new MasterKey(decodeKey(readKeyFile(path, file), file));
  throw new Error(`The built-in secret store needs a key: set ${file} to a file with 32 random bytes, or ${value} to the key itself. ${HOW_TO_MAKE_ONE}`);
}

function readKeyFile(path: string, variable: string): Buffer {
  try {
    const stat = statSync(path);
    // A pipe or device could be read only once, or never end.
    if (!stat.isFile()) throw new Error('it is not a file');
    const { mode } = stat;
    // The group may read: that is how Kubernetes gives a file to a user that is not root. Windows has no such bits.
    if (process.platform !== 'win32' && (mode & 0o027) !== 0) {
      throw new Error(`others can read or change it (its mode is ${(mode & 0o777).toString(8).padStart(3, '0')}). Run \`chmod 600\` on it; for a Kubernetes secret set \`defaultMode: 0440\``);
    }
    return readFileSync(path);
  } catch (err) {
    throw new Error(`The key file of ${variable}, ${path}, cannot be used: ${(err as Error).message}.`, { cause: err });
  }
}

/** The 32 bytes as base64, as hex, or as they are. The message never has any of it. */
function decodeKey(content: Buffer, source: string): Buffer {
  const text = content.toString('latin1').trim();
  const key = /^[0-9a-f]{64}$/i.test(text) ? Buffer.from(text, 'hex') : /^[A-Za-z0-9+/_-]{43}=?$/.test(text) ? Buffer.from(text, 'base64') : content;
  if (key.length !== KEY_BYTES) throw new Error(`The key in ${source} must be 32 bytes, written as base64 (44 characters) or hex (64 characters). ${HOW_TO_MAKE_ONE}`);
  // "AAAA…" and the like: somebody has filled in the form of a key.
  if (new Set(key).size < 8) throw new Error(`The key in ${source} is not random. ${HOW_TO_MAKE_ONE}`);
  return key;
}

/** Before anything else is started, so that a wrong setting is the only thing the log shows. */
export function assertSecretStoreConfig(): void {
  if (secretStoreKind() === 'builtin') readMasterKey();
}
