import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';

export interface SpawnedWorker {
  proc: ChildProcess;
  stop(): Promise<void>;
}

const DEFAULT_RUNNER_IMAGE = 'kineticflux-runner:local';

function toContainerHostUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '::1' || parsed.hostname === '[::1]') {
      parsed.hostname = 'host.docker.internal';
      return parsed.toString();
    }
    return rawUrl;
  } catch {
    return rawUrl;
  }
}

export interface SpawnWorkerOpts {
  databaseUrl?: string;
  redisUrl?: string;
  queue: string;
  concurrency?: number;
  componentBootstrap?: string; // host path to a .mjs file that registers components into defaultRegistry
  image?: string;
}

export async function spawnWorker(opts: SpawnWorkerOpts): Promise<SpawnedWorker> {
  const image = opts.image ?? process.env.RUNNER_IMAGE ?? DEFAULT_RUNNER_IMAGE;
  const containerName = `kf-e2e-worker-${randomUUID().slice(0, 8)}`;

  // Build URLs reachable from inside the worker container via host.docker.internal.
  const rawDbUrl = opts.databaseUrl ?? `postgres://${process.env.DB_USER ?? 'postgres'}:${process.env.DB_PASSWORD ?? 'postgres'}@${process.env.DB_HOST ?? 'localhost'}:${process.env.DB_PORT ?? 5432}/${process.env.DB_NAME ?? 'kineticflux'}`;
  const rawRedisUrl = opts.redisUrl ?? process.env.REDIS_URL ?? 'redis://localhost:6379';
  const rawSvcUrl = process.env.SVC_INTERNAL_URL ?? 'http://localhost:3000';

  const dockerArgs: string[] = [
    'run',
    '--rm',
    '--name',
    containerName,
    '--add-host=host.docker.internal:host-gateway',
    '-e',
    `DATABASE_URL=${toContainerHostUrl(rawDbUrl)}`,
    '-e',
    `REDIS_URL=${toContainerHostUrl(rawRedisUrl)}`,
    '-e',
    `SVC_INTERNAL_URL=${toContainerHostUrl(rawSvcUrl)}`,
    '-e',
    `WORKER_QUEUE=${opts.queue}`,
    '-e',
    `WORKER_CONCURRENCY=${String(opts.concurrency ?? 1)}`,
    '-e',
    'WORKER_HEARTBEAT_INTERVAL_S=1',
    // Tells bootstrap fixtures (echoComponent.mjs / adpStubComponent.mjs) where
    // to resolve the runner's dist inside the image so they share its module instance.
    '-e',
    'RUNNER_DIST_DIR=/app/dist',
  ];

  if (process.env.SVC_INTERNAL_TOKEN) {
    dockerArgs.push('-e', `SVC_INTERNAL_TOKEN=${process.env.SVC_INTERNAL_TOKEN}`);
  }

  if (opts.componentBootstrap) {
    // Mount inside /app so Node ESM resolves `zod` from /app/node_modules.
    dockerArgs.push('-v', `${opts.componentBootstrap}:/app/.e2e-bootstrap.mjs:ro`);
    dockerArgs.push('--entrypoint', 'node', image, '--enable-source-maps', '--import', '/app/.e2e-bootstrap.mjs', '/app/dist/cli.js', 'worker', '--queue', opts.queue, '--concurrency', String(opts.concurrency ?? 1));
  } else {
    dockerArgs.push(image, 'worker', '--queue', opts.queue, '--concurrency', String(opts.concurrency ?? 1));
  }

  const proc = spawn('docker', dockerArgs, {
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
