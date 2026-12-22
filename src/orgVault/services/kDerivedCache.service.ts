import { Injectable, OnApplicationShutdown } from '@nestjs/common';

export interface KDerivedEntry {
  kDerived: Buffer;
  kekVersion: number;
  populatedAt: Date;
  populatedBy: 'initialize' | 'verify-token' | 'rotate' | 'rotate-preview' | 'rotate-commit' | 'recover' | 'rotation-resume' | 'auto-unseal';
}

interface OrgCacheSlot {
  current: KDerivedEntry;
  previous?: KDerivedEntry;
}

@Injectable()
export class KDerivedCacheService implements OnApplicationShutdown {
  private cache = new Map<string, OrgCacheSlot>();

  /**
   * Store a new current K_derived for the given org.
   * If a current entry already exists its buffer is zeroed before replacement.
   */
  setCurrent(orgId: string, entry: KDerivedEntry): void {
    const slot = this.cache.get(orgId);
    if (slot) {
      this.zeroEntry(slot.current);
      slot.current = entry;
    } else {
      this.cache.set(orgId, { current: entry });
    }
  }

  /**
   * Store a previous K_derived for the given org.
   * Throws if:
   *   - current is not set (no slot exists yet)
   *   - the proposed previous has the same kekVersion as current
   */
  setPrevious(orgId: string, entry: KDerivedEntry): void {
    const slot = this.cache.get(orgId);
    if (!slot) {
      throw new Error(`KDerivedCacheService.setPrevious: no current entry for org "${orgId}"; call setCurrent first`);
    }
    if (entry.kekVersion === slot.current.kekVersion) {
      throw new Error(`KDerivedCacheService.setPrevious: previous kekVersion (${entry.kekVersion}) must differ from current kekVersion (${slot.current.kekVersion}) for org "${orgId}"`);
    }
    slot.previous = entry;
  }

  /**
   * Zero and remove the previous entry for the given org.
   * No-op if there is no previous entry.
   */
  dropPrevious(orgId: string): void {
    const slot = this.cache.get(orgId);
    if (!slot?.previous) return;
    this.zeroEntry(slot.previous);
    slot.previous = undefined;
  }

  /**
   * Return the K_derived buffer matching the requested kekVersion.
   * Checks current first, then previous.
   * Returns undefined if not found.
   */
  getForKekVersion(orgId: string, kekVersion: number): Buffer | undefined {
    const slot = this.cache.get(orgId);
    if (!slot) return undefined;

    if (slot.current.kekVersion === kekVersion) {
      return slot.current.kDerived;
    }
    if (slot.previous?.kekVersion === kekVersion) {
      return slot.previous.kDerived;
    }
    return undefined;
  }

  /** Organizations this process currently holds a key for. */
  orgIds(): string[] {
    return [...this.cache.keys()];
  }

  /**
   * Zero all buffers for an org and remove its map entry.
   */
  drop(orgId: string): void {
    const slot = this.cache.get(orgId);
    if (!slot) return;
    this.zeroEntry(slot.current);
    if (slot.previous) {
      this.zeroEntry(slot.previous);
    }
    this.cache.delete(orgId);
  }

  /**
   * Zero all buffers for every org and clear the map.
   */
  dropAll(): void {
    for (const slot of this.cache.values()) {
      this.zeroEntry(slot.current);
      if (slot.previous) {
        this.zeroEntry(slot.previous);
      }
    }
    this.cache.clear();
  }

  onApplicationShutdown(): void {
    this.dropAll();
  }

  /**
   * Best-effort zero-fill before releasing a K_derived buffer to GC.
   */
  private zeroEntry(entry: KDerivedEntry): void {
    entry.kDerived.fill(0);
  }
}
