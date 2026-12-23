/** Real Redis: what is counted is what the two Lua scripts do to the same key (svc-1001-02). */
import { ExecutionContext, HttpException } from '@nestjs/common';
import { Redis } from 'ioredis';
import { GenericContainer, StartedTestContainer } from 'testcontainers';
import { WEBHOOK_RATE_LIMIT_PER_MIN, WebhookRateLimitGuard, webhookTriggerRateKey } from '../guards/webhook-rate-limit.guard.js';
import type { WebhookDeliveryService } from './webhookDelivery.service.js';
import { IGNORED_EVENTS_PER_MIN, WebhookIgnoredEvents } from './webhookIgnoredEvents.service.js';

const TRIGGER = '7e2c4a30-7b9c-7f8a-8c1e-1234567890ab';
let container: StartedTestContainer;
let redis: Redis;
let record: jest.Mock;
let guard: WebhookRateLimitGuard;
let ignoredEvents: WebhookIgnoredEvents;
/** Each from another address, whose own limit is not what is tested. */
let sender = 0;

beforeAll(async () => {
  container = await new GenericContainer('redis:7').withExposedPorts(6379).withStartupTimeout(60_000).start();
  redis = new Redis({ host: container.getHost(), port: container.getMappedPort(6379), maxRetriesPerRequest: null });
}, 120_000);
afterAll(async () => {
  redis?.disconnect();
  await container?.stop();
});
beforeEach(async () => {
  await redis.flushall();
  record = jest.fn().mockResolvedValue(undefined);
  guard = new WebhookRateLimitGuard(redis);
  ignoredEvents = new WebhookIgnoredEvents(redis, { record } as unknown as WebhookDeliveryService);
});

const arrive = async (): Promise<boolean> => {
  sender += 1;
  const req = { params: { triggerId: TRIGGER }, ip: `10.0.${sender >> 8}.${sender & 255}` };
  try {
    return await guard.canActivate({ switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext);
  } catch (err) {
    if (err instanceof HttpException && err.getStatus() === 429) return false;
    throw err;
  }
};
const ignore = (verified = true) => ignoredEvents.ignore({ verified, organizationId: 'org', flowId: 'flow', triggerId: TRIGGER, latencyMs: 1, sourceIp: null, userAgent: null, bodyHash: null, sigHeader: null });

it('lets the selected events in during a flood of ignored ones, up to the limit for them', async () => {
  for (let i = 0; i < WEBHOOK_RATE_LIMIT_PER_MIN * 3; i++) {
    expect(await arrive()).toBe(true);
    await ignore();
  }
  for (let i = 0; i < WEBHOOK_RATE_LIMIT_PER_MIN; i++) expect(await arrive()).toBe(true);
  expect(await arrive()).toBe(false);
  // Not one row for each of them.
  expect(record).toHaveBeenCalledTimes(WEBHOOK_RATE_LIMIT_PER_MIN);
  expect(record).toHaveBeenCalledWith(expect.objectContaining({ result: 'EVENT_NOT_SELECTED', status: 200, flowRunId: null }));
});

it('does not take an event out of the count that nobody signed (svc-1006-03)', async () => {
  for (let i = 0; i < WEBHOOK_RATE_LIMIT_PER_MIN; i++) {
    expect(await arrive()).toBe(true);
    await ignore(false);
  }
  expect(await arrive()).toBe(false);
  expect(record).toHaveBeenCalledTimes(WEBHOOK_RATE_LIMIT_PER_MIN);
});

it('counts a request with a wrong signature as before', async () => {
  for (let i = 0; i < WEBHOOK_RATE_LIMIT_PER_MIN; i++) expect(await arrive()).toBe(true);
  expect(await arrive()).toBe(false);
});

it('has a limit for ignored events as well, which ends after a minute', async () => {
  let taken = 0;
  while (await arrive()) {
    await ignore();
    taken += 1;
  }
  expect(taken).toBe(IGNORED_EVENTS_PER_MIN + WEBHOOK_RATE_LIMIT_PER_MIN);
  expect(await redis.ttl(`kf:wh:trigger:${TRIGGER}:ignored`)).toBeGreaterThan(0);
});

it('makes no count without an end when that of the guard has ended meanwhile', async () => {
  await arrive();
  await redis.del(webhookTriggerRateKey(TRIGGER));
  await ignore();
  expect(await redis.exists(webhookTriggerRateKey(TRIGGER))).toBe(0);
});

it('writes the row when Redis does not answer', async () => {
  const broken = new WebhookIgnoredEvents({ eval: jest.fn().mockRejectedValue(new Error('down')) } as unknown as Redis, { record } as unknown as WebhookDeliveryService);
  await broken.ignore({ organizationId: 'org', flowId: 'flow', triggerId: TRIGGER, latencyMs: 1, sourceIp: null, userAgent: null, bodyHash: null, sigHeader: null });
  expect(record).toHaveBeenCalledTimes(1);
});
