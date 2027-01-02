/**
 * svc-091-01, on a real Redis with the connections that RunEventsModule itself wires.
 *
 * Every open browser stream used to block for up to 30 s on one shared connection, and
 * Redis answers the commands of a connection in order. On a quiet stream, a viewer that
 * came back waited behind the block of every other one, a new viewer lost the event that
 * ended those blocks, and heartbeats came once in 30 s times the number of viewers.
 * Mocks cannot show this.
 *
 * Needs Docker. Run via `npm run test:int`.
 */
import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import type { FactoryProvider, Type } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Test, TestingModule } from '@nestjs/testing';
import { FlowRun } from '@kineticflux/shared-dto';
import type { Response } from 'express';
import { Redis } from 'ioredis';
import { GenericContainer, StartedTestContainer } from 'testcontainers';

const STREAM = `kf:int:run-events-viewers:${process.pid}`;
/** Far below one block, far above a round trip. */
const PROMPT_MS = 1_000;
/** Enough to see that something is held up, without waiting for all of it. */
const GIVE_UP_MS = 40_000;

const ENV = ['STREAM_REDIS_URL', 'REDIS_URL', 'RUN_EVENTS_STREAM_KEY'] as const;
const saved = new Map<string, string | undefined>(ENV.map((k) => [k, process.env[k]]));

interface PipesStreams {
  pipeStream: (orgId: string, flowRunId: string, lastEventId: string | undefined, res: Response, userId: string) => Promise<void>;
}

let container: StartedTestContainer;
let app: TestingModule;
let probe: Redis;
let service: PipesStreams;
const clients: Redis[] = [];

beforeAll(async () => {
  container = await new GenericContainer('redis:7').withExposedPorts(6379).withStartupTimeout(60_000).start();
  const url = `redis://${container.getHost()}:${container.getMappedPort(6379)}`;
  Object.assign(process.env, { STREAM_REDIS_URL: url, REDIS_URL: url, RUN_EVENTS_STREAM_KEY: STREAM });

  const { RunEventsModule } = await import('./runEvents.module.js');
  const { RunEventsService } = await import('./services/runEvents.service.js');
  const { SseSlotAccountingService } = await import('../shared/sse/sseSlotAccounting.service.js');

  // The Redis clients of the module and what it streams to browsers with, without the rest.
  const providers = (Reflect.getMetadata('providers', RunEventsModule) as unknown[]).filter((p) => {
    const token = (p as FactoryProvider).provide;
    return (typeof token === 'string' && token.endsWith('REDIS_CLIENT')) || /^RunEvents(Service|Tail)/.test((p as Type).name ?? '');
  }) as FactoryProvider[];
  const slots = { admit: () => Promise.resolve({ admitted: true, count: 1 }), touch: () => Promise.resolve(), release: () => Promise.resolve() };
  app = await Test.createTestingModule({ providers: [...providers, { provide: getRepositoryToken(FlowRun, 'read'), useValue: {} }, { provide: SseSlotAccountingService, useValue: slots }] }).compile();
  for (const p of providers) if (typeof p.provide === 'string') clients.push(app.get<Redis>(p.provide));
  service = app.get<PipesStreams>(RunEventsService);
  await app.init();
  probe = new Redis(url);
}, 180_000);

afterAll(async () => {
  await app?.close();
  for (const c of [...clients, probe]) c?.disconnect();
  await container?.stop();
  for (const [k, v] of saved) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}, 60_000);

/** A response that notes when each event `n` was written to it. */
class Viewer extends EventEmitter {
  readonly seen = new Map<string, number>();
  readonly order: string[] = [];
  heartbeats = 0;
  writableEnded = false;
  destroyed = false;
  setHeader(): void {}
  flushHeaders(): void {}
  write(chunk: string): boolean {
    if (chunk.startsWith(':')) this.heartbeats++;
    const n = /"n":"([^"]+)"/.exec(chunk)?.[1];
    if (n) {
      this.seen.set(n, Date.now());
      this.order.push(n);
    }
    return true;
  }
  end(): void {
    this.writableEnded = true;
  }
  leave(): void {
    this.destroyed = true;
    this.emit('close');
  }
}

const add = (runId: string, n: string) => probe.xadd(STREAM, '*', 'event', JSON.stringify({ type: 'vertex-started', runId, n }));
const connections = async () => ((await probe.client('LIST')) as string).trim().split('\n').length;

async function waitFor(done: () => boolean): Promise<void> {
  for (const until = Date.now() + GIVE_UP_MS; Date.now() < until && !done();) await sleep(20);
}

const opened: Array<{ res: Viewer; ended: Promise<void> }> = [];
let orgs = 0;
/** Opens a stream; a new organization for every ten, below the limit of one. */
function view(runId: string, lastEventId?: string): Viewer {
  const res = new Viewer();
  opened.push({ res, ended: service.pipeStream(`org-${Math.floor(orgs++ / 10)}`, runId, lastEventId, res as unknown as Response, 'user-1') });
  return res;
}

afterEach(async () => {
  for (const { res } of opened) res.leave();
  await Promise.all(opened.splice(0).map(({ ended }) => ended));
}, 120_000);

it.each([1, 20, 200])(
  'with %i viewers open, one that comes back, a new one and all the others get their events at once',
  async (count) => {
    const run = (name: string) => `run-${count}-${name}`;
    const lastSeen = (await add(run('back'), 'seen')) as string;
    await add(run('back'), 'missed');
    const others = Array.from({ length: count }, (_, i) => ({ runId: run(String(i)), res: view(run(String(i))) }));
    await sleep(500); // all of them wait for a quiet stream now

    const backAt = Date.now();
    const back = view(run('back'), lastSeen);
    await waitFor(() => back.seen.has('missed'));
    const backAfter = (back.seen.get('missed') ?? Infinity) - backAt;

    const fresh = view(run('fresh'));
    await sleep(500);
    const freshAt = Date.now();
    await add(run('fresh'), 'first');
    await waitFor(() => fresh.seen.has('first'));
    const freshAfter = (fresh.seen.get('first') ?? Infinity) - freshAt;

    const delays: number[] = [];
    for (const round of ['0', '1', '2']) {
      const sentAt = Date.now();
      await Promise.all(others.map(({ runId }) => add(runId, round)));
      await waitFor(() => others.every(({ res }) => res.seen.has(round)));
      for (const { res } of others) delays.push((res.seen.get(round) ?? Infinity) - sentAt);
    }
    delays.sort((a, b) => a - b);

    // Fixed for the process, whatever the number of viewers: the module's own, and the probe.
    expect(await connections()).toBe(clients.length + 1);
    expect(backAfter).toBeLessThan(PROMPT_MS);
    expect(freshAfter).toBeLessThan(PROMPT_MS);
    expect(delays[delays.length - 1]).toBeLessThan(PROMPT_MS);
    expect(others.every(({ res }) => res.order.join() === '0,1,2')).toBe(true);
  },
  200_000,
);

it('every viewer of a quiet stream gets a heartbeat within 30 s', async () => {
  const viewers = Array.from({ length: 20 }, (_, i) => view(`quiet-${i}`));
  await sleep(32_000);
  const withHeartbeat = viewers.filter((v) => v.heartbeats > 0).length;
  expect(withHeartbeat).toBe(20);
}, 60_000);
