import type { FactoryProvider } from '@nestjs/common';
import type { GuardedRedis } from '../shared/guardedRedis.js';
import { RUN_EVENTS_CONSUMER_REDIS_CLIENT, RUN_EVENTS_TAIL_REDIS_CLIENT, SSE_BRIDGE_REDIS_CLIENT } from './runEvents.constants.js';
import { RunEventsModule } from './runEvents.module.js';
import { STREAM_REDIS_CLIENT } from './services/runEvents.service.js';

/** Every loop that reads the stream blocks for as long as this in one read. */
const BLOCK_MS = 5_000;

describe('RunEventsModule Redis clients', () => {
  const make = (token: unknown): GuardedRedis => {
    const providers = Reflect.getMetadata('providers', RunEventsModule) as FactoryProvider[];
    const client = providers.find((p) => p.provide === token)!.useFactory() as GuardedRedis;
    client.on('error', () => undefined).disconnect();
    return client;
  };
  beforeEach(() => (process.env['STREAM_REDIS_URL'] = 'redis://127.0.0.1:1'));
  afterEach(() => delete process.env['STREAM_REDIS_URL']);

  // Otherwise a browser that watches a quiet run loses its connection in the middle
  // of every read.
  it('the clients that block may be silent for as long as their read blocks', () => {
    for (const token of [RUN_EVENTS_TAIL_REDIS_CLIENT, RUN_EVENTS_CONSUMER_REDIS_CLIENT, SSE_BRIDGE_REDIS_CLIENT]) {
      expect(make(token).silenceLimitMs).toBeGreaterThan(BLOCK_MS + 5_000);
    }
  });

  it('no client that blocks gives its commands up', () => {
    for (const token of [STREAM_REDIS_CLIENT, RUN_EVENTS_TAIL_REDIS_CLIENT, RUN_EVENTS_CONSUMER_REDIS_CLIENT, SSE_BRIDGE_REDIS_CLIENT]) {
      expect(make(token).options.commandTimeout).toBeUndefined();
    }
  });
});
