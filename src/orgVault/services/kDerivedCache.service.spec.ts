import { KDerivedCacheService, KDerivedEntry } from './kDerivedCache.service';

function makeEntry(
  kekVersion: number,
  populatedBy: KDerivedEntry['populatedBy'] = 'initialize',
): KDerivedEntry {
  return {
    kDerived: Buffer.alloc(32, kekVersion), // fill with kekVersion byte to make each unique
    kekVersion,
    populatedAt: new Date(),
    populatedBy,
  };
}

describe('KDerivedCacheService', () => {
  let svc: KDerivedCacheService;

  beforeEach(() => {
    svc = new KDerivedCacheService();
  });

  afterEach(() => {
    svc.dropAll();
  });

  // -------------------------------------------------------------------------
  // setCurrent
  // -------------------------------------------------------------------------

  it('setCurrent populates lookup; getForKekVersion returns the buffer', () => {
    const entry = makeEntry(1);
    svc.setCurrent('org-1', entry);
    const result = svc.getForKekVersion('org-1', 1);
    expect(result).toBe(entry.kDerived);
  });

  it('setCurrent overwriting zeros the old buffer before replacing it', () => {
    const old = makeEntry(1);
    const oldBuf = old.kDerived;
    svc.setCurrent('org-1', old);

    const next = makeEntry(2);
    svc.setCurrent('org-1', next);

    // old buffer must now be all zeros
    expect(oldBuf.every((b) => b === 0)).toBe(true);
    // new entry is accessible
    expect(svc.getForKekVersion('org-1', 2)).toBe(next.kDerived);
  });

  // -------------------------------------------------------------------------
  // setPrevious
  // -------------------------------------------------------------------------

  it('setPrevious throws when current is not set', () => {
    expect(() => svc.setPrevious('org-1', makeEntry(1))).toThrow();
  });

  it('setPrevious throws when new previous has the same kekVersion as current', () => {
    svc.setCurrent('org-1', makeEntry(3));
    expect(() => svc.setPrevious('org-1', makeEntry(3))).toThrow();
  });

  it('setPrevious populates previous; getForKekVersion resolves entries in current OR previous', () => {
    const curr = makeEntry(3);
    const prev = makeEntry(2);
    svc.setCurrent('org-1', curr);
    svc.setPrevious('org-1', prev);

    expect(svc.getForKekVersion('org-1', 3)).toBe(curr.kDerived);
    expect(svc.getForKekVersion('org-1', 2)).toBe(prev.kDerived);
  });

  // -------------------------------------------------------------------------
  // dropPrevious
  // -------------------------------------------------------------------------

  it('dropPrevious clears only previous; current remains; previous buffer zeroed', () => {
    const curr = makeEntry(3);
    const prev = makeEntry(2);
    svc.setCurrent('org-1', curr);
    svc.setPrevious('org-1', prev);

    const prevBuf = prev.kDerived;
    svc.dropPrevious('org-1');

    expect(prevBuf.every((b) => b === 0)).toBe(true);
    expect(svc.getForKekVersion('org-1', 2)).toBeUndefined();
    expect(svc.getForKekVersion('org-1', 3)).toBe(curr.kDerived);
  });

  // -------------------------------------------------------------------------
  // drop
  // -------------------------------------------------------------------------

  it('drop zeros + clears both entries; subsequent getForKekVersion returns undefined', () => {
    const curr = makeEntry(3);
    const prev = makeEntry(2);
    svc.setCurrent('org-1', curr);
    svc.setPrevious('org-1', prev);

    const currBuf = curr.kDerived;
    const prevBuf = prev.kDerived;
    svc.drop('org-1');

    expect(currBuf.every((b) => b === 0)).toBe(true);
    expect(prevBuf.every((b) => b === 0)).toBe(true);
    expect(svc.getForKekVersion('org-1', 3)).toBeUndefined();
    expect(svc.getForKekVersion('org-1', 2)).toBeUndefined();
  });

  // -------------------------------------------------------------------------
  // dropAll
  // -------------------------------------------------------------------------

  it('dropAll clears all orgs', () => {
    svc.setCurrent('org-1', makeEntry(1));
    svc.setCurrent('org-2', makeEntry(2));
    svc.dropAll();
    expect(svc.getForKekVersion('org-1', 1)).toBeUndefined();
    expect(svc.getForKekVersion('org-2', 2)).toBeUndefined();
  });

  // -------------------------------------------------------------------------
  // getForKekVersion — edge cases
  // -------------------------------------------------------------------------

  it('getForKekVersion with unknown version returns undefined even when current + previous exist', () => {
    svc.setCurrent('org-1', makeEntry(3));
    svc.setPrevious('org-1', makeEntry(2));
    expect(svc.getForKekVersion('org-1', 99)).toBeUndefined();
  });

  it('getForKekVersion for an org never seen returns undefined', () => {
    expect(svc.getForKekVersion('org-unknown', 1)).toBeUndefined();
  });

  // -------------------------------------------------------------------------
  // onApplicationShutdown
  // -------------------------------------------------------------------------

  it('onApplicationShutdown calls dropAll — all cached buffers are zeroed', () => {
    const curr = makeEntry(1);
    const currBuf = curr.kDerived;
    svc.setCurrent('org-1', curr);
    svc.onApplicationShutdown();
    expect(currBuf.every((b) => b === 0)).toBe(true);
    expect(svc.getForKekVersion('org-1', 1)).toBeUndefined();
  });
});
