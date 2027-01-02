import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MASTER_KEY, readMasterKey } from '../secretRefs/secretStore.config.js';
import { prepareSecrets } from './secretFiles.js';

describe('the secrets of an installation', () => {
  let root: string;
  let secrets: string;
  let database: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'kf-secret-files-'));
    [secrets, database] = [join(root, 'secrets'), join(root, 'database')];
    mkdirSync(secrets);
    mkdirSync(database);
  });
  afterEach(() => rmSync(root, { recursive: true }));

  const files = (): Record<string, string> =>
    Object.fromEntries(
      readdirSync(secrets, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name))
        .map((path) => [path.slice(secrets.length + 1), readFileSync(path, 'utf8')]),
    );

  it('are made once, different each, and readable by one user only', () => {
    expect(prepareSecrets(secrets, database).made).toBeGreaterThan(20);
    const first = files();
    const values = first['secrets.env']
      .trim()
      .split('\n')
      .map((line) => line.split('=')[1]);
    expect(new Set(values).size).toBe(values.length);
    expect(values.every((value) => /^[0-9a-f]{64}$/.test(value))).toBe(true);
    for (const path of Object.keys(first)) expect(statSync(join(secrets, path)).mode & 0o777).toBe(0o400);

    writeFileSync(join(database, 'PG_VERSION'), '18');
    expect(prepareSecrets(secrets, database).made).toBe(0);
    expect(files()).toEqual(first);
  });

  it('give svc a key that its secret store takes', () => {
    prepareSecrets(secrets);
    expect(readMasterKey(MASTER_KEY, { SECRET_STORE_KEY_FILE: join(secrets, 'svc', 'secret-store.key') }).id).toMatch(/^[0-9a-f]{16}$/);
  });

  it('give each service only its own', () => {
    prepareSecrets(secrets);
    const { 'runner/runner.env': runner, 'svc/svc.env': svc } = files();
    expect(runner).toContain('postgres://kf_runner_login:');
    expect(runner).not.toMatch(/JWT|FIRST_ACCOUNT|kineticflux:/);
    for (const service of ['probe', 'triggers']) expect(files()[`${service}/runner.env`]).toMatch(new RegExp(`^${service.toUpperCase()}_INTERNAL_TOKEN=[0-9a-f]{64}\\n$`));
    expect(files()['worker/runner.env']).not.toMatch(/PROBE|TRIGGERS/);
    expect(files()['token-svc/token-svc.env']).not.toMatch(/kineticflux:/);
    expect(files()['token-svc-migrate/token-svc.env']).toMatch(/^DATABASE_MIGRATION_URL=postgres:\/\/kineticflux:/m);
    expect(svc).not.toMatch(/RUNNER_DB_PASSWORD|TENANT_CRYPTO_KEK/);
  });

  it('of a later version are added, and the others stay', () => {
    prepareSecrets(secrets);
    const kept = join(secrets, 'secrets.env');
    const all = readFileSync(kept, 'utf8');
    rmSync(kept);
    writeFileSync(kept, all.replace(/^REAPER_DB_PASSWORD=.*\n/m, ''));
    expect(prepareSecrets(secrets).made).toBe(1);
    const again = readFileSync(kept, 'utf8').split('\n');
    expect(all.split('\n').filter((line) => !again.includes(line))).toEqual([expect.stringMatching(/^REAPER_DB_PASSWORD=/)]);
  });

  it.each(['secrets.env', 'svc/secret-store.key'])('are not made anew when there is a database and %s is missing', (lost) => {
    prepareSecrets(secrets, database);
    writeFileSync(join(database, 'PG_VERSION'), '18');
    rmSync(join(secrets, lost));
    const before = files();
    expect(() => prepareSecrets(secrets, database)).toThrow(/Restore the volume with the secrets/);
    expect(files()).toEqual(before);
  });
});
