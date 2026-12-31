import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';

export interface SpawnedWorker {
  proc: ChildProcess;
  stop(): Promise<void>;
}

const DEFAULT_RUNNER_IMAGE = 'kineticflux-runner:local';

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

  const databaseUrl = opts.databaseUrl ?? `postgres://${process.env.DB_USER ?? 'postgres'}:${process.env.DB_PASSWORD ?? 'postgres'}@${process.env.DB_HOST ?? 'localhost'}:${process.env.DB_PORT ?? 5432}/${process.env.DB_NAME ?? 'kineticflux'}`;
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

  // The image runs in production mode, where the worker does not start without a secret.
  dockerArgs.push('-e', `SVC_INTERNAL_TOKEN=${process.env.SVC_INTERNAL_TOKEN || 'e2e-worker-without-svc'}`);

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
