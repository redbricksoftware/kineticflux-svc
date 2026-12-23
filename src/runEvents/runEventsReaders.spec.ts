import { jest as jestEsm } from '@jest/globals';
import type { FactoryProvider, Type } from '@nestjs/common';
import { MODULE_METADATA } from '@nestjs/common/constants.js';
import { Test } from '@nestjs/testing';
import * as redisClientFactory from '../shared/redisClientFactory.js';
import { RUN_EVENTS_CONSUMER_REDIS_CLIENT, RUN_EVENTS_TAIL_REDIS_CLIENT, SSE_BRIDGE_REDIS_CLIENT } from './runEvents.constants.js';

/**
 * svc-905-03: `XREAD … BLOCK` holds its connection, so a background reader on the
 * connection of the browser streams waits behind every open one. The int-spec measures
 * that on a real Redis; this one fails when a service goes back to a shared connection.
 */
const makeRedisClient = (name: string): unknown => ({ madeFor: name });
jestEsm.unstable_mockModule('../shared/redisClientFactory.js', () => ({ ...redisClientFactory, makeRedisClient }));

const { RunEventsModule } = await import('./runEvents.module.js');
const { RunEventsConsumerService } = await import('./services/runEventsConsumer.service.js');
const { StepTraceFlushService } = await import('./services/stepTraceFlush.service.js');
const { StreamToPubSubBridge } = await import('./services/streamToPubSubBridge.service.js');
const { RunEventsTailService } = await import('./services/runEventsTail.service.js');
const { RunEventsService } = await import('./services/runEvents.service.js');

/** The Redis clients of the module, made by its own factories. */
function redisProviders(): FactoryProvider[] {
  const providers = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, RunEventsModule) as FactoryProvider[];
  return providers.filter((p) => typeof p.provide === 'string' && p.provide.endsWith('REDIS_CLIENT'));
}

/** The connection that Nest gives `service`, next to the clients of the module. */
async function connectionOf(service: Type, field: string): Promise<unknown> {
  const moduleRef = await Test.createTestingModule({ providers: [service, ...redisProviders()] })
    .useMocker(() => ({}))
    .compile();
  return moduleRef.get<Record<string, unknown>>(service)[field];
}

describe('the Redis connections of the run-event readers', () => {
  it.each([
    ['the consumer', RunEventsConsumerService, 'redis', RUN_EVENTS_CONSUMER_REDIS_CLIENT],
    ['the look for content between two reads', StepTraceFlushService, 'consumerRedis', RUN_EVENTS_CONSUMER_REDIS_CLIENT],
    ['the trace flush beside the reads', StepTraceFlushService, 'redis', 'STREAM_REDIS_CLIENT'],
    ['the bridge to the browsers', StreamToPubSubBridge, 'streamRedis', SSE_BRIDGE_REDIS_CLIENT],
    ['the loop for the browser streams', RunEventsTailService, 'redis', RUN_EVENTS_TAIL_REDIS_CLIENT],
    ['the browser streams', RunEventsService, 'redis', 'STREAM_REDIS_CLIENT'],
  ])('%s has the connection that is meant for it', async (_label, service, field, token) => {
    expect(await connectionOf(service as Type, field)).toEqual({ madeFor: token });
  });

  it('every token has a connection of its own', () => {
    const clients = redisProviders().map((p) => (p.useFactory as () => unknown)());
    expect(new Set(clients).size).toBe(redisProviders().length);
  });
});
