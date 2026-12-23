/**
 * Typed wrappers for ioredis Redis Stream commands.
 *
 * ioredis's TypeScript overloads do not model the variadic BLOCK+COUNT+STREAMS
 * call shapes for XREAD / XREADGROUP, so those two helpers retain a single
 * `redis.xZZZ.bind(redis) as (...)` cast (no `as unknown as`). XRANGE, XPENDING,
 * XDEL and XACK have clean ioredis signatures and call through directly. This
 * module centralises every such call site once and keeps the casts out of
 * consumers.
 *
 * The functions below are thin call wrappers; they delegate entirely to the
 * underlying ioredis client and add no buffering or retries of their own.
 */

import type { Redis } from 'ioredis';

/** A single Redis Stream entry: [id, fields-flat-array]. */
export type StreamEntry = [string, string[]];

/** One stream's worth of results from XREAD / XREADGROUP. */
export type StreamResult = [string, StreamEntry[]];

/**
 * XREAD BLOCK <blockMs> COUNT <count> STREAMS <key> <cursor>
 * Returns null when the block timeout expires with no new entries.
 */
export function xread(redis: Redis, key: string, cursor: string, count: number, blockMs: number): Promise<StreamResult[] | null> {
  const fn = redis.xread.bind(redis) as (...args: (string | number)[]) => Promise<StreamResult[] | null>;
  return fn('BLOCK', blockMs, 'COUNT', count, 'STREAMS', key, cursor);
}

/**
 * XREADGROUP GROUP <group> <consumer> [BLOCK <ms>] COUNT <count> STREAMS <key> >
 * Returns null when blocking and no entries arrive within the timeout.
 */
export function xreadgroup(redis: Redis, group: string, consumer: string, key: string, count: number, blockMs: number): Promise<StreamResult[] | null> {
  const fn = redis.xreadgroup.bind(redis) as (...args: (string | number)[]) => Promise<StreamResult[] | null>;
  return fn('GROUP', group, consumer, 'BLOCK', blockMs, 'COUNT', count, 'STREAMS', key, '>');
}

/**
 * XRANGE <key> <start> <end> [COUNT <count>]
 * Returns entries in the half-open range [start, end].
 */
export function xrange(redis: Redis, key: string, start: string, end: string, count?: number): Promise<StreamEntry[]> {
  if (count !== undefined) {
    return redis.xrange(key, start, end, 'COUNT', count);
  }
  return redis.xrange(key, start, end);
}

/**
 * XREVRANGE <key> <end> <start> [COUNT <count>]
 * Returns entries in REVERSE order over [start, end]. Use end='+' start='-'
 * COUNT=1 to fetch the single newest entry's id (the stream tail).
 */
export function xrevrange(redis: Redis, key: string, end: string, start: string, count?: number): Promise<StreamEntry[]> {
  if (count !== undefined) {
    return redis.xrevrange(key, end, start, 'COUNT', count);
  }
  return redis.xrevrange(key, end, start);
}

/**
 * XPENDING <key> <group> IDLE <idleMs> <start> <end> <count>
 * Returns pending entries idle for at least idleMs.
 * Each entry: [id, consumerName, idleMs, deliveryCount].
 */
export type PendingEntry = [string, string, number, number];

export function xpendingIdle(redis: Redis, key: string, group: string, idleMs: number, start: string, end: string, count: number): Promise<PendingEntry[]> {
  return redis.xpending(key, group, 'IDLE', idleMs, start, end, count) as Promise<PendingEntry[]>;
}

/** XPENDING <key> <group> <start> <end> <count>: what was delivered to any consumer and is not acknowledged. */
export function xpending(redis: Redis, key: string, group: string, start: string, end: string, count: number): Promise<PendingEntry[]> {
  return redis.xpending(key, group, start, end, count) as Promise<PendingEntry[]>;
}

/**
 * A claimed entry. The payload is `null` on Redis < 7 when the stream entry
 * behind a still-pending id has been trimmed away; Redis >= 7 instead evicts
 * such an id from the PEL and omits it from the reply entirely.
 */
export type ClaimedEntry = [string, string[] | null];

/**
 * XCLAIM <key> <group> <consumer> <min-idle-time> <id> [<id> ...]
 *
 * Transfers ownership of the listed pending entries to `consumer` and returns
 * them in XRANGE's `[id, fields]` shape — so a caller that claims an entry does
 * NOT need a follow-up XRANGE to read its payload.
 *
 * `minIdleMs` is the whole point: Redis only hands over an entry that has been
 * idle at least that long, and a successful claim RESETS that idle time to 0.
 * Two consumers racing for the same entry therefore cannot both win — the
 * loser's claim matches nothing and it gets back an empty array. This is the
 * ownership gate `runEventsConsumer.reaperSweep` relies on to be a single
 * writer for reprocessing and for dead-lettering.
 *
 * Called WITHOUT `JUSTID`, which is also load-bearing: only the full form
 * increments the per-entry delivery counter that XPENDING reports, and that
 * counter is the reaper's retry budget.
 */
export function xclaim(redis: Redis, key: string, group: string, consumer: string, minIdleMs: number, ...ids: string[]): Promise<ClaimedEntry[]> {
  return redis.xclaim(key, group, consumer, minIdleMs, ...ids) as Promise<ClaimedEntry[]>;
}

/**
 * Renews the claim of `consumer` on what it still holds, without counting a delivery. An entry that was
 * acknowledged, trimmed away or taken by another consumer stays as it is. The look and the claim are one step.
 *
 * With `ARGV[3]` the entries are given back instead: idle for so long, and without their last delivery.
 */
const KEEP_CLAIMS_LUA = `
local mine = {}
for i = 4, #ARGV do
  local id = ARGV[i]
  local entry = redis.call('XPENDING', KEYS[1], ARGV[1], id, id, 1)[1]
  if entry and entry[2] == ARGV[2] then
    local got
    if ARGV[3] == '' then
      got = redis.call('XCLAIM', KEYS[1], ARGV[1], ARGV[2], 0, id, 'JUSTID')
    else
      got = redis.call('XCLAIM', KEYS[1], ARGV[1], ARGV[2], 0, id, 'IDLE', ARGV[3], 'RETRYCOUNT', math.max(entry[4] - 1, 0), 'JUSTID')
    end
    if #got > 0 then mine[#mine + 1] = id end
  end
end
return mine
`;
const IDS_IN_ONE_SCRIPT = 500;

async function keepOrGiveBack(redis: Redis, key: string, group: string, consumer: string, idleMs: number | '', ids: string[], isStillMeant: (id: string) => boolean = () => true): Promise<string[]> {
  const mine: string[] = [];
  for (let i = 0; i < ids.length; i += IDS_IN_ONE_SCRIPT) {
    const some = ids.slice(i, i + IDS_IN_ONE_SCRIPT).filter(isStillMeant);
    if (some.length > 0) mine.push(...((await redis.eval(KEEP_CLAIMS_LUA, 1, key, group, consumer, idleMs, ...some)) as string[]));
  }
  return mine;
}

/**
 * For entries that wait or are worked on: the reaper leaves them alone. Returns those that are still of this consumer.
 * Many take several scripts. `isHeld` is asked before each, so that what was given back in between is not claimed again.
 */
export function renewClaims(redis: Redis, key: string, group: string, consumer: string, ids: string[], isHeld: (id: string) => boolean): Promise<string[]> {
  return keepOrGiveBack(redis, key, group, consumer, '', ids, isHeld);
}

/** For entries on which no work has begun: the next sweep of any reaper takes them, and no attempt is used up. */
export function giveBackClaims(redis: Redis, key: string, group: string, consumer: string, idleMs: number, ids: string[]): Promise<string[]> {
  return keepOrGiveBack(redis, key, group, consumer, idleMs, ids);
}

/**
 * XDEL <key> <id> [<id> ...]
 * Returns the number of entries removed.
 */
export function xdel(redis: Redis, key: string, ...ids: string[]): Promise<number> {
  return redis.xdel(key, ...ids);
}

/**
 * XACK <key> <group> <id> [<id> ...]
 * Returns the number of entries acknowledged.
 */
export function xack(redis: Redis, key: string, group: string, ...ids: string[]): Promise<number> {
  return redis.xack(key, group, ...ids);
}

/**
 * KEYS: a sorted set of consumers by the time at which each last said that it is able. ARGV: the consumer,
 * whether it is, and for how many milliseconds that counts. Returns how many others are.
 * By the clock of Redis, as those of the servers may differ. One that says nothing any more is forgotten.
 */
const SAY_WHETHER_ABLE_LUA = `
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
redis.call('ZREM', KEYS[1], ARGV[1])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - ARGV[3])
local others = redis.call('ZCARD', KEYS[1])
if ARGV[2] == '1' then redis.call('ZADD', KEYS[1], now, ARGV[1]) end
redis.call('PEXPIRE', KEYS[1], ARGV[3])
return others
`;

export async function sayWhetherAble(redis: Redis, key: string, consumer: string, isAble: boolean, countsForMs: number): Promise<number> {
  return (await redis.eval(SAY_WHETHER_ABLE_LUA, 1, key, consumer, isAble ? '1' : '0', countsForMs)) as number;
}
