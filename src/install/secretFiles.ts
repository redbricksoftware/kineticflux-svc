import { randomBytes } from 'node:crypto';
import { chmodSync, chownSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * The secrets that the containers of an installation share (deploy/simple, deploy/full). They are made at the
 * first start, never changed after that, and kept in one volume. Each service gets a folder of its own with
 * only what it needs, so the runner cannot read what svc signs sessions with.
 */

/** Everything is kept here. The other files are written anew from it at every start. */
export const KEPT_SECRETS_FILE = 'secrets.env';

/** Hex, so that a value fits into an address, a shell and a settings file as it is. */
const SECRETS = [
  'AGENT_TOKEN_LOOKUP_SECRET',
  'DB_PASSWORD',
  'EVAL_DB_PASSWORD',
  'EVAL_ENCRYPTION_KEY',
  'EVAL_INTERNAL_TOKEN',
  'FIRST_ACCOUNT_CODE',
  'JWT_ACCESS_SECRET',
  'JWT_REFRESH_SECRET',
  'MCP_OAUTH_SIGNING_SECRET',
  'METRICS_SCRAPE_TOKEN',
  'MICROSOFT_OAUTH_STATE_SECRET',
  'OAUTH_STATE_SECRET',
  'PROBE_INTERNAL_TOKEN',
  'PRO_SERVICE_WEBHOOK_KEY',
  'REAPER_DB_PASSWORD',
  'REDIS_PASSWORD',
  'RUNNER_DB_PASSWORD',
  'SSE_GATEWAY_INTERNAL_TOKEN',
  'SVC_INTERNAL_TOKEN',
  'TOKEN_SVC_ADMIN_KEY',
  'TOKEN_SVC_CURSOR_SIGNING_SECRET',
  'TOKEN_SVC_DB_PASSWORD',
  'TOKEN_SVC_EXPORT_URL_SIGNING_KEY',
  'TOKEN_SVC_TENANT_CRYPTO_KEK',
  'TRIGGERS_INTERNAL_TOKEN',
] as const;

type Secrets = Record<(typeof SECRETS)[number], string>;

export interface SecretFile {
  path: string;
  /** Who may read it, besides root: the user that the service runs as in its container. */
  uid: number;
  content: string;
}

const envFile = (values: Record<string, string>): string =>
  Object.entries(values)
    .map(([name, value]) => `${name}=${value}\n`)
    .join('');

const pick = (secrets: Secrets, ...names: Array<keyof Secrets>): Record<string, string> => Object.fromEntries(names.map((name) => [name, secrets[name]]));

/** `node` in the images of svc, sse-gateway, token-svc and eval-svc, and `runner` in that of the runner. */
const APP_UID = 1000;
const POSTGRES_UID = 70;
/** `valkey` in its image. */
const REDIS_UID = 999;

/** What each service gets. */
export function secretFilesOf(s: Secrets): SecretFile[] {
  // token-svc takes no admin key that looks different.
  const tokenSvcAdminKey = `tok_admin_${s.TOKEN_SVC_ADMIN_KEY}`;
  const redisUrl = `redis://:${s.REDIS_PASSWORD}@redis:6379`;
  const runnerDatabaseUrl = `postgres://kf_runner_login:${s.RUNNER_DB_PASSWORD}@postgres:5432/kineticflux`;
  const app = (path: string, values: Record<string, string>): SecretFile => ({ path, uid: APP_UID, content: envFile(values) });
  const tokenSvc = {
    ADMIN_BOOTSTRAP_KEY: tokenSvcAdminKey,
    CURSOR_SIGNING_SECRET: s.TOKEN_SVC_CURSOR_SIGNING_SECRET,
    DATABASE_URL: `postgres://token_svc_app:${s.TOKEN_SVC_DB_PASSWORD}@postgres:5432/token_svc`,
    EXPORT_URL_SIGNING_KEY: s.TOKEN_SVC_EXPORT_URL_SIGNING_KEY,
    REDIS_URL: redisUrl,
    TENANT_CRYPTO_KEK: s.TOKEN_SVC_TENANT_CRYPTO_KEK,
  };
  return [
    app('svc/svc.env', {
      ...pick(
        s,
        'AGENT_TOKEN_LOOKUP_SECRET',
        'DB_PASSWORD',
        'EVAL_INTERNAL_TOKEN',
        'FIRST_ACCOUNT_CODE',
        'JWT_ACCESS_SECRET',
        'JWT_REFRESH_SECRET',
        'MCP_OAUTH_SIGNING_SECRET',
        'METRICS_SCRAPE_TOKEN',
        'MICROSOFT_OAUTH_STATE_SECRET',
        'OAUTH_STATE_SECRET',
        'PROBE_INTERNAL_TOKEN',
        'PRO_SERVICE_WEBHOOK_KEY',
        'SSE_GATEWAY_INTERNAL_TOKEN',
        'SVC_INTERNAL_TOKEN',
        'TRIGGERS_INTERNAL_TOKEN',
      ),
      REDIS_URL: redisUrl,
      TOKEN_SVC_ADMIN_KEY: tokenSvcAdminKey,
    }),
    // Only the step that prepares the database needs these, not svc itself.
    app('database/database.env', pick(s, 'DB_PASSWORD', 'EVAL_DB_PASSWORD', 'REAPER_DB_PASSWORD', 'RUNNER_DB_PASSWORD', 'TOKEN_SVC_DB_PASSWORD')),
    app('runner/runner.env', {
      DATABASE_URL: runnerDatabaseUrl,
      REDIS_URL: redisUrl,
      ...pick(s, 'PROBE_INTERNAL_TOKEN', 'SVC_INTERNAL_TOKEN', 'TRIGGERS_INTERNAL_TOKEN'),
    }),
    // In the full setup each of these is a service of its own.
    app('worker/runner.env', { DATABASE_URL: runnerDatabaseUrl, REDIS_URL: redisUrl, ...pick(s, 'SVC_INTERNAL_TOKEN') }),
    app('probe/runner.env', pick(s, 'PROBE_INTERNAL_TOKEN')),
    app('triggers/runner.env', pick(s, 'TRIGGERS_INTERNAL_TOKEN')),
    app('reaper/runner.env', { DATABASE_URL: `postgres://kf_reaper_login:${s.REAPER_DB_PASSWORD}@postgres:5432/kineticflux`, REDIS_URL: redisUrl, ...pick(s, 'SVC_INTERNAL_TOKEN') }),
    app('sse-gateway/sse-gateway.env', { ...pick(s, 'JWT_ACCESS_SECRET', 'SSE_GATEWAY_INTERNAL_TOKEN'), STREAM_REDIS_URL: redisUrl }),
    // The step that prepares its database needs the owner of it, the service does not.
    app('token-svc-migrate/token-svc.env', { ...tokenSvc, DATABASE_MIGRATION_URL: `postgres://kineticflux:${s.DB_PASSWORD}@postgres:5432/token_svc` }),
    app('token-svc/token-svc.env', tokenSvc),
    app('eval-svc/eval-svc.env', { ...pick(s, 'EVAL_ENCRYPTION_KEY', 'EVAL_INTERNAL_TOKEN', 'REDIS_PASSWORD'), DB_PASSWORD: s.EVAL_DB_PASSWORD }),
    { path: 'postgres/password', uid: POSTGRES_UID, content: s.DB_PASSWORD },
    { path: 'redis/redis.conf', uid: REDIS_UID, content: `requirepass ${s.REDIS_PASSWORD}\n` },
  ];
}

/** Whole or not at all, and readable by one user only. */
function write(path: string, content: string, uid: number): void {
  const folder = dirname(path);
  mkdirSync(folder, { recursive: true });
  const unfinished = `${path}.new`;
  writeFileSync(unfinished, content, { mode: 0o400 });
  chmodSync(unfinished, 0o400);
  // Only root can give a file away. Without containers everything belongs to one user.
  if (process.getuid?.() === 0) {
    chownSync(unfinished, uid, uid);
    if (uid !== 0) chownSync(folder, uid, uid);
  }
  renameSync(unfinished, path);
}

function readKept(path: string): Partial<Secrets> {
  if (!existsSync(path)) return {};
  return Object.fromEntries(
    readFileSync(path, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );
}

/**
 * Makes what is missing and keeps what is there, so that a later version can add a secret. A database without its
 * secrets is refused: new ones would not open it, and what is stored encrypted in it could never be read again.
 */
export function prepareSecrets(folder: string, databaseFolder?: string): { made: number } {
  const keptPath = join(folder, KEPT_SECRETS_FILE);
  const keyPath = join(folder, 'svc', 'secret-store.key');
  const kept = readKept(keptPath);
  const isNew = Object.keys(kept).length === 0;
  const hasDatabase = !!databaseFolder && existsSync(databaseFolder) && readdirSync(databaseFolder).some((name) => name !== 'lost+found');
  if (hasDatabase && (isNew || !existsSync(keyPath))) {
    throw new Error('There is a database, but its secrets are missing. Restore the volume with the secrets from the same backup as the database. To start again with nothing, remove both volumes.');
  }
  const missing = SECRETS.filter((name) => !kept[name]);
  const secrets = { ...kept, ...Object.fromEntries(missing.map((name) => [name, randomBytes(32).toString('hex')])) } as Secrets;

  if (!existsSync(keyPath)) write(keyPath, `${randomBytes(32).toString('base64')}\n`, APP_UID);
  if (missing.length > 0) write(keptPath, envFile(secrets), 0);
  for (const { path, content, uid } of secretFilesOf(secrets)) write(join(folder, path), content, uid);
  return { made: missing.length };
}
