import { withImpersonationContext, getImpersonationContext, isInImpersonationContext } from './impersonationContext.als.js';

describe('impersonationContext.als', () => {
  it('returns undefined outside an active context', () => {
    expect(getImpersonationContext()).toBeUndefined();
    expect(isInImpersonationContext()).toBe(false);
  });

  it('exposes the stored context inside withImpersonationContext', async () => {
    const ctx = { sessionId: 's1', adminUserId: 'a1', effectiveUserId: 'u1', effectiveOrgId: 'o1' };
    const seen = await withImpersonationContext(ctx, () => {
      expect(isInImpersonationContext()).toBe(true);
      return Promise.resolve(getImpersonationContext());
    });
    expect(seen).toEqual(ctx);
    expect(getImpersonationContext()).toBeUndefined();
  });

  it('propagates across awaited microtasks', async () => {
    const ctx = { sessionId: 's2', adminUserId: 'a2', effectiveUserId: 'u2', effectiveOrgId: 'o2' };
    const seen = await withImpersonationContext(ctx, async () => {
      await Promise.resolve();
      await new Promise((r) => setImmediate(r));
      return getImpersonationContext()?.sessionId;
    });
    expect(seen).toBe('s2');
  });
});
