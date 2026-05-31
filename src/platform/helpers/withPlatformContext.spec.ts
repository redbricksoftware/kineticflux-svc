import { withPlatformContext, isInPlatformContext, getPlatformContext } from './withPlatformContext.js';

describe('withPlatformContext', () => {
  it('exposes platform-context inside the callback', async () => {
    expect(isInPlatformContext()).toBe(false);
    const result = await withPlatformContext({ actorUserId: 'u1', actorRole: 'PLATFORM_ADMIN' }, () => {
      expect(isInPlatformContext()).toBe(true);
      expect(getPlatformContext()).toEqual({ actorUserId: 'u1', actorRole: 'PLATFORM_ADMIN' });
      return Promise.resolve(42);
    });
    expect(result).toBe(42);
    expect(isInPlatformContext()).toBe(false);
  });

  it('isolates parallel runs (one context does not leak into a sibling)', async () => {
    const a = withPlatformContext({ actorUserId: 'a', actorRole: 'PLATFORM_ADMIN' }, async () => {
      await new Promise((r) => setTimeout(r, 10));
      return isInPlatformContext();
    });
    const b = (async () => {
      await new Promise((r) => setTimeout(r, 5));
      return isInPlatformContext();
    })();
    const [aResult, bResult] = await Promise.all([a, b]);
    expect(aResult).toBe(true);
    expect(bResult).toBe(false);
  });
});
