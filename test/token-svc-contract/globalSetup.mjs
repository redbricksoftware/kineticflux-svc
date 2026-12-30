/**
 * Starts the real token service for the contract tests: one Postgres and one Redis of its
 * own, and a build of the public repository with the settings of a deployment.
 * NODE_ENV=staging has the rules of production (role without rights over row level security,
 * tenant key, webhooks to public https only); production itself differs only in asking for a
 * TLS connection to Postgres. WEBHOOK_ALLOWED_HOSTS names svc, as on a private network.
 *
 * TOKEN_SVC_DIR names the checkout, installed and built, at the commit of `token-svc.commit`.
 */
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createWriteStream, existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import pg from 'pg';
import { GenericContainer, Wait } from 'testcontainers';

const HERE = dirname(fileURLToPath(import.meta.url));
const SVC_ROOT = join(HERE, '..', '..');
const PASSWORD = 'contract';
const APP_PASSWORD = 'token_svc_app_dev_password';
/**
 * Runs the migrations and owns the tables. Like the user of a managed Postgres it is no superuser
 * and has no BYPASSRLS.
 */
const OWNER = 'token_svc_owner';
const START_MS = 60_000;

const run = promisify(execFile);
const secretOf = (name) => `contract-${name}-`.padEnd(40, 'x');

/** Only what a process needs to start: nothing of the developer's settings gets in. */
const bareEnv = () => ({ PATH: process.env.PATH, HOME: process.env.HOME });

function checkout() {
  const dir = process.env.TOKEN_SVC_DIR;
  if (!dir || !existsSync(join(dir, 'dist/main.js'))) {
    throw new Error('Set TOKEN_SVC_DIR to a checkout of the public token service, installed and built (npm ci && npm run build).');
  }
  const wanted = readFileSync(join(HERE, 'token-svc.commit'), 'utf8').trim();
  const found = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  if (found !== wanted) {
    if (process.env.TOKEN_SVC_ANY_COMMIT !== 'true') throw new Error(`TOKEN_SVC_DIR is at ${found}, the contract is pinned to ${wanted}. TOKEN_SVC_ANY_COMMIT=true tries another commit.`);
    console.warn(`[token-svc-contract] testing against ${found}, not the pinned ${wanted}`);
  }
  return dir;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function startInstance({ name, dir, cwd, pgUrl, redisUrl, extra }) {
  const port = await freePort();
  const env = {
    ...bareEnv(),
    PORT: String(port),
    HOST: '127.0.0.1',
    DATABASE_URL: pgUrl(`token_${name}`, 'token_svc_app', APP_PASSWORD),
    DATABASE_MIGRATION_URL: pgUrl(`token_${name}`, OWNER),
    REDIS_URL: redisUrl,
    ADMIN_BOOTSTRAP_KEY: `tok_admin_${secretOf('admin')}`,
    EXPORT_URL_SIGNING_KEY: secretOf('export'),
    CURSOR_SIGNING_SECRET: secretOf('cursor'),
    // The tests send faster than svc does; the limit itself is not under test.
    THROTTLE_ADMIN_RPS: '1000',
    THROTTLE_ORG_RPS: '1000',
    OTEL_ENABLED: 'false',
    ...extra,
  };
  await run('node', [join(dir, 'dist/db/migrate.js')], { cwd, env, maxBuffer: 64 * 1024 * 1024 });

  const logFile = join(cwd, `${name}.log`);
  const child = spawn('node', ['--import', join(dir, 'dist/instrument.js'), join(dir, 'dist/main.js')], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const log = createWriteStream(logFile);
  child.stdout.pipe(log);
  child.stderr.pipe(log, { end: false });
  let ended = false;
  child.once('exit', () => (ended = true));

  const url = `http://127.0.0.1:${port}`;
  for (const until = Date.now() + START_MS; ;) {
    if (ended || Date.now() > until) {
      child.kill('SIGKILL');
      throw new Error(`token-svc (${name}) did not start:\n${readFileSync(logFile, 'utf8').slice(-4000)}`);
    }
    const ok = await fetch(`${url}/healthz`).then(
      (r) => r.ok,
      () => false,
    );
    if (ok) break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return { child, url, adminKey: env.ADMIN_BOOTSTRAP_KEY, database: pgUrl(`token_${name}`) };
}

export default async function setup() {
  const dir = checkout();
  // The service reads `.env` of its working directory, so it gets an empty one.
  const cwd = mkdtempSync(join(tmpdir(), 'token-svc-contract-'));
  const started = { containers: [], children: [] };
  globalThis.__TOKEN_SVC_CONTRACT = started;

  const [postgres, redis] = await Promise.all([
    new GenericContainer('postgres:18-alpine')
      .withEnvironment({ POSTGRES_PASSWORD: PASSWORD })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start(),
    new GenericContainer('redis:7-alpine')
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage(/Ready to accept connections/))
      .start(),
  ]);
  started.containers.push(postgres, redis);

  const [host, port] = [postgres.getHost(), postgres.getMappedPort(5432)];
  const pgUrl = (database, user = 'postgres', password = PASSWORD) => `postgres://${user}:${password}@${host}:${port}/${database}`;
  const redisUrl = (index) => `redis://${redis.getHost()}:${redis.getMappedPort(6379)}/${index}`;

  const roleSql = readFileSync(join(dir, 'docker/postgres-init/01-create-app-role.sql'), 'utf8');
  const query = async (database, ...statements) => {
    const client = new pg.Client({ connectionString: pgUrl(database) });
    await client.connect();
    try {
      for (const sql of statements) await client.query(sql);
    } finally {
      await client.end();
    }
  };
  await query('postgres', 'CREATE DATABASE token_deployed', 'CREATE DATABASE svc_contract_test');
  await query('postgres', `CREATE ROLE ${OWNER} LOGIN PASSWORD '${PASSWORD}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`, `ALTER DATABASE token_deployed OWNER TO ${OWNER}`);
  // The rights that the role of the service gets on new tables belong to who creates them.
  await query('token_deployed', roleSql, `ALTER SCHEMA public OWNER TO ${OWNER}`, `SET ROLE ${OWNER}`, roleSql.slice(roleSql.indexOf('GRANT USAGE')));

  const svcDb = Object.fromEntries(['DB_', 'DB_READ_'].flatMap((p) => Object.entries({ HOST: host, PORT: String(port), USER: 'postgres', PASSWORD, NAME: 'svc_contract_test' }).map(([k, v]) => [p + k, v])));
  const [deployed] = await Promise.all([
    startInstance({
      name: 'deployed',
      dir,
      cwd,
      pgUrl,
      redisUrl: redisUrl(1),
      extra: {
        NODE_ENV: 'staging',
        RLS_ENFORCE_ROLE_CHECK: 'true',
        TENANT_CRYPTO_KEK: 'ab'.repeat(32),
        PUBLIC_BASE_URL: 'https://tokens.example.com',
        CORS_ALLOWED_ORIGINS: 'https://app.example.com',
        MAILER_PROVIDER: 'ses',
        AWS_REGION: 'us-east-1',
        MAIL_FROM_ADDRESS: 'tokens@example.com',
        // The receiver of the tests: plain http, on a loopback port.
        WEBHOOK_ALLOWED_HOSTS: '127.0.0.1',
      },
    }),
    run('node', ['--import', '@swc-node/register/esm-register', 'src/db/migrate.ts'], { cwd: SVC_ROOT, env: { ...bareEnv(), NODE_ENV: 'test', ...svcDb }, maxBuffer: 64 * 1024 * 1024 }),
  ]);
  started.children.push(deployed.child);

  // Jest gives these to its workers.
  Object.assign(process.env, {
    CONTRACT_SVC_DATABASE: pgUrl('svc_contract_test'),
    CONTRACT_REDIS_URL: redisUrl(2),
    CONTRACT_DEPLOYED: JSON.stringify({ url: deployed.url, adminKey: deployed.adminKey, database: deployed.database }),
  });
  console.log(`[token-svc-contract] started; logs of the token service in ${cwd}`);
}
