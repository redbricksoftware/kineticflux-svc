/**
 * svc-905-03, on a real Redis with the connections that RunEventsModule itself wires.
 *
 * Redis answers the commands of one connection in order, so a blocking read holds up
 * everything behind it on that connection. While the two background readers shared
 * one, each waited for the other's 5 s block, and an event reached the browser late.
 * Mocks cannot show this.
 *
 * Needs Docker. Run via `npm run test:int`.
 */
import { Test, TestingModule } from '@nestjs/testing';
import type { FactoryProvider, Type } from '@nestjs/common';
import { Redis } from 'ioredis';
import { runEventsChannel } from '@kineticflux/shared-dto/run-events';
import { GenericContainer, StartedTestContainer } from 'testcontainers';

const STREAM = `kf:int:run-events-readers:${process.pid}`;
const RUN_ID = 'run-1';
/** Far below one 5 s block, far above a round trip. */
const PROMPT_MS = 1_000;
const EVENTS = 4;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ENV = ['STREAM_REDIS_URL', 'REDIS_URL', 'RUN_EVENTS_STREAM_KEY', 'RUN_EVENTS_CONSUMER_ENABLED'] as const;
const saved = new Map<string, string | undefined>(ENV.map((k) => [k, process.env[k]]));

let container: StartedTestContainer;
let app: TestingModule;
let probe: Redis;
let subscriber: Redis;
const clients: Redis[] = [];
const persisted = new Map<string, number>();
const published = new Map<string, number>();

beforeAll(async () => {
  container = await new GenericContainer('redis:7').withExposedPorts(6379).withStartupTimeout(60_000).start();
  const url = `redis://${container.getHost()}:${container.getMappedPort(6379)}`;
  Object.assign(process.env, { STREAM_REDIS_URL: url, REDIS_URL: url, RUN_EVENTS_STREAM_KEY: STREAM, RUN_EVENTS_CONSUMER_ENABLED: 'true' });

  const { RunEventsModule } = await import('./runEvents.module.js');
  const { RunEventsConsumerService } = await import('./services/runEventsConsumer.service.js');
  const { StreamToPubSubBridge } = await import('./services/streamToPubSubBridge.service.js');

  // The module's own Redis providers, without its database and HTTP parts.
  const isRedis = (p: unknown): p is FactoryProvider => typeof (p as FactoryProvider).provide === 'string' && String((p as FactoryProvider).provide).endsWith('REDIS_CLIENT');
  const redisProviders = (Reflect.getMetadata('providers', RunEventsModule) as unknown[]).filter(isRedis);

  app = await Test.createTestingModule({ providers: [...redisProviders, RunEventsConsumerService as Type, StreamToPubSubBridge as Type] })
    .useMocker(() => ({}))
    .compile();
  for (const p of redisProviders) clients.push(app.get<Redis>(p.provide as string));

  const consumer = app.get<{ processEntry: (id: string, fields: string[]) => Promise<void> }>(RunEventsConsumerService);
  consumer.processEntry = (_id, fields) => {
    persisted.set((JSON.parse(fields[1]) as { n: string }).n, Date.now());
    return Promise.resolve();
  };

  probe = new Redis(url);
  subscriber = new Redis(url);
  await subscriber.subscribe(runEventsChannel(RUN_ID));
  subscriber.on('message', (_channel, payload: string) => published.set((JSON.parse(payload) as { n: string }).n, Date.now()));
  await app.init();
}, 180_000);

afterAll(async () => {
  await app?.close();
  for (const c of [...clients, probe, subscriber]) c?.disconnect();
  await container?.stop();
  for (const [k, v] of saved) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}, 60_000);

it('an event on a quiet stream reaches the browser channel and the persistence consumer at once', async () => {
  const sent = new Map<string, number>();
  for (let i = 0; i < EVENTS; i++) {
    await sleep(1_300); // quiet: both readers are blocked again
    sent.set(String(i), Date.now());
    await probe.xadd(STREAM, '*', 'event', JSON.stringify({ type: 'vertex-started', runId: RUN_ID, n: String(i) }));
  }
  for (let waited = 0; waited < 25_000 && (published.size < EVENTS || persisted.size < EVENTS); waited += 100) await sleep(100);

  const slowest = (seen: Map<string, number>) => Math.max(...[...sent].map(([n, at]) => (seen.get(n) ?? Infinity) - at));
  expect(slowest(published)).toBeLessThan(PROMPT_MS);
  expect(slowest(persisted)).toBeLessThan(PROMPT_MS);
}, 60_000);
