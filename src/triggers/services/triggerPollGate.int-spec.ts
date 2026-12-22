/**
 * TriggerPollGate against a real Redis. Two gates share it, like two pods.
 * Run via `npm run test:int`.
 */
import { config as loadEnv } from 'dotenv';
loadEnv();

import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { POLLS_PER_ORG, TriggerPollGate, type PollAdmission } from './triggerPollGate.service.js';

const release = (a: PollAdmission): Promise<void> => (a.outcome === 'RUN' ? a.release() : Promise.reject(new Error(a.outcome)));

describe('TriggerPollGate — integration', () => {
  let redis: Redis;
  let podA: TriggerPollGate;
  let podB: TriggerPollGate;
  let org: string;
  let trigger: (n: number) => string;

  beforeAll(() => {
    redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', { maxRetriesPerRequest: null });
  });
  afterAll(() => redis.disconnect());
  beforeEach(() => {
    podA = new TriggerPollGate(redis);
    podB = new TriggerPollGate(redis);
    org = randomUUID();
    const base = randomUUID();
    trigger = (n) => `${base}-${n}`;
  });

  it('runs one poll of a trigger at a time, across pods', async () => {
    const first = await podA.enter(org, trigger(1), 'job-1');
    expect(first.outcome).toBe('RUN');
    expect((await podA.enter(org, trigger(1), 'job-2')).outcome).toBe('SKIP');
    expect((await podB.enter(org, trigger(1), 'job-3')).outcome).toBe('SKIP');
    await release(first);
    const next = await podB.enter(org, trigger(1), 'job-4');
    expect(next.outcome).toBe('RUN');
    await release(next);
  });

  it('limits the polls of one organization, and only of that one', async () => {
    const running = await Promise.all(Array.from({ length: POLLS_PER_ORG }, (_, i) => (i % 2 ? podA : podB).enter(org, trigger(i), `job-${i}`)));
    expect(running.map((a) => a.outcome)).toEqual(Array(POLLS_PER_ORG).fill('RUN'));
    expect((await podA.enter(org, trigger(99), 'job-99')).outcome).toBe('WAIT');
    const other = await podA.enter(randomUUID(), trigger(100), 'job-100');
    expect(other.outcome).toBe('RUN');

    await release(running[0]);
    const waited = await podA.enter(org, trigger(99), 'job-99');
    expect(waited.outcome).toBe('RUN');
    await Promise.all([other, waited, ...running.slice(1)].map(release));
  });

  // All triggers with the same interval fire in the same order at the same moment.
  // Without a queue the first ones would win every time and the rest never poll.
  it('serves waiting triggers in the order they came, before one that just finished', async () => {
    const running = await Promise.all(Array.from({ length: POLLS_PER_ORG }, (_, i) => podA.enter(org, trigger(i), `job-${i}`)));
    expect((await podA.enter(org, trigger(50), 'w-50')).outcome).toBe('WAIT');
    expect((await podA.enter(org, trigger(51), 'w-51')).outcome).toBe('WAIT');
    await release(running[0]);
    expect((await podA.enter(org, trigger(0), 'again')).outcome).toBe('WAIT');
    expect((await podA.enter(org, trigger(51), 'w-51')).outcome).toBe('WAIT');
    const served = await podB.enter(org, trigger(50), 'w-50');
    expect(served.outcome).toBe('RUN');
    await Promise.all([served, ...running.slice(1)].map(release));
  });

  it('tells a waiting job how many are ahead of it, and a running one how long it waited', async () => {
    const running = await Promise.all(Array.from({ length: POLLS_PER_ORG }, (_, i) => podA.enter(org, trigger(i), `job-${i}`)));
    expect(running[0]).toMatchObject({ outcome: 'RUN', waitedMs: 0 });
    expect(await podA.enter(org, trigger(50), 'w-50')).toEqual({ outcome: 'WAIT', ahead: 0 });
    expect(await podA.enter(org, trigger(51), 'w-51')).toEqual({ outcome: 'WAIT', ahead: 1 });
    await new Promise((r) => setTimeout(r, 300));
    await release(running[0]);
    const served = await podB.enter(org, trigger(50), 'w-50');
    expect(served.outcome === 'RUN' && served.waitedMs).toBeGreaterThanOrEqual(300);
    expect(served.outcome === 'RUN' && served.waitedMs).toBeLessThan(5_000);
    expect(await podA.enter(org, trigger(51), 'w-51')).toEqual({ outcome: 'WAIT', ahead: 0 });
    await Promise.all([served, ...running.slice(1)].map(release));
  });

  it('keeps one waiting job per trigger: the next interval does not add another', async () => {
    const running = await Promise.all(Array.from({ length: POLLS_PER_ORG }, (_, i) => podA.enter(org, trigger(i), `job-${i}`)));
    expect((await podA.enter(org, trigger(50), 'interval-1')).outcome).toBe('WAIT');
    expect((await podA.enter(org, trigger(50), 'interval-2')).outcome).toBe('SKIP');
    expect((await podA.enter(org, trigger(50), 'interval-1')).outcome).toBe('WAIT');
    await Promise.all(running.map(release));
  });

  it('a late release does not free the slot of the poll that came after', async () => {
    const first = await podA.enter(org, trigger(1), 'job-1');
    await redis.del(...(await redis.keys(`kf:poll-gate:${org}:*`))); // the hold ran out
    const second = await podB.enter(org, trigger(1), 'job-2');
    await release(first);
    expect((await podA.enter(org, trigger(1), 'job-3')).outcome).toBe('SKIP');
    await release(second);
  });

  it('pauses a trigger, for longer each time, and has it take one message at a time afterwards', async () => {
    const id = trigger(1);
    expect(await podA.allowance(id)).toEqual({ paused: false, oneAtATime: false });
    await podA.pause(id);
    expect(await podB.allowance(id)).toEqual({ paused: true, oneAtATime: true });
    const first = await redis.pttl(`kf:poll-gate:pause:${id}`);
    await podA.pause(id);
    expect(await redis.pttl(`kf:poll-gate:pause:${id}`)).toBeGreaterThan(first * 1.5);
    for (let i = 0; i < 12; i++) await podA.pause(id);
    expect(await redis.pttl(`kf:poll-gate:pause:${id}`)).toBeLessThanOrEqual(300_000);

    await redis.del(`kf:poll-gate:pause:${id}`);
    expect(await podA.allowance(id)).toEqual({ paused: false, oneAtATime: true });
  });
});
