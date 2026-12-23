/**
 * Container + port plumbing for the CHAOS tier (`*.chaos-spec.ts`).
 *
 * Everything svc talks to in this tier is a container THIS process starts and
 * stops. The developer's own Postgres/Redis/Vault on the standard ports are
 * never touched — `setup-chaos-env.ts` poisons the env defaults so a spec that
 * forgets to point itself at a container fails fast instead of silently
 * migrating (or truncating) the dev database.
 *
 * ## Why fixed host ports
 *
 * Two scenarios need a dependency to go DOWN and come back while the app keeps
 * running against the SAME configured URL. Testcontainers' default ephemeral
 * mapping cannot express that: `docker start` on a container whose host port was
 * `0` gets a NEW random port, so the app's `REDIS_URL` / `DB_PORT` would point
 * at nothing after recovery. Binding a fixed host port up front
 * (`withExposedPorts({ container, host })`) makes the binding part of the
 * container's persisted HostConfig, so a stop/start round-trip restores the
 * exact same host port.
 *
 * The outage itself is a REAL `docker stop` / `docker start` (via
 * testcontainers' own runtime client) — not a proxy — so the app observes the
 * same ECONNREFUSED-then-recover sequence a real node failure produces.
 *
 * ## Cleanup contract
 *
 * Every `start*` returns a handle whose `stop()` removes the container
 * (testcontainers' `autoRemove` default). Specs call it from `afterAll` inside
 * a `finally`, and testcontainers' Ryuk sidecar removes anything left behind if
 * the run is interrupted. Nothing here ever stops or removes a container it did
 * not start.
 */
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { GenericContainer, getContainerRuntimeClient, type StartedTestContainer, Wait } from 'testcontainers';
import { migrateDatabase } from '../../helpers/migrateDatabase.js';
import { setRedisUrl } from '../../helpers/testRedis.js';

/** Image tags are pinned so a chaos run never depends on `:latest` drifting. */
const POSTGRES_IMAGE = process.env.KF_CHAOS_PG_IMAGE ?? 'postgres:18-alpine';
export const REDIS_IMAGE = process.env.KF_CHAOS_REDIS_IMAGE ?? 'redis:7';

export const CHAOS_PG_USER = 'postgres';
export const CHAOS_PG_PASSWORD = 'chaos-password';
/**
 * Must end in `_test` — `test/helpers/assertTestDb.ts` (loaded via
 * `setup-env-vars.ts`) refuses to run a real-DB tier against any other name.
 */
export const CHAOS_PG_DB = 'kf_chaos_test';

export interface ChaosContainer {
  readonly container: StartedTestContainer;
  /** Host port bound on the developer's machine. Stable across an outage. */
  readonly hostPort: number;
  readonly host: string;
  /** `docker stop` — connections to `hostPort` start being REFUSED. */
  down(): Promise<void>;
  /** `docker start` — the same host port comes back. */
  up(): Promise<void>;
  /** Remove the container. Idempotent; safe in a `finally`. */
  stop(): Promise<void>;
}

/**
 * Points every `DB_*` var svc reads at a chaos Postgres container.
 *
 * Must be called BEFORE `await import('../../src/app.module.js')` —
 * `buildPgConnection()` is evaluated inside the `TypeOrmModule.forRoot`
 * arguments at module-evaluation time.
 *
 * The `DB_READ_*` half is not optional and cannot be replaced by deleting those
 * vars. `AppModule` registers `ConfigModule.forRoot({ isGlobal: true })`, which
 * re-reads `.env` at module-evaluation time and repopulates anything ABSENT from
 * `process.env` (it does not override what is present). Deleting `DB_READ_HOST`
 * / `DB_READ_PORT` therefore hands them straight back to the developer's own
 * replica settings, and since `buildPgConnection('read')` prefers `DB_READ_*`
 * over `DB_*`, the read replica silently connects to the dev machine's Postgres
 * while the writer correctly uses the container. An env var is only neutralised
 * in this codebase by SETTING it.
 */
export function pointAppAtChaosPostgres(pgc: ChaosContainer): void {
  process.env.DB_HOST = pgc.host;
  process.env.DB_PORT = String(pgc.hostPort);
  process.env.DB_USER = CHAOS_PG_USER;
  process.env.DB_PASSWORD = CHAOS_PG_PASSWORD;
  process.env.DB_NAME = CHAOS_PG_DB;
  process.env.DB_READ_HOST = pgc.host;
  process.env.DB_READ_PORT = String(pgc.hostPort);
  process.env.DB_READ_USER = CHAOS_PG_USER;
  process.env.DB_READ_PASSWORD = CHAOS_PG_PASSWORD;
  process.env.DB_READ_NAME = CHAOS_PG_DB;
}

/** Points every Redis client at a chaos Redis container. Same import-order rule. */
export function pointAppAtChaosRedis(redis: ChaosContainer): void {
  setRedisUrl(process.env, `redis://${redis.host}:${redis.hostPort}`);
}

/**
 * Reserves a free TCP port by binding :0 and reading back what the kernel gave
 * us, then releasing it.
 *
 * Inherently racy: any outgoing connection on a busy machine can be given the
 * same ephemeral port in the gap before Docker binds it, which is why
 * `startOnFreePort` retries. The alternative (a hard-coded port) is strictly worse here: it would
 * collide with the developer's own services, which is the one thing this tier
 * must never do.
 */
export async function reserveFreePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (addr === null || typeof addr === 'string') {
        srv.close(() => reject(new Error('reserveFreePort: server.address() did not return an AddressInfo')));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

/** Resolves once a TCP connect to host:port succeeds, or rejects at the deadline. */
export async function waitForTcpOpen(host: string, port: number, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const ok = await tryConnect(host, port, 1_000);
    if (ok) return;
    if (Date.now() > deadline) throw new Error(`waitForTcpOpen: ${host}:${port} did not accept connections within ${timeoutMs}ms`);
    await sleep(100);
  }
}

/** Resolves once a TCP connect to host:port FAILS — i.e. the dependency is really down. */
export async function waitForTcpClosed(host: string, port: number, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const ok = await tryConnect(host, port, 1_000);
    if (!ok) return;
    if (Date.now() > deadline) throw new Error(`waitForTcpClosed: ${host}:${port} was still accepting connections after ${timeoutMs}ms`);
    await sleep(100);
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function tryConnect(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const sock = new net.Socket();
    const done = (ok: boolean): void => {
      sock.removeAllListeners();
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
    sock.connect(port, host);
  });
}

/** Starts a container on a freshly reserved port, picking another if something took it first. */
export async function startOnFreePort(build: (hostPort: number) => GenericContainer, reserve = reserveFreePort): Promise<[StartedTestContainer, number]> {
  for (let attempt = 1; ; attempt++) {
    const hostPort = await reserve();
    const name = `kf-chaos-${randomUUID()}`;
    try {
      return [await build(hostPort).withName(name).start(), hostPort];
    } catch (err) {
      // Docker has created the container before it finds the port taken, and testcontainers leaves it.
      const { container } = await getContainerRuntimeClient();
      await container.dockerode
        .getContainer(name)
        .remove({ force: true, v: true })
        .catch(() => undefined);
      if (attempt === 5 || !/address already in use|port is already allocated/.test(String(err))) throw err;
    }
  }
}

/**
 * Starts Postgres on a FIXED host port with a migrated `kf_chaos_test` database.
 *
 * svc's own `migration:run` creates the schema, as in a new deployment.
 */
export async function startChaosPostgres(): Promise<ChaosContainer> {
  const [started, hostPort] = await startOnFreePort((port) =>
    new GenericContainer(POSTGRES_IMAGE)
      .withExposedPorts({ container: 5432, host: port })
      .withEnvironment({ POSTGRES_DB: CHAOS_PG_DB, POSTGRES_USER: CHAOS_PG_USER, POSTGRES_PASSWORD: CHAOS_PG_PASSWORD })
      // Postgres' entrypoint boots the server once for initdb and then restarts it
      // for real, so the readiness line appears TWICE. Waiting for the second one
      // avoids connecting to the short-lived init server.
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2).withStartupTimeout(120_000)),
  );
  try {
    await migrateDatabase({
      DB_HOST: started.getHost(),
      DB_PORT: String(hostPort),
      DB_USER: CHAOS_PG_USER,
      DB_PASSWORD: CHAOS_PG_PASSWORD,
      DB_NAME: CHAOS_PG_DB,
    });
  } catch (err) {
    await started.stop();
    throw err;
  }
  return wrap(started, hostPort, 5432);
}

/** Starts Redis on a FIXED host port. */
export async function startChaosRedis(): Promise<ChaosContainer> {
  const [started, hostPort] = await startOnFreePort((port) => new GenericContainer(REDIS_IMAGE).withExposedPorts({ container: 6379, host: port }).withWaitStrategy(Wait.forLogMessage(/Ready to accept connections/).withStartupTimeout(60_000)));
  return wrap(started, hostPort, 6379);
}

function wrap(container: StartedTestContainer, hostPort: number, containerPort: number): ChaosContainer {
  const host = container.getHost();
  let removed = false;
  return {
    container,
    hostPort,
    host,
    async down(): Promise<void> {
      const client = await getContainerRuntimeClient();
      // `timeout: 0` = SIGKILL immediately. A graceful shutdown would let Redis
      // drain in-flight commands, which is the opposite of the abrupt loss this
      // tier exists to reproduce.
      await client.container.stop(client.container.getById(container.getId()), { timeout: 0 });
      await waitForTcpClosed(host, hostPort);
    },
    async up(): Promise<void> {
      const client = await getContainerRuntimeClient();
      await client.container.start(client.container.getById(container.getId()));
      await waitForTcpOpen(host, hostPort);
      // The port answers as soon as docker-proxy is listening, which can be a
      // beat before the server inside is ready. One extra readiness probe on the
      // container port keeps recovery assertions from racing that gap.
      await waitForContainerPortReady(container, containerPort);
    },
    async stop(): Promise<void> {
      if (removed) return;
      removed = true;
      // `stop()` removes by default (autoRemove). Swallow errors so a teardown
      // failure can never mask the real test failure — Ryuk is the backstop.
      await container.stop().catch(() => undefined);
    },
  };
}

/**
 * After `docker start`, confirm the service inside is actually up by exec'ing a
 * trivial in-container check. Falls back to a short sleep for images without a
 * known probe.
 */
async function waitForContainerPortReady(container: StartedTestContainer, containerPort: number): Promise<void> {
  const probe = containerPort === 6379 ? ['redis-cli', 'PING'] : ['pg_isready', '-q'];
  const deadline = Date.now() + 30_000;
  for (;;) {
    const res = await container.exec(probe).catch(() => ({ exitCode: -1, output: '' }));
    if (res.exitCode === 0) return;
    if (Date.now() > deadline) throw new Error(`waitForContainerPortReady: ${probe.join(' ')} never succeeded`);
    await sleep(200);
  }
}
