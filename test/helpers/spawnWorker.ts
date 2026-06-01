import { spawn, type ChildProcess } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface SpawnedWorker {
  proc: ChildProcess;
  stop(): Promise<void>;
}

// __dirname is not available in native ESM; derive it from import.meta.url.
const __dirname = fileURLToPath(new URL('.', import.meta.url));

const RUNNER_CLI = resolve(__dirname, '../../../runner/dist/cli.js');
const RUNNER_DIST_DIR = resolve(__dirname, '../../../runner/dist');

export interface SpawnWorkerOpts {
  databaseUrl?: string;
  redisUrl?: string;
  queue: string;
  concurrency?: number;
  componentBootstrap?: string; // path to a JS file that registers components into defaultRegistry
}

export async function spawnWorker(opts: SpawnWorkerOpts): Promise<SpawnedWorker> {
  // Build a DATABASE_URL from the same env vars svc reads, so the worker
  // child connects to the same DB the test's Nest app is using.
  const dbUrl = opts.databaseUrl ?? `postgres://${process.env.DB_USER ?? 'postgres'}:${process.env.DB_PASSWORD ?? 'postgres'}@${process.env.DB_HOST ?? 'localhost'}:${process.env.DB_PORT ?? 5432}/${process.env.DB_NAME ?? 'kineticflux'}`;

  const args: string[] = ['--enable-source-maps', ...(opts.componentBootstrap ? ['--import', opts.componentBootstrap] : []), RUNNER_CLI, 'worker', '--queue', opts.queue, '--concurrency', String(opts.concurrency ?? 1)];

  const proc = spawn('node', args, {
    env: {
      ...process.env,
      DATABASE_URL: dbUrl,
      REDIS_URL: opts.redisUrl ?? process.env.REDIS_URL ?? 'redis://localhost:6379',
      WORKER_QUEUE: opts.queue,
      WORKER_CONCURRENCY: String(opts.concurrency ?? 1),
      WORKER_HEARTBEAT_INTERVAL_S: '1',
      // Tells echoComponent.mjs where to resolve the runner's dist so it shares
      // the same module instance as the spawned runner CLI.
      RUNNER_DIST_DIR,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  // Wait for the worker_started log line so callers can queue.add() with
  // confidence the consumer is wired up.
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
      proc.kill('SIGTERM');
      await new Promise<void>((res) => {
        const timer = setTimeout(() => {
          proc.kill('SIGKILL');
          res();
        }, 10_000);
        proc.once('exit', () => {
          clearTimeout(timer);
          res();
        });
      });
    },
  };
}
