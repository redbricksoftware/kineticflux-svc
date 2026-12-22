import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';

/**
 * TTL for a cached resolved secret, in ms. `0` DISABLES the cache entirely.
 *
 * `min: 0` is passed explicitly — `requirePosIntEnv`'s default floor of 1 would
 * throw on the "0 = off" sentinel, and its docblock requires the caller to
 * branch on `=== 0` so "intentionally disabled" and "malformed value" stay
 * distinguishable. A typo still refuses to boot.
 *
 * Sixty seconds is chosen against what it has to cover: a Vault blip measured in
 * seconds, and the burst of resolves a single run issues. Long enough that a
 * two-minute outage lets in-flight runs keep going instead of failing every
 * secret read; short enough that it is not a second copy of the secret store.
 */
export const RESOLVED_SECRET_CACHE_TTL_MS = requirePosIntEnv('RESOLVED_SECRET_CACHE_TTL_MS', process.env['RESOLVED_SECRET_CACHE_TTL_MS'], 60_000, 0);

/**
 * Hard cap on entries, so a burst of distinct secrets cannot grow the map
 * without bound between TTL sweeps. Expired-first, then oldest-inserted.
 */
export const RESOLVED_SECRET_CACHE_MAX_ENTRIES = requirePosIntEnv('RESOLVED_SECRET_CACHE_MAX_ENTRIES', process.env['RESOLVED_SECRET_CACHE_MAX_ENTRIES'], 5_000, 1);

interface CacheEntry {
  /** Held as a Buffer, NOT a string, so it can actually be overwritten on eviction. */
  value: Buffer;
  expiresAt: number;
}

/**
 * Short-TTL cache of RESOLVED (plaintext) secret values.
 *
 * ## Why this exists
 *
 * A PHASE2 resolve costs 2–3 live Vault round-trips per secret, so during a
 * Vault outage 100% of secret reads hard-fail — every in-flight run dies at its
 * first credential-bearing vertex. The K_derived cache saves a key derivation
 * but not a round-trip, so it buys no availability at all. This turns a
 * two-minute blip from "every run fails" into "runs continue".
 *
 * ## Security posture (decided, not assumed)
 *
 * MEMORY-ONLY plaintext with a short TTL, matching the RAM posture
 * `KDerivedCacheService` already establishes: this process already holds
 * K_derived — the key that unwraps every one of these secrets — in the same
 * heap. Caching a handful of derived plaintexts for 60s does not widen the
 * trust boundary; anything that can read this map can already read K_derived and
 * decrypt at will. Nothing is written to disk, nothing crosses a process
 * boundary, and nothing is logged.
 *
 * Values are `Buffer`s specifically so eviction can overwrite them. A JS string
 * is immutable and cannot be zeroed, so a string cache would leave plaintext
 * sitting in the heap until GC decided otherwise — a materially weaker posture
 * than the K_derived cache next to it. Callers convert on read; that copy is the
 * caller's to own, exactly as `resolveSecretsForRun` already treats its decrypt
 * output.
 *
 * ## Correctness: staleness is not tolerated
 *
 * The key includes `kekVersion`, so a rotation or a PHASE1→PHASE2 migration
 * changes the key rather than shadowing it — stale entries become unreachable
 * for free and expire on their own. What that does NOT cover is a value CHANGE
 * at the same version, so `SecretRefService.update` and `softDelete` invalidate
 * explicitly. A user who rotates a credential must never see the old one come
 * back out of a cache.
 */
@Injectable()
export class ResolvedSecretCacheService implements OnApplicationShutdown {
  private readonly logger = new Logger(ResolvedSecretCacheService.name);
  private readonly cache = new Map<string, CacheEntry>();

  /** True when the operator has turned the cache off (TTL 0). */
  get enabled(): boolean {
    return RESOLVED_SECRET_CACHE_TTL_MS > 0;
  }

  private key(orgId: string, secretRefId: string, kekVersion: number | null): string {
    // PHASE1 refs have no kekVersion; `p1` keeps them in their own key space so
    // a PHASE1 value can never be served for a PHASE2 read or vice versa.
    return `${orgId}:${secretRefId}:${kekVersion ?? 'p1'}`;
  }

  /** Returns the cached plaintext, or undefined on a miss/expiry/disabled. */
  get(orgId: string, secretRefId: string, kekVersion: number | null): string | undefined {
    if (!this.enabled) return undefined;
    const k = this.key(orgId, secretRefId, kekVersion);
    const entry = this.cache.get(k);
    if (!entry) return undefined;
    if (Date.now() >= entry.expiresAt) {
      this.evict(k);
      return undefined;
    }
    return entry.value.toString('utf8');
  }

  /** Cache a resolved plaintext. No-op when disabled. */
  set(orgId: string, secretRefId: string, kekVersion: number | null, value: string): void {
    if (!this.enabled) return;
    const k = this.key(orgId, secretRefId, kekVersion);
    this.evict(k); // overwrite the old buffer rather than orphaning it
    this.sweep();
    this.cache.set(k, { value: Buffer.from(value, 'utf8'), expiresAt: Date.now() + RESOLVED_SECRET_CACHE_TTL_MS });
  }

  /**
   * Invalidate every cached version of one secret, across all kekVersions.
   *
   * Called on value update and on delete. Deliberately version-agnostic: the
   * caller knows the ref changed, not which versions of it happen to be cached,
   * and serving a superseded value is the one outcome this cache must never
   * produce.
   */
  invalidate(orgId: string, secretRefId: string): void {
    const prefix = `${orgId}:${secretRefId}:`;
    for (const k of this.cache.keys()) {
      if (k.startsWith(prefix)) this.evict(k);
    }
  }

  /** Organizations this process currently holds a plaintext for. */
  orgIds(): string[] {
    return [...new Set([...this.cache.keys()].map((k) => k.slice(0, k.indexOf(':'))))];
  }

  /** Drop and overwrite every entry for one org (vault lock / rotation teardown). */
  dropOrg(orgId: string): void {
    const prefix = `${orgId}:`;
    for (const k of this.cache.keys()) {
      if (k.startsWith(prefix)) this.evict(k);
    }
  }

  /** Drop and overwrite everything. */
  dropAll(): void {
    for (const k of [...this.cache.keys()]) this.evict(k);
  }

  onApplicationShutdown(): void {
    // Zeroed alongside KDerivedCacheService — same heap, same posture, same
    // teardown. (Neither survives `process.exit(1)`; that gap predates this and
    // is documented on the K_derived cache.)
    this.dropAll();
    this.logger.debug('resolved-secret cache cleared on shutdown');
  }

  /** Overwrite the buffer before releasing it, then remove the key. */
  private evict(k: string): void {
    const entry = this.cache.get(k);
    if (!entry) return;
    entry.value.fill(0);
    this.cache.delete(k);
  }

  /** Expired entries first; only then evict live ones to stay under the cap. */
  private sweep(): void {
    const now = Date.now();
    for (const [k, entry] of this.cache) {
      if (now >= entry.expiresAt) this.evict(k);
    }
    while (this.cache.size >= RESOLVED_SECRET_CACHE_MAX_ENTRIES) {
      const oldest = this.cache.keys().next();
      if (oldest.done) break;
      this.evict(oldest.value);
    }
  }
}
