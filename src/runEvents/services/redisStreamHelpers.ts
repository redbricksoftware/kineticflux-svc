/**
 * Typed wrappers for ioredis Redis Stream commands.
 *
 * ioredis's TypeScript overloads do not model the variadic / BLOCK+COUNT call
 * shapes for XREAD, XREADGROUP, XRANGE, XPENDING, XDEL. Prior code worked
 * around this with 5 copies of `this.redis.xXxx.bind(...) as (...)` casts.
 * This module centralises the typed call site once and removes all per-call
 * `as unknown as` / `bind(…) as` patterns from consumers.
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
  const fn = redis.xrange.bind(redis) as (...args: (string | number)[]) => Promise<StreamEntry[]>;
  if (count !== undefined) {
    return fn(key, start, end, 'COUNT', count);
  }
  return fn(key, start, end);
}

/**
 * XPENDING <key> <group> IDLE <idleMs> <start> <end> <count>
 * Returns pending entries idle for at least idleMs.
 * Each entry: [id, consumerName, idleMs, deliveryCount].
 */
export type PendingEntry = [string, string, number, number];

export function xpendingIdle(redis: Redis, key: string, group: string, idleMs: number, start: string, end: string, count: number): Promise<PendingEntry[]> {
  const fn = redis.xpending.bind(redis) as (...args: (string | number)[]) => Promise<PendingEntry[]>;
  return fn(key, group, 'IDLE', idleMs, start, end, count);
}

/**
 * XDEL <key> <id> [<id> ...]
 * Returns the number of entries removed.
 */
export function xdel(redis: Redis, key: string, ...ids: string[]): Promise<number> {
  const fn = redis.xdel.bind(redis) as (key: string, ...ids: string[]) => Promise<number>;
  return fn(key, ...ids);
}

/**
 * XACK <key> <group> <id> [<id> ...]
 * Returns the number of entries acknowledged.
 */
export function xack(redis: Redis, key: string, group: string, ...ids: string[]): Promise<number> {
  // ioredis does expose .xack properly, but some builds expose it as a method
  // that rejects non-string arguments in its overloads. Cast through the
  // variadic shape to match actual runtime behaviour.
  const fn = (redis as unknown as { xack: (key: string, group: string, ...ids: string[]) => Promise<number> }).xack;
  return fn.call(redis, key, group, ...ids) as Promise<number>;
}
