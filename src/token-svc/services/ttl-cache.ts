interface Entry<V> {
  value: V;
  expiresAt: number;
}

/**
 * Simple TTL cache with an optional maximum-entry bound.
 *
 * W13: Without a maxEntries cap an unbounded number of unique keys (e.g.,
 * one per org) can accumulate indefinitely and grow the heap without limit.
 * When maxEntries is set and a new entry would exceed it, the cache evicts
 * the entry whose key was inserted first (FIFO on insertion order, which Map
 * guarantees). This is intentionally simple — it is not LRU.
 */
export class TtlCache<K, V> {
  private readonly entries = new Map<K, Entry<V>>();

  /**
   * @param ttlMs - Time-to-live per entry in milliseconds.
   * @param maxEntries - Optional cap on the number of live entries. When the
   *   cap is reached, the oldest-inserted key is evicted before inserting the
   *   new one. Defaults to unlimited (0 means no cap).
   */
  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries: number = 0,
  ) {}

  get(key: K): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: K, value: V): void {
    // Evict the oldest entry when the cap would be exceeded.
    if (this.maxEntries > 0 && !this.entries.has(key) && this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, { value, expiresAt: Date.now() + this.ttlMs });
  }

  delete(key: K): void {
    this.entries.delete(key);
  }

  get size(): number {
    return this.entries.size;
  }
}
