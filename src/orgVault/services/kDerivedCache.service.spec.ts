import { KDerivedCacheService } from './kDerivedCache.service.js';

const key = (byte: number) => Buffer.alloc(32, byte);

describe('KDerivedCacheService', () => {
  let svc: KDerivedCacheService;

  beforeEach(() => {
    svc = new KDerivedCacheService();
  });

  /** The buffers the cache itself holds, to see that they are wiped. */
  const held = (): Buffer[] => [...(svc as unknown as { keys: Map<string, Map<number, Buffer>> }).keys.values()].flatMap((v) => [...v.values()]);

  it('returns the key of the version asked for, and nothing for an unknown version or org', () => {
    svc.put('org-1', 2, key(2));
    svc.put('org-1', 3, key(3));
    expect(svc.getForKekVersion('org-1', 2)).toEqual(key(2));
    expect(svc.getForKekVersion('org-1', 3)).toEqual(key(3));
    expect(svc.has('org-1', 3)).toBe(true);
    expect(svc.has('org-1', 4)).toBe(false);
    expect(svc.getForKekVersion('org-1', 4)).toBeUndefined();
    expect(svc.getForKekVersion('org-2', 3)).toBeUndefined();
  });

  it('keeps its own copy: the caller may wipe the buffer it stored', () => {
    const mine = key(1);
    svc.put('org-1', 1, mine);
    mine.fill(0);
    expect(svc.getForKekVersion('org-1', 1)).toEqual(key(1));
  });

  it.each([
    ['the same key is stored again', (c: KDerivedCacheService) => c.put('org-1', 1, key(1))],
    ['newer versions are stored', (c: KDerivedCacheService) => [2, 3, 4].forEach((v) => c.put('org-1', v, key(v)))],
    ['the org is dropped', (c: KDerivedCacheService) => c.drop('org-1')],
    ['old versions are dropped', (c: KDerivedCacheService) => c.dropBelow('org-1', 9)],
    ['the process shuts down', (c: KDerivedCacheService) => c.onApplicationShutdown()],
  ])('a key somebody is using is not touched when %s (svc-074-02, svc-076-01, svc-077-02)', (_, act) => {
    svc.put('org-1', 1, key(1));
    const inUse = svc.getForKekVersion('org-1', 1)!;
    act(svc);
    expect(inUse).toEqual(key(1));
  });

  it('storing the current version again does not forget the version before (svc-077-09)', () => {
    svc.put('org-1', 1, key(1));
    svc.put('org-1', 2, key(2));
    svc.put('org-1', 2, key(2));
    svc.put('org-1', 1, key(1));
    expect(svc.getForKekVersion('org-1', 1)).toEqual(key(1));
    expect(svc.getForKekVersion('org-1', 2)).toEqual(key(2));
  });

  it('keeps the two highest versions, and wipes the others', () => {
    svc.put('org-1', 1, key(1));
    const [first] = held();
    svc.put('org-1', 2, key(2));
    svc.put('org-1', 3, key(3));
    expect(svc.has('org-1', 1)).toBe(false);
    expect(svc.has('org-1', 2)).toBe(true);
    expect(first).toEqual(key(0));
  });

  it('dropBelow wipes the versions before the one given', () => {
    svc.put('org-1', 1, key(1));
    const [first] = held();
    svc.put('org-1', 2, key(2));
    svc.dropBelow('org-1', 2);
    expect(first).toEqual(key(0));
    expect(svc.has('org-1', 1)).toBe(false);
    expect(svc.has('org-1', 2)).toBe(true);
    svc.dropBelow('org-1', 3);
    expect(svc.orgIds()).toEqual([]);
  });

  it('drop wipes one org, dropAll and shutdown all of them', () => {
    svc.put('org-1', 1, key(1));
    svc.put('org-2', 1, key(2));
    const buffers = held();
    svc.drop('org-1');
    expect(buffers).toEqual([key(0), key(2)]);
    expect(svc.orgIds()).toEqual(['org-2']);
    svc.onApplicationShutdown();
    expect(buffers).toEqual([key(0), key(0)]);
    expect(svc.orgIds()).toEqual([]);
  });
});
