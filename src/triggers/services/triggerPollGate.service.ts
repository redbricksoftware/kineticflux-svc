import { randomUUID } from 'node:crypto';
import { totalmem } from 'node:os';
import { getHeapStatistics } from 'node:v8';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { ALLOW_MULTIPLE_ORGANIZATIONS_ENV } from '../../organization/services/organizationLimit.service.js';
import { posIntEnv } from '../../shared/config/posIntEnv.js';
import { requireBoolEnv } from '../../shared/config/requireBoolEnv.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';

const MB = 1024 * 1024;
const MESSAGE_SHARE = 1 / 3;
const BUDGET_SHARE = 1 / 8;
const IN_USE = 225 * MB;
const HEAP_PER_POLL = 12 * MB;
const MIN_POLLS = 2;
const MAX_POLLS = 10;

function newSpaceMb(availableMb: number, nodeMajor = Number.parseInt(process.versions.node, 10)): number {
  const safeMb = Math.max(1, availableMb);
  const forNew = Math.min(192, (48 * 2 ** Math.ceil(Math.log2(safeMb))) / 1024);
  return nodeMajor >= 26 ? forNew / 2 : forNew;
}

/** The part of the heap for objects that stay, in bytes: without the space for new ones, which Node counts in. */
export function heapForWhatStays(heapLimit = getHeapStatistics().heap_size_limit, memory = Math.min(process.constrainedMemory() || Infinity, totalmem()), nodeMajor = Number.parseInt(process.versions.node, 10)): number {
  return heapLimit - newSpaceMb(memory / MB, nodeMajor) * MB;
}

/**
 * How many polls the heap has room for if everything comes at once: the budget, one message
 * beyond it, and the first message of each poll (4 in a 1 GB container, 10 from ~1.3 GB on).
 */
export function defaultPollConcurrency(heap = heapForWhatStays()): number {
  const left = heap * (1 - BUDGET_SHARE - MESSAGE_SHARE) - IN_USE;
  return Math.max(MIN_POLLS, Math.min(MAX_POLLS, Math.floor(left / HEAP_PER_POLL)));
}

/**
 * Polls one pod runs at the same time: as many as its heap has room for. A long poll on an empty
 * queue takes up to 20 s, so at BullMQ's default of 1 a few idle triggers delay everyone else's
 * (runner-110-02).
 */
export const POLL_CONCURRENCY = posIntEnv(process.env.TRIGGER_POLL_CONCURRENCY, defaultPollConcurrency());

/**
 * The only organization of an installation gets every place of a pod. Among several, one place
 * stays free of each, or its idle queues would keep a small pod from all others.
 */
export const defaultPollsPerOrg = (concurrency: number, severalOrganizations: boolean): number => (severalOrganizations ? Math.max(1, Math.min(4, concurrency - 1)) : concurrency);

/** Polls of one organization that may run at the same time, over all pods. */
export const POLLS_PER_ORG = posIntEnv(process.env.TRIGGER_POLL_ORG_CONCURRENCY, defaultPollsPerOrg(POLL_CONCURRENCY, requireBoolEnv(ALLOW_MULTIPLE_ORGANIZATIONS_ENV, process.env[ALLOW_MULTIPLE_ORGANIZATIONS_ENV], false)));

const PREFIX = 'kf:poll-gate:';

/** A place is held this long without renewal, so a crashed pod frees it soon. */
const HOLD_MS = 30_000;
const RENEW_MS = 10_000;
/** A waiting job asks every few seconds. Silent for this long, it is gone. */
const WAITING_MS = 30_000;

const PAUSE_BASE_MS = 30_000;
const PAUSE_MAX_MS = 300_000;
/** After this long without trouble a trigger takes whole batches again. */
const TROUBLE_TTL_MS = 3_600_000;

export type PollAdmission =
  | { outcome: 'RUN'; waitedMs: number; release: () => Promise<void> }
  /** The trigger is being polled, or an earlier job of it waits already. */
  | { outcome: 'SKIP' }
  /** The organization is at its limit: ask again with the same job. `ahead` others come first. */
  | { outcome: 'WAIT'; ahead: number };

/**
 * KEYS: active zset (trigger → end of hold), owners hash, waiting zset
 * (trigger → since), asked zset (trigger → last asked), waiting jobs hash.
 *
 * A waiting trigger gets a free place only when no older one needs it. Each comes at least 1 ms
 * after the one before: Redis sorts equal times by name.
 * Returns the outcome, and with RUN the time waited (ms), with WAIT the number ahead.
 */
const ENTER_LUA = `
  local t = redis.call('TIME')
  local now = t[1] * 1000 + math.floor(t[2] / 1000)
  local trigger, owner, job = ARGV[1], ARGV[2], ARGV[3]
  local limit, hold, waitTtl = tonumber(ARGV[4]), tonumber(ARGV[5]), tonumber(ARGV[6])

  redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
  for _, gone in ipairs(redis.call('ZRANGEBYSCORE', KEYS[4], '-inf', now - waitTtl)) do
    redis.call('ZREM', KEYS[3], gone)
    redis.call('ZREM', KEYS[4], gone)
    redis.call('HDEL', KEYS[5], gone)
  end

  if redis.call('ZSCORE', KEYS[1], trigger) then return { 'SKIP', 0 } end
  local waitingJob = redis.call('HGET', KEYS[5], trigger)
  if waitingJob and waitingJob ~= job then return { 'SKIP', 0 } end

  local ahead = redis.call('ZRANK', KEYS[3], trigger) or redis.call('ZCARD', KEYS[3])
  local result
  if limit - redis.call('ZCARD', KEYS[1]) > ahead then
    result = { 'RUN', math.max(0, now - (redis.call('ZSCORE', KEYS[3], trigger) or now)) }
    redis.call('ZADD', KEYS[1], now + hold, trigger)
    redis.call('HSET', KEYS[2], trigger, owner)
    redis.call('ZREM', KEYS[3], trigger)
    redis.call('ZREM', KEYS[4], trigger)
    redis.call('HDEL', KEYS[5], trigger)
  else
    if not redis.call('ZSCORE', KEYS[3], trigger) then
      local last = redis.call('ZRANGE', KEYS[3], -1, -1, 'WITHSCORES')[2]
      redis.call('ZADD', KEYS[3], last and math.max(now, last + 1) or now, trigger)
    end
    redis.call('ZADD', KEYS[4], now, trigger)
    redis.call('HSET', KEYS[5], trigger, job)
    result = { 'WAIT', ahead }
  end
  for _, key in ipairs(KEYS) do redis.call('PEXPIRE', key, 600000) end
  return result
`;

const RENEW_LUA = `
  if redis.call('HGET', KEYS[2], ARGV[1]) ~= ARGV[2] then return 0 end
  local t = redis.call('TIME')
  redis.call('ZADD', KEYS[1], t[1] * 1000 + math.floor(t[2] / 1000) + ARGV[3], ARGV[1])
  redis.call('PEXPIRE', KEYS[1], 600000)
  redis.call('PEXPIRE', KEYS[2], 600000)
  return 1
`;

const RELEASE_LUA = `
  if redis.call('HGET', KEYS[2], ARGV[1]) ~= ARGV[2] then return 0 end
  redis.call('ZREM', KEYS[1], ARGV[1])
  return redis.call('HDEL', KEYS[2], ARGV[1])
`;

const PAUSE_LUA = `
  local n = redis.call('INCR', KEYS[2])
  redis.call('PEXPIRE', KEYS[2], ARGV[3])
  local ms = math.min(tonumber(ARGV[2]), ARGV[1] * 2 ^ math.min(n - 1, 10))
  redis.call('SET', KEYS[1], 1, 'PX', string.format('%d', ms))
  return ms
`;

/**
 * Which triggers may poll now. A poll holds one of the few worker slots of a pod
 * for up to a minute when the customer's queue does not answer, so
 *
 *  - a trigger is polled once at a time, and
 *  - an organization gets a limited number of polls at a time,
 *
 * both over all pods. It also remembers which triggers had to give messages back
 * (`pause`, `allowance`).
 */
@Injectable()
export class TriggerPollGate {
  private readonly logger = new Logger(TriggerPollGate.name);

  constructor(@Inject(IB_REDIS_CLIENT) private readonly redis: Redis) {}

  /** Rejects when Redis does not answer: then nobody may poll. */
  async enter(organizationId: string, triggerId: string, jobId: string): Promise<PollAdmission> {
    const base = `${PREFIX}${organizationId}:`;
    const owner = randomUUID();
    const hold = [`${base}active`, `${base}owners`] as const;
    const [outcome, n] = (await this.redis.eval(ENTER_LUA, 5, ...hold, `${base}waiting`, `${base}asked`, `${base}jobs`, triggerId, owner, jobId, POLLS_PER_ORG, HOLD_MS, WAITING_MS)) as [PollAdmission['outcome'], number];
    if (outcome === 'SKIP') return { outcome };
    if (outcome === 'WAIT') return { outcome, ahead: n };

    const renewal = setInterval(() => {
      this.redis.eval(RENEW_LUA, 2, ...hold, triggerId, owner, HOLD_MS).catch((err: unknown) => this.logger.warn('Could not renew the poll place', { err, triggerId }));
    }, RENEW_MS);
    renewal.unref?.();
    return {
      outcome,
      waitedMs: n,
      release: async () => {
        clearInterval(renewal);
        await this.redis.eval(RELEASE_LUA, 2, ...hold, triggerId, owner).catch((err: unknown) => this.logger.warn('Could not release the poll place; it runs out by itself', { err, triggerId }));
      },
    };
  }

  /**
   * Stop polling this trigger for a while, longer each time, and take one message
   * at a time for the hour after. Called when messages were received and then no
   * run could be started: that used up a delivery attempt of each of them.
   */
  async pause(triggerId: string): Promise<void> {
    const [pause, trouble] = this.troubleKeys(triggerId);
    await this.redis.eval(PAUSE_LUA, 2, pause, trouble, PAUSE_BASE_MS, PAUSE_MAX_MS, TROUBLE_TTL_MS).catch((err: unknown) => this.logger.warn('Could not pause the trigger', { err, triggerId }));
  }

  async allowance(triggerId: string): Promise<{ paused: boolean; oneAtATime: boolean }> {
    try {
      const [paused, trouble] = await this.redis.mget(...this.troubleKeys(triggerId));
      return { paused: paused !== null, oneAtATime: trouble !== null };
    } catch {
      return { paused: false, oneAtATime: false };
    }
  }

  private troubleKeys(triggerId: string): [pause: string, trouble: string] {
    return [`${PREFIX}pause:${triggerId}`, `${PREFIX}trouble:${triggerId}`];
  }
}
