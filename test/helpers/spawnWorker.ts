import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';

export interface SpawnedWorker {
  proc: ChildProcess;
  stop(): Promise<void>;
}

const DEFAULT_RUNNER_IMAGE = 'kineticflux-runner:local';

export interface SpawnWorkerOpts {
  /** Of the app, to make the database user of the worker. */
  ds: DataSource;
  redisUrl?: string;
  concurrency?: number;
  componentBootstrap?: string; // host path to a .mjs file that registers components into defaultRegistry
  image?: string;
}

/**
 * A login that is in `kf_runner` and has no other right, as the README asks for: so these tests also show that a worker gets
 * along with it.
 */
async function workerDatabaseUrl(ds: DataSource): Promise<string> {
  const user = 'kf_e2e_worker';
  const password = randomUUID();
  await ds.query(`DO $$ BEGIN CREATE ROLE ${user} LOGIN IN ROLE kf_runner; EXCEPTION WHEN duplicate_object THEN NULL; END $$`);
  await ds.query(`ALTER ROLE ${user} PASSWORD '${password}'`);
  const { host, port, database } = ds.options as { host: string; port: number; database: string };
  return `postgres://${user}:${password}@${host}:${port}/${database}`;
}

export async function spawnWorker(opts: SpawnWorkerOpts): Promise<SpawnedWorker> {
  const image = opts.image ?? process.env.RUNNER_IMAGE ?? DEFAULT_RUNNER_IMAGE;
  const containerName = `kf-e2e-worker-${randomUUID().slice(0, 8)}`;

  const databaseUrl = await workerDatabaseUrl(opts.ds);
  const redisUrl = opts.redisUrl ?? process.env.REDIS_URL ?? 'redis://localhost:6379';
  const svcUrl = process.env.SVC_INTERNAL_URL ?? 'http://localhost:3000';

  const dockerArgs: string[] = [
    'run',
    '--rm',
    '--name',
    containerName,
    // The worker sends its secret over plain http to its own machine only, and the svc of a test
    // listens on 127.0.0.1. So it shares the network of the host. (Docker Desktop: Settings,
    // Resources, Network, Enable host networking.)
    '--network=host',
    '-e',
    `DATABASE_URL=${databaseUrl}`,
    '-e',
    `REDIS_URL=${redisUrl}`,
    '-e',
    `SVC_INTERNAL_URL=${svcUrl}`,
    '-e',
    `WORKER_CONCURRENCY=${String(opts.concurrency ?? 1)}`,
    '-e',
    'WORKER_HEARTBEAT_INTERVAL_S=1',
    // Tells bootstrap fixtures (echoComponent.mjs / adpStubComponent.mjs) where
    // to resolve the runner's dist inside the image so they share its module instance.
    '-e',
    'RUNNER_DIST_DIR=/app/dist',
  ];

  // The image runs in production mode, where the worker does not start without a secret.
  dockerArgs.push('-e', `SVC_INTERNAL_TOKEN=${process.env.SVC_INTERNAL_TOKEN || 'e2e-worker-without-svc'}`);

  if (opts.componentBootstrap) {
    // Mount inside /app so Node ESM resolves `zod` from /app/node_modules.
    dockerArgs.push('-v', `${opts.componentBootstrap}:/app/.e2e-bootstrap.mjs:ro`);
    dockerArgs.push('--entrypoint', 'node', image, '--enable-source-maps', '--import', '/app/.e2e-bootstrap.mjs', '/app/dist/cli.js', 'worker', '--concurrency', String(opts.concurrency ?? 1));
  } else {
    dockerArgs.push(image, 'worker', '--concurrency', String(opts.concurrency ?? 1));
  }

  const proc = spawn('docker', dockerArgs, {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  // Wait for the worker_started log line so callers know that
  // the worker is registered.
  await new Promise<void>((resolveStart, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for worker_started')), 30_000);
    const onErr = (chunk: Buffer): void => {
      process.stderr.write(`[worker stderr] ${chunk.toString()}`);
    };
    const onOut = (chunk: Buffer): void => {
      const txt = chunk.toString();
      process.stderr.write(`[worker stdout] ${txt}`);
      if (txt.includes('worker_started')) {
        clearTimeout(timer);
        proc.stdout?.off('data', onOut);
        proc.stderr?.off('data', onErr);
        // Keep forwarding output after startup so errors during job processing are visible.
        proc.stdout?.on('data', (c: Buffer) => process.stderr.write(`[worker stdout] ${c.toString()}`));
        proc.stderr?.on('data', (c: Buffer) => process.stderr.write(`[worker stderr] ${c.toString()}`));
        resolveStart();
      }
    };
    proc.stdout?.on('data', onOut);
    proc.stderr?.on('data', onErr);
    proc.once('exit', (code) => reject(new Error(`worker exited before starting (code=${code})`)));
  });

  return {
    proc,
    async stop() {
      if (proc.exitCode !== null) return;
      spawnSync('docker', ['stop', '-t', '10', containerName], { stdio: 'ignore' });
      if (proc.exitCode === null) {
        await new Promise<void>((res) => {
          const timer = setTimeout(() => {
            spawnSync('docker', ['rm', '-f', containerName], { stdio: 'ignore' });
            proc.kill('SIGKILL');
            res();
          }, 5_000);
          proc.once('exit', () => {
            clearTimeout(timer);
            res();
          });
        });
      }
    },
  };
}
