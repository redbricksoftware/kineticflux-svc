/**
 * The schedule of the polling triggers in a real Redis, with BullMQ's own workers.
 * Entries of the version before (repeatable jobs of BullMQ 5) may be left in it.
 * Needs only Redis. Run via `npm run test:int`.
 */
import { config as loadEnv } from 'dotenv';
loadEnv();

import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Logger } from '@nestjs/common';
import { Queue, Worker, type Job } from 'bullmq';
import type { Redis } from 'ioredis';
import type { Repository } from 'typeorm';
import type { Trigger, TriggerPollCursor } from '@kineticflux/shared-dto';
import type { ConnectorInstanceInternalService } from '../../connectors/internal/connectorInstanceInternal.service.js';
import type { RunsEnqueueService } from '../../runs/services/runsEnqueue.service.js';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { ShutdownCoordinator } from '../../shared/shutdownCoordinator.js';
import { TriggerPollProcessor } from '../processors/triggerPoll.processor.js';
import type { TriggerMessageIngest } from './triggerMessageIngest.service.js';
import type { TriggerPollGate } from './triggerPollGate.service.js';
import { TriggerPollScheduler, type PollJobData } from './triggerPollScheduler.service.js';

const ORG = randomUUID();
const EVERY = 60_000;
const connection = { url: process.env.REDIS_URL ?? 'redis://localhost:6379', maxRetriesPerRequest: null };

interface Row {
  triggerId: string;
  enabled: boolean;
  every: number;
}

/** What BullMQ 5 stored for a repeatable job of svc, key for key: the entry, and its next poll. */
async function addOldEntry(queue: Queue<PollJobData>, triggerId: string, every = EVERY): Promise<string> {
  const redis = (await queue.getBackend().client) as unknown as Redis;
  const key = createHash('md5').update(`${triggerId}:${every}`).digest('hex');
  const now = Date.now();
  const next = Math.floor(now / every) * every + every;
  const jobId = `repeat:${key}:${next}`;
  const age = { removeOnComplete: { age: 3600 }, removeOnFail: { age: 86400 } };
  const opts = { prevMillis: next, timestamp: now, repeat: { jobId: `poll:${triggerId}`, count: 1, every }, ...age, jobId, delay: next - now, attempts: 0 };
  await redis
    .multi()
    .zadd(queue.toKey('repeat'), next, key)
    .hset(queue.toKey(`repeat:${key}`), { name: triggerId, every })
    .hset(queue.toKey(jobId), { name: triggerId, data: JSON.stringify({ triggerId, organizationId: ORG }), opts: JSON.stringify(opts), rjk: key, timestamp: now, delay: next - now, priority: 0 })
    .zadd(queue.toKey('delayed'), next * 4096, jobId)
    .zadd(queue.toKey('marker'), next, '1')
    .exec();
  return key;
}

describe('schedule of the polling triggers — integration', () => {
  let name: string;
  let queue: Queue<PollJobData>;
  let rows: Map<string, Row>;
  /** `run` happens after that many reads of the active triggers, before the answer is used. */
  let afterRead: { reads: number; run: () => Promise<void> } | undefined;
  const open: Array<{ close(): Promise<void> }> = [];

  /** The query of the active triggers, over `rows`. */
  function repository(): Repository<Trigger> {
    let only: string | undefined;
    const qb = {
      comment: () => qb,
      innerJoin: () => qb,
      where: () => qb,
      andWhere: (_sql: string, params?: { triggerId?: string }) => {
        only = params?.triggerId ?? only;
        return qb;
      },
      select: () => qb,
      getRawMany: async () => {
        const answer = [...rows.values()].filter((r) => r.enabled && (only === undefined || r.triggerId === only)).map((r) => ({ trigger_triggerId: r.triggerId, trigger_organizationId: ORG, trigger_config: { pollIntervalMs: r.every } }));
        if (afterRead && --afterRead.reads === 0) {
          const { run } = afterRead;
          afterRead = undefined;
          await run();
        }
        return answer;
      },
    };
    return {
      createQueryBuilder: () => {
        only = undefined;
        return qb;
      },
      findOne: ({ where }: { where: { triggerId: string } }) => Promise.resolve(rows.get(where.triggerId)?.enabled ? { ...rows.get(where.triggerId), config: {} } : null),
      manager: { existsBy: () => Promise.resolve(true) },
    } as unknown as Repository<Trigger>;
  }

  /** One svc server; its queue has a connection of its own. */
  function server(): { scheduler: TriggerPollScheduler; queue: Queue<PollJobData> } {
    const own = new Queue<PollJobData>(name, { connection });
    open.push(own);
    const scheduler = new TriggerPollScheduler(
      repository(),
      repository(),
      {} as Repository<TriggerPollCursor>,
      {} as Repository<TriggerPollCursor>,
      own,
      {} as ConnectorInstanceInternalService,
      { sendMessage: () => Promise.resolve() } as unknown as KFEventEmitterV2,
      {} as TriggerMessageIngest,
      {} as RunsEnqueueService,
      {} as TriggerPollGate,
    );
    return { scheduler, queue: own };
  }

  /** Polls with svc's processor. */
  async function worker(scheduler: TriggerPollScheduler): Promise<Array<{ triggerId: string; at: number }>> {
    const polls: Array<{ triggerId: string; at: number }> = [];
    const real = scheduler.executePoll.bind(scheduler);
    jest.spyOn(scheduler, 'executePoll').mockImplementation(async (triggerId, organizationId, waitedMs) => {
      polls.push({ triggerId, at: Date.now() });
      await real(triggerId, organizationId, waitedMs);
    });
    const gate = { enter: () => Promise.resolve({ outcome: 'RUN', waitedMs: 0, release: () => Promise.resolve() }) } as unknown as TriggerPollGate;
    const processor = new TriggerPollProcessor(scheduler, gate, {} as ShutdownCoordinator);
    const w = new Worker<PollJobData>(name, (job: Job<PollJobData>, token?: string) => processor.process(job, token), { connection });
    w.on('error', () => undefined);
    open.push(w);
    await w.waitUntilReady();
    return polls;
  }

  function trigger(every = EVERY, enabled = true): string {
    const triggerId = randomUUID();
    rows.set(triggerId, { triggerId, enabled, every });
    return triggerId;
  }

  const entries = async () => (await queue.getJobSchedulers()).map(({ key, name: of, every, next }) => ({ key, name: of, every: Number(every), next: Number(next) }));
  const waiting = async () => (await queue.getJobs(['delayed', 'waiting', 'active'])).map((job) => ({ triggerId: job.data.triggerId, at: job.timestamp + (job.opts.delay ?? 0) }));

  async function until(done: () => boolean | Promise<boolean>): Promise<void> {
    const end = Date.now() + 15_000;
    while (!(await done())) {
      if (Date.now() > end) throw new Error('did not happen within 15 s');
      await sleep(20);
    }
  }

  beforeEach(() => {
    for (const level of ['log', 'warn', 'debug'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    name = `trigger-poll-${randomUUID()}`;
    queue = new Queue(name, { connection });
    rows = new Map();
    afterRead = undefined;
  });

  afterEach(async () => {
    await Promise.all(open.splice(0).map((o) => o.close()));
    await queue.obliterate({ force: true });
    await queue.close();
    jest.restoreAllMocks();
  });

  it('converts the repeatable jobs once, and keeps the time of the next poll', async () => {
    const ids = [trigger(), trigger(), trigger()];
    for (const id of ids) await addOldEntry(queue, id);
    const due = new Map((await entries()).map((e) => [e.name, e.next]));

    await server().scheduler.onApplicationBootstrap();
    const first = await entries();
    expect(first.map((e) => e.key).sort()).toEqual([...ids].sort());
    for (const e of first) expect(e).toEqual({ key: e.name, name: e.name, every: EVERY, next: due.get(e.name) });
    expect((await waiting()).map((j) => j.triggerId).sort()).toEqual([...ids].sort());

    await server().scheduler.onApplicationBootstrap();
    expect(await entries()).toEqual(first);
    expect(await waiting()).toHaveLength(3);
  });

  it('an old poll that is due at the conversion counts as polled', async () => {
    const id = trigger();
    await addOldEntry(queue, id);
    const [{ key }] = await entries();
    const due = Date.now() - 50;
    await ((await queue.getBackend().client) as unknown as Redis).zadd(queue.toKey('repeat'), due, key);
    await server().scheduler.onApplicationBootstrap();
    expect((await entries()).map((e) => [e.key, e.next])).toEqual([[id, due + EVERY]]);
  });

  it('several servers that start together leave one schedule and one next poll per trigger', async () => {
    const ids = Array.from({ length: 20 }, () => trigger());
    for (const id of ids.slice(0, 15)) await addOldEntry(queue, id);
    await Promise.all(Array.from({ length: 5 }, () => server().scheduler.onApplicationBootstrap()));
    expect((await entries()).map((e) => e.key).sort()).toEqual([...ids].sort());
    expect((await waiting()).map((j) => j.triggerId).sort()).toEqual([...ids].sort());
  });

  it('finishes what a crash between adding the new and removing the old entry left', async () => {
    const id = trigger();
    await addOldEntry(queue, id);
    const crashed = server();
    jest.spyOn(crashed.queue, 'removeJobScheduler').mockRejectedValue(new Error('gone'));
    await crashed.scheduler.onApplicationBootstrap();
    // The poll is never missing: the new entry is there before the old one goes.
    expect((await entries()).map((e) => e.key)).toContain(id);
    expect(await entries()).toHaveLength(2);

    await server().scheduler.onApplicationBootstrap();
    expect((await entries()).map((e) => e.key)).toEqual([id]);
    expect(await waiting()).toHaveLength(1);
  });

  it('polls once per interval through the conversion, with several servers', async () => {
    const every = 10_000;
    const id = trigger(every);
    await addOldEntry(queue, id, every);
    const [{ next }] = await entries();
    const servers = [server(), server()];
    const polls = await Promise.all(servers.map((s) => worker(s.scheduler)));
    await Promise.all(servers.map((s) => s.scheduler.onApplicationBootstrap()));
    await sleep(next - Date.now() + every + 1_500);
    const at = polls
      .flat()
      .map((p) => p.at)
      .sort((a, b) => a - b);
    expect(at).toHaveLength(2);
    expect(Math.abs(at[0] - next)).toBeLessThan(1_500);
    expect(Math.abs(at[1] - next - every)).toBeLessThan(1_500);
    expect((await entries()).map((e) => e.key)).toEqual([id]);
  }, 40_000);

  it('converts an entry that an old server added after the last start, with its next poll', async () => {
    const id = trigger();
    const s = server();
    await addOldEntry(queue, id);
    await s.scheduler.onApplicationBootstrap();
    await queue.removeJobScheduler(id);
    await addOldEntry(queue, id);
    const [old] = await entries();
    expect(old.key).not.toBe(id);
    const polls = await worker(s.scheduler);
    await (await queue.getDelayed())[0].promote();
    await until(async () => polls.length === 1 && (await entries()).every((e) => e.key === id));
    const now = await entries();
    expect(now).toHaveLength(1);
    expect(now[0].next).toBeGreaterThanOrEqual(old.next);
    await until(async () => (await waiting()).length === 1);
  });

  it('a new interval replaces the old one; the same interval leaves the next poll alone', async () => {
    const { scheduler } = server();
    const id = trigger();
    const config = (every: number) => ({ triggerId: id, organizationId: ORG, config: { pollIntervalMs: every } });
    await addOldEntry(queue, id);
    await scheduler.scheduleTrigger(config(EVERY));
    const [first] = await entries();
    await scheduler.scheduleTrigger(config(EVERY));
    expect(await entries()).toEqual([first]);
    await scheduler.scheduleTrigger(config(120_000));
    expect((await entries()).map((e) => [e.key, e.every])).toEqual([[id, 120_000]]);
    expect(await waiting()).toHaveLength(1);
  });

  it('corrects an interval whose change never reached Redis', async () => {
    const id = trigger();
    await server().scheduler.onApplicationBootstrap();
    rows.get(id)!.every = 120_000;
    await server().scheduler.onApplicationBootstrap();
    expect((await entries()).map((e) => [e.key, e.every])).toEqual([[id, 120_000]]);
    expect(await waiting()).toHaveLength(1);
  });

  it('switching off removes the new and the old entry, and no poll waits', async () => {
    const id = trigger();
    const { scheduler } = server();
    await addOldEntry(queue, id);
    await scheduler.scheduleTrigger({ triggerId: id, organizationId: ORG, config: { pollIntervalMs: EVERY } });
    await addOldEntry(queue, id);
    expect(await entries()).toHaveLength(2);
    await scheduler.unscheduleTrigger(id);
    expect(await entries()).toEqual([]);
    expect(await waiting()).toEqual([]);
  });

  it('the first poll comes at once; if the trigger is switched off before, no other one follows', async () => {
    const id = trigger();
    const s = server();
    await s.scheduler.scheduleTrigger({ triggerId: id, organizationId: ORG, config: { pollIntervalMs: EVERY } });
    expect((await waiting())[0].at).toBeLessThanOrEqual(Date.now());
    rows.get(id)!.enabled = false;
    await s.scheduler.unscheduleTrigger(id);
    const polls = await worker(s.scheduler);
    await until(async () => polls.length === 1 && (await waiting()).length === 0);
    expect(await entries()).toEqual([]);
  });

  it.each([1, 2])('a trigger switched off while a server starts keeps no schedule (after read %i)', async (reads) => {
    const id = trigger();
    await addOldEntry(queue, id);
    const [starting, other] = [server(), server()];
    afterRead = {
      reads,
      run: async () => {
        rows.get(id)!.enabled = false;
        await other.scheduler.unscheduleTrigger(id);
      },
    };
    await starting.scheduler.onApplicationBootstrap();
    expect(await entries()).toEqual([]);
    expect(await waiting()).toEqual([]);
  });

  it.each([1, 2])('a trigger switched on while a server starts keeps its schedule (after read %i)', async (reads) => {
    const id = trigger(EVERY, false);
    await addOldEntry(queue, id); // left over, so that the starting server wants to remove it
    const [starting, other] = [server(), server()];
    afterRead = {
      reads,
      run: async () => {
        rows.get(id)!.enabled = true;
        await other.scheduler.scheduleTrigger({ triggerId: id, organizationId: ORG, config: { pollIntervalMs: EVERY } });
      },
    };
    await starting.scheduler.onApplicationBootstrap();
    expect((await entries()).map((e) => e.key)).toEqual([id]);
    expect(await waiting()).toHaveLength(1);
  });

  it('a schedule that was left behind goes with its next poll', async () => {
    const id = trigger();
    const s = server();
    await s.scheduler.onApplicationBootstrap();
    rows.get(id)!.enabled = false; // and Redis could not be reached
    const polls = await worker(s.scheduler);
    await until(() => polls.length === 1);
    await until(async () => (await entries()).length === 0 && (await waiting()).length === 0);
  });
});
