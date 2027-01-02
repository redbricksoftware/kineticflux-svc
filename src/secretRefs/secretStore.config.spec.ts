import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MasterKey } from './builtin/masterKey.js';
import { NEW_MASTER_KEY, readMasterKey, secretStoreKind } from './secretStore.config.js';

const bytes = () => Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 37 + 5) % 256));
const { id } = new MasterKey(bytes());

describe('SECRET_STORE', () => {
  it('is Vault when nothing is said, because that is what older installations have', () => {
    expect(secretStoreKind({})).toBe('vault');
    expect(secretStoreKind({ SECRET_STORE: ' ' })).toBe('vault');
    expect(secretStoreKind({ SECRET_STORE: 'vault' })).toBe('vault');
    expect(secretStoreKind({ SECRET_STORE: 'builtin' })).toBe('builtin');
  });
  it.each(['Vault', 'built-in', 'postgres', 'true'])('refuses "%s"', (value) => {
    expect(() => secretStoreKind({ SECRET_STORE: value })).toThrow(`not "${value}"`);
  });
});

describe('the master key', () => {
  let folder: string;
  let file: string;
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'kf-key-'));
    file = join(folder, 'key');
  });
  afterEach(() => rmSync(folder, { recursive: true }));
  const fromFile = (content: string | Buffer, mode = 0o600) => {
    writeFileSync(file, content);
    chmodSync(file, mode);
    return readMasterKey(undefined, { SECRET_STORE_KEY_FILE: file });
  };

  it.each([
    ['base64', bytes().toString('base64')],
    ['base64 for addresses', bytes().toString('base64url')],
    ['hex', bytes().toString('hex')],
    ['hex in capitals', bytes().toString('hex').toUpperCase()],
  ])('as %s, in a file or a variable, with or without an end of line', (_name, text) => {
    expect(fromFile(text).id).toBe(id);
    expect(fromFile(`${text}\r\n`).id).toBe(id);
    expect(readMasterKey(undefined, { SECRET_STORE_KEY: `${text}\n` }).id).toBe(id);
  });
  it('as 32 bytes in a file', () => {
    expect(fromFile(bytes()).id).toBe(id);
  });

  it.each([
    ['nothing', ''],
    ['too short', bytes().subarray(1).toString('base64')],
    ['too long', Buffer.concat([bytes(), bytes()]).toString('base64')],
    ['a password', 'correct horse battery staple'],
    ['a huge file', Buffer.alloc(5_000_000, 65)],
  ])('refuses %s, and does not repeat it', (_name, content) => {
    let message = '';
    try {
      fromFile(content);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain('must be 32 bytes');
    if (content.length > 0) expect(message).not.toContain(content.toString().slice(0, 12));
  });
  it.each(['A'.repeat(43) + '=', '0'.repeat(64), 'ab'.repeat(32)])('refuses what is not random: %s', (text) => {
    expect(() => fromFile(text)).toThrow('is not random');
  });

  it.each([0o644, 0o604, 0o620, 0o660, 0o666, 0o601])('refuses a file that others can read or change: %s', (mode) => {
    expect(() => fromFile(bytes(), mode)).toThrow('chmod 600');
  });
  it.each([0o600, 0o400, 0o440, 0o640])('takes the mode %s', (mode) => {
    expect(fromFile(bytes(), mode).id).toBe(id);
  });
  it('says what is wrong with the file', () => {
    expect(() => readMasterKey(undefined, { SECRET_STORE_KEY_FILE: join(folder, 'none') })).toThrow(/The key file of SECRET_STORE_KEY_FILE, .*none, cannot be used: ENOENT/);
    chmodSync(folder, 0o700);
    expect(() => readMasterKey(undefined, { SECRET_STORE_KEY_FILE: folder })).toThrow('is not a file');
  });
  it('needs one of the two variables', () => {
    expect(() => readMasterKey(undefined, {})).toThrow('set SECRET_STORE_KEY_FILE');
    expect(() => readMasterKey(NEW_MASTER_KEY, {})).toThrow('set SECRET_STORE_NEW_KEY_FILE');
    expect(() => readMasterKey(undefined, { SECRET_STORE_KEY_FILE: 'a', SECRET_STORE_KEY: 'b' })).toThrow('not both');
  });
});
