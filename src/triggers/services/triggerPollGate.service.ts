import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { posIntEnv } from '../../shared/config/posIntEnv.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';

/** Polls of one organization that may run at the same time, over all pods. */
export const POLLS_PER_ORG = posIntEnv(process.env.TRIGGER_POLL_ORG_CONCURRENCY, 4);

const PREFIX = 'kf:poll-gate:';

/** A place is held this long without renewal, so a crashed pod frees it soon. */
const HOLD_MS = 30_000;
const RENEW_MS = 10_000;
/** A waiting job asks every few seconds. Silent for this long, it is gone. */
const WAITING_MS = 30_000;

const PAUSE_BASE_MS = 30_000;
const PAUSE_MAX_MS = 300_000;
/** After this long without trouble a trigger starts from a clean slate. */
const TROUBLE_TTL_MS = 3_600_000;
/** The largest batch a broker hands out by default; from here on no limit is needed. */
const FULL_BATCH = 10;

export type PollAdmission =
  | { outcome: 'RUN'; release: () => Promise<void> }
  /** The trigger is being polled, or an earlier job of it waits already. */
  | { outcome: 'SKIP' }
  /** The organization is at its limit: ask again with the same job. */
  | { outcome: 'WAIT' };

/**
 * KEYS: active zset (trigger → end of hold), owners hash, waiting zset
 * (trigger → since), asked zset (trigger → last asked), waiting jobs hash.
 *
 * A waiting trigger gets a free place only when no older one needs it.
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

  if redis.call('ZSCORE', KEYS[1], trigger) then return 'SKIP' end
  local waitingJob = redis.call('HGET', KEYS[5], trigger)
  if waitingJob and waitingJob ~= job then return 'SKIP' end

  local ahead = redis.call('ZRANK', KEYS[3], trigger) or redis.call('ZCARD', KEYS[3])
  local result
  if limit - redis.call('ZCARD', KEYS[1]) > ahead then
    redis.call('ZADD', KEYS[1], now + hold, trigger)
    redis.call('HSET', KEYS[2], trigger, owner)
    redis.call('ZREM', KEYS[3], trigger)
    redis.call('ZREM', KEYS[4], trigger)
    redis.call('HDEL', KEYS[5], trigger)
    result = 'RUN'
  else
    redis.call('ZADD', KEYS[3], 'NX', now, trigger)
    redis.call('ZADD', KEYS[4], now, trigger)
    redis.call('HSET', KEYS[5], trigger, job)
    result = 'WAIT'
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
  redis.call('SET', KEYS[3], 1, 'PX', ARGV[3])
  local ms = math.min(tonumber(ARGV[2]), ARGV[1] * 2 ^ math.min(n - 1, 10))
  redis.call('SET', KEYS[1], 1, 'PX', string.format('%d', ms))
  return ms
`;

const GROW_LUA = `
  local size = tonumber(redis.call('GET', KEYS[2]) or '0')
  if size == 0 then return 0 end
  if size * 2 >= tonumber(ARGV[1]) then return redis.call('DEL', KEYS[1], KEYS[2]) end
  redis.call('SET', KEYS[2], size * 2, 'KEEPTTL')
  return size * 2
`;

/**
 * Which triggers may poll now. A poll holds one of the few worker slots of a pod
 * for up to a minute when the customer's queue does not answer, so
 *
 *  - a trigger is polled once at a time, and
 *  - an organization gets a limited number of polls at a time,
 *
 * both over all pods. It also remembers which triggers had to give messages back
 * (`pause`, `allowance`, `grow`).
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
    const outcome = (await this.redis.eval(ENTER_LUA, 5, ...hold, `${base}waiting`, `${base}asked`, `${base}jobs`, triggerId, owner, jobId, POLLS_PER_ORG, HOLD_MS, WAITING_MS)) as PollAdmission['outcome'];
    if (outcome !== 'RUN') return { outcome };

    const renewal = setInterval(() => {
      this.redis.eval(RENEW_LUA, 2, ...hold, triggerId, owner, HOLD_MS).catch((err: unknown) => this.logger.warn('Could not renew the poll place', { err, triggerId }));
    }, RENEW_MS);
    renewal.unref?.();
    return {
      outcome,
      release: async () => {
        clearInterval(renewal);
        await this.redis.eval(RELEASE_LUA, 2, ...hold, triggerId, owner).catch((err: unknown) => this.logger.warn('Could not release the poll place; it runs out by itself', { err, triggerId }));
      },
    };
  }

  /**
   * Stop polling this trigger for a while, longer each time, and start with one
   * message afterwards. Called when a batch was received and then no run could be
   * started: every further try uses up a delivery attempt of each message in it.
   */
  async pause(triggerId: string): Promise<void> {
    const [pause, trouble, batch] = this.troubleKeys(triggerId);
    await this.redis.eval(PAUSE_LUA, 3, pause, trouble, batch, PAUSE_BASE_MS, PAUSE_MAX_MS, TROUBLE_TTL_MS).catch((err: unknown) => this.logger.warn('Could not pause the trigger', { err, triggerId }));
  }

  async allowance(triggerId: string): Promise<{ paused: boolean; maxMessages?: number }> {
    const [pause, , batch] = this.troubleKeys(triggerId);
    try {
      const [paused, size] = await this.redis.mget(pause, batch);
      return { paused: paused !== null, ...(size ? { maxMessages: Number(size) } : {}) };
    } catch {
      return { paused: false };
    }
  }

  /** A batch went through: allow twice as many next time, until nothing is held back. */
  async grow(triggerId: string): Promise<void> {
    const [, trouble, batch] = this.troubleKeys(triggerId);
    await this.redis.eval(GROW_LUA, 2, trouble, batch, FULL_BATCH).catch((err: unknown) => this.logger.warn('Could not raise the batch size', { err, triggerId }));
  }

  private troubleKeys(triggerId: string): [pause: string, trouble: string, batch: string] {
    return [`${PREFIX}pause:${triggerId}`, `${PREFIX}trouble:${triggerId}`, `${PREFIX}batch:${triggerId}`];
  }
}
