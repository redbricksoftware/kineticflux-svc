import { Injectable, OnApplicationShutdown } from '@nestjs/common';

/** The version in use, and the one that a key change in progress is moving to or has just left. */
const VERSIONS_KEPT = 2;

/**
 * K_derived per organization and KEK version, in this process only.
 *
 * The cache owns its buffers: it stores a copy of what it is given and hands
 * out copies. So nothing that happens to the cache (a token verified again, a
 * lock, a key change) can alter a key that somebody is using (svc-074-02,
 * svc-076-01, svc-077-02), and whoever gets a key zeroes it when done.
 *
 * A KEK version names one key forever, so entries never go stale, and storing a
 * version does not replace another one (svc-077-09).
 */
@Injectable()
export class KDerivedCacheService implements OnApplicationShutdown {
  private readonly keys = new Map<string, Map<number, Buffer>>();

  /** Remember a key. The caller keeps its buffer. */
  put(orgId: string, kekVersion: number, kDerived: Buffer): void {
    const versions = this.keys.get(orgId) ?? new Map<number, Buffer>();
    this.keys.set(orgId, versions);
    versions.get(kekVersion)?.fill(0);
    versions.set(kekVersion, Buffer.from(kDerived));
    for (const old of [...versions.keys()].sort((a, b) => b - a).slice(VERSIONS_KEPT)) this.remove(versions, old);
  }

  /** A copy of the key that the caller owns and zeroes, or undefined. */
  getForKekVersion(orgId: string, kekVersion: number): Buffer | undefined {
    const key = this.keys.get(orgId)?.get(kekVersion);
    return key && Buffer.from(key);
  }

  has(orgId: string, kekVersion: number): boolean {
    return this.keys.get(orgId)?.has(kekVersion) ?? false;
  }

  /** Forget the versions before `kekVersion`: no secret is encrypted with them any more. */
  dropBelow(orgId: string, kekVersion: number): void {
    const versions = this.keys.get(orgId);
    for (const version of [...(versions?.keys() ?? [])]) if (version < kekVersion) this.remove(versions!, version);
    if (versions?.size === 0) this.keys.delete(orgId);
  }

  /** Organizations this process currently holds a key for. */
  orgIds(): string[] {
    return [...this.keys.keys()];
  }

  drop(orgId: string): void {
    for (const key of this.keys.get(orgId)?.values() ?? []) key.fill(0);
    this.keys.delete(orgId);
  }

  dropAll(): void {
    for (const orgId of this.orgIds()) this.drop(orgId);
  }

  onApplicationShutdown(): void {
    this.dropAll();
  }

  private remove(versions: Map<number, Buffer>, version: number): void {
    versions.get(version)?.fill(0);
    versions.delete(version);
  }
}
