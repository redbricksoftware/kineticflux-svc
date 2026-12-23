import type { Redis } from 'ioredis';

/**
 * In-memory stand-in for the sorted-set subset of `SHARED_REDIS_CLIENT` that
 * `SseSlotAccountingService` uses: `ZREMRANGEBYSCORE`, `ZADD`, `ZCARD`,
 * `EXPIRE`, `ZSCORE`, `ZREM`, the owners of the slots with the script that releases as the owner, and the `MULTI`/`EXEC` pipeline wrapping them.
 *
 * Like {@link FakeRedisKvStore} and `FakeFanoutHub`, ONE store can back SEVERAL
 * clients so a spec can wire "pod A" and "pod B" over separate client objects
 * and assert that a slot claimed on one is visible to the other — the property
 * that distinguishes a Redis-backed cap from the process-local counter it
 * replaces, and the one a plain `jest.fn()` stub cannot demonstrate.
 *
 * Real ZSET semantics are implemented rather than stubbed (a `ZADD` of an
 * existing member updates its score without changing cardinality; a `ZREM` of
 * an absent member is a silent no-op), because those are precisely the
 * properties the accounting design leans on for reconnect handling and
 * idempotent release.
 */
export class FakeRedisZSetStore {
  /** key → member → score (epoch-ms of last heartbeat). */
  private readonly sets = new Map<string, Map<string, number>>();

  /** key → field → value. */
  private readonly hashes = new Map<string, Map<string, string>>();

  /** Set to make every subsequent command reject — for fail-open coverage. */
  failing = false;

  /**
   * Set to make `EXEC` resolve with an error in the ZCARD slot while the
   * connection itself stays up. Redis reports per-command failures inside a
   * successful `MULTI` this way, so it does NOT surface as a rejection — a
   * distinct degrade path from {@link failing} and one a caller that only
   * try/catches would miss entirely.
   */
  zcardErrors = false;

  /** Every `EXPIRE` seen, in order — for asserting the safety TTL is applied. */
  readonly expires: Array<{ key: string; ttlSeconds: number }> = [];

  /** Members currently held under `key`, for assertions. */
  members(key: string): string[] {
    return [...(this.sets.get(key)?.keys() ?? [])];
  }

  count(key: string): number {
    return this.sets.get(key)?.size ?? 0;
  }

  /** Plant a member with an explicit score — e.g. an already-stale slot. */
  put(key: string, member: string, score: number): void {
    this.entry(key).set(member, score);
  }

  score(key: string, member: string): number | undefined {
    return this.sets.get(key)?.get(member);
  }

  private entry(key: string): Map<string, number> {
    let set = this.sets.get(key);
    if (!set) {
      set = new Map<string, number>();
      this.sets.set(key, set);
    }
    return set;
  }

  private hash(key: string): Map<string, string> {
    const hash = this.hashes.get(key) ?? new Map<string, string>();
    this.hashes.set(key, hash);
    return hash;
  }

  private zremrangebyscore(key: string, min: number, max: number): number {
    const set = this.sets.get(key);
    if (!set) return 0;
    let removed = 0;
    for (const [member, score] of [...set]) {
      if (score >= min && score <= max) {
        set.delete(member);
        removed += 1;
      }
    }
    return removed;
  }

  /**
   * A client backed by this store — pass one per simulated pod.
   *
   * Every member is an arrow function so `this` stays the store rather than the
   * fake client or the MULTI chain.
   */
  client(): Redis {
    const fake = {
      zrem: (key: string, member: string): Promise<number> => {
        if (this.failing) return Promise.reject(new Error('ECONNREFUSED'));
        const set = this.sets.get(key);
        // A ZREM of an absent member removes nothing and never errors — the
        // property that makes release() safe to call twice.
        return Promise.resolve(set?.delete(member) ? 1 : 0);
      },

      // RELEASE_AS_OWNER_LUA. The script itself runs in sseSlotAccounting.int-spec.ts.
      eval: (_script: string, _keys: 2, key: string, ownersKey: string, member: string, owner: string): Promise<number> => {
        if (this.failing) return Promise.reject(new Error('ECONNREFUSED'));
        const owners = this.hash(ownersKey);
        if (owners.has(member) && owners.get(member) !== owner) return Promise.resolve(0);
        owners.delete(member);
        return Promise.resolve(this.sets.get(key)?.delete(member) ? 1 : 0);
      },

      zrangebyscore: (key: string, min: number | string, max: number | string): Promise<string[]> => {
        if (this.failing) return Promise.reject(new Error('ECONNREFUSED'));
        const lo = min === '-inf' ? Number.NEGATIVE_INFINITY : Number(min);
        const hi = max === '+inf' ? Number.POSITIVE_INFINITY : Number(max);
        const set = this.sets.get(key);
        if (!set) return Promise.resolve([]);
        // Real ZRANGEBYSCORE returns members ordered by score; the accounting
        // service only ever builds a Set from the result, but keep the ordering
        // faithful so a future caller can rely on it.
        return Promise.resolve(
          [...set.entries()]
            .filter(([, score]) => score >= lo && score <= hi)
            .sort((a, b) => a[1] - b[1])
            .map(([member]) => member),
        );
      },

      multi: () => {
        // Commands queue and only apply at exec(), matching MULTI's semantics.
        const queued: Array<() => unknown> = [];
        const chain = {
          zremrangebyscore: (key: string, min: string, max: number) => {
            queued.push(() => this.zremrangebyscore(key, min === '-inf' ? Number.NEGATIVE_INFINITY : Number(min), max));
            return chain;
          },
          zadd: (key: string, ...args: [number, string] | ['NX', number, string]) => {
            queued.push(() => {
              const set = this.entry(key);
              const [score, member] = args.length === 3 ? [args[1], args[2]] : args;
              // NX: only add, never move the score of a member already there.
              if (args.length === 3 && set.has(member)) return 0;
              // ZADD returns 1 for a NEW member, 0 when it only updated an
              // existing member's score — and cardinality is unchanged in the
              // latter case, which is what makes an agent reconnect free.
              const isNew = !set.has(member);
              set.set(member, score);
              return isNew ? 1 : 0;
            });
            return chain;
          },
          zscore: (key: string, member: string) => {
            // Redis answers a score as a string, and nil for an absent member.
            queued.push(() => this.score(key, member)?.toString() ?? null);
            return chain;
          },
          hset: (key: string, field: string, value: string) => {
            queued.push(() => this.hash(key).set(field, value).size);
            return chain;
          },
          hsetnx: (key: string, field: string, value: string) => {
            queued.push(() => (this.hash(key).has(field) ? 0 : this.hash(key).set(field, value).size));
            return chain;
          },
          zcard: (key: string) => {
            queued.push(() => this.count(key));
            return chain;
          },
          expire: (key: string, ttlSeconds: number) => {
            queued.push(() => {
              this.expires.push({ key, ttlSeconds });
              return 1;
            });
            return chain;
          },
          exec: (): Promise<Array<[Error | null, unknown]> | null> => {
            if (this.failing) return Promise.reject(new Error('ECONNREFUSED'));
            const results = queued.map((run): [Error | null, unknown] => [null, run()]);
            if (this.zcardErrors) {
              // Slot 2 is ZCARD in the admit() pipeline. A per-command error
              // inside an otherwise-successful MULTI, exactly as ioredis
              // reports it.
              const zcardSlot = results[2];
              if (zcardSlot) results[2] = [new Error('WRONGTYPE'), null];
            }
            return Promise.resolve(results);
          },
        };
        return chain;
      },
    };

    return fake as unknown as Redis;
  }
}
