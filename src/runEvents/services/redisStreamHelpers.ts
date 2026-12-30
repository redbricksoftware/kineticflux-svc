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
 * underlying ioredis client and add no buffering or retries of their own. Those
 * that end in `Within` also limit how much one reply brings into memory.
 */

import type { Redis } from 'ioredis';

const IDS_IN_ONE_SCRIPT = 500;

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

const BYTES_OF_LUA = `
local function bytesOf(entry)
  local n = 0
  for _, field in ipairs(entry[2]) do n = n + #field end
  return n
end
`;

/** Entries one by one, until there are ARGV[count] or they take ARGV[bytes]. Only the last one may go beyond that. */
const READ_GROUP_WITHIN_LUA = `${BYTES_OF_LUA}
local got, bytes = {}, 0
while #got < tonumber(ARGV[3]) and bytes < tonumber(ARGV[4]) do
  local reply = redis.call('XREADGROUP', 'GROUP', ARGV[1], ARGV[2], 'COUNT', 1, 'STREAMS', KEYS[1], '>')
  if not reply then break end
  local entry = reply[1][2][1]
  got[#got + 1] = entry
  bytes = bytes + bytesOf(entry)
end
return got
`;
const RANGE_WITHIN_LUA = `${BYTES_OF_LUA}
local got, bytes, cursor = {}, 0, ARGV[1]
while #got < tonumber(ARGV[2]) and bytes < tonumber(ARGV[3]) do
  local entry = redis.call('XRANGE', KEYS[1], '(' .. cursor, '+', 'COUNT', 1)[1]
  if not entry then break end
  got[#got + 1] = entry
  cursor = entry[1]
  bytes = bytes + bytesOf(entry)
end
return {(#got >= tonumber(ARGV[2]) or bytes >= tonumber(ARGV[3])) and 1 or 0, got}
`;
/** Returns how many of the ids it has looked up, and what it has found. */
const ENTRIES_WITHIN_LUA = `${BYTES_OF_LUA}
local got, bytes, looked = {}, 0, 0
for i = 2, #ARGV do
  if bytes >= tonumber(ARGV[1]) then break end
  looked = looked + 1
  local entry = redis.call('XRANGE', KEYS[1], ARGV[i], ARGV[i])[1]
  if entry then
    got[#got + 1] = entry
    bytes = bytes + bytesOf(entry)
  end
end
return {looked, got}
`;

/** Ordinary events have a few KB. One with a large result of a tool can have many MB, and a hundred of those do not fit into memory. */
export const READ_BYTES = 8 * 1024 * 1024;

const charsOf = ([, fields]: StreamEntry): number => fields.reduce((n, field) => n + field.length, 0);

/**
 * XREADGROUP for new entries that waits for the first one, and then takes those that are there up to `count` and
 * {@link READ_BYTES}. Without the rest when that fails: whatever was delivered and not returned stays pending, and the
 * reaper brings it.
 */
export async function xreadgroupWithin(redis: Redis, group: string, consumer: string, key: string, count: number, blockMs: number, onRestFailed: (err: Error) => void): Promise<StreamEntry[]> {
  const first = (await xreadgroup(redis, group, consumer, key, 1, blockMs))?.[0]?.[1] ?? [];
  const left = READ_BYTES - first.reduce((n, entry) => n + charsOf(entry), 0);
  if (first.length === 0 || first.length >= count || left <= 0) return first;
  try {
    return [...first, ...((await redis.eval(READ_GROUP_WITHIN_LUA, 1, key, group, consumer, count - first.length, left)) as StreamEntry[])];
  } catch (err) {
    onRestFailed(err as Error);
    return first;
  }
}

/** XRANGE for the entries after `cursor`, up to `count` and `bytes`. `more`: there may be others. */
export async function xrangeWithin(redis: Redis, key: string, cursor: string, count: number, bytes = READ_BYTES): Promise<{ entries: StreamEntry[]; more: boolean }> {
  const [more, entries] = (await redis.eval(RANGE_WITHIN_LUA, 1, key, cursor, count, bytes)) as [0 | 1, StreamEntry[]];
  return { entries, more: more === 1 };
}

/** XREAD that waits for the first entry after `cursor`, and then takes more as {@link xrangeWithin} does. */
export async function xreadWithin(redis: Redis, key: string, cursor: string, count: number, blockMs: number): Promise<StreamEntry[]> {
  const first = (await xread(redis, key, cursor, 1, blockMs))?.[0]?.[1] ?? [];
  const last = first.at(-1);
  const left = READ_BYTES - first.reduce((n, entry) => n + charsOf(entry), 0);
  if (!last || first.length >= count || left <= 0) return first;
  // When this fails, nothing is lost: the caller goes on after what it got.
  const rest = await xrangeWithin(redis, key, last[0], count - first.length, left).catch(() => null);
  return [...first, ...(rest?.entries ?? [])];
}

/** The entries with these ids, a part at a time. Those that were trimmed away are left out. */
export async function* entriesOf(redis: Redis, key: string, ids: string[]): AsyncGenerator<StreamEntry[]> {
  for (let at = 0; at < ids.length;) {
    const [looked, entries] = (await redis.eval(ENTRIES_WITHIN_LUA, 1, key, READ_BYTES, ...ids.slice(at, at + IDS_IN_ONE_SCRIPT))) as [number, StreamEntry[]];
    at += looked;
    yield entries;
  }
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
