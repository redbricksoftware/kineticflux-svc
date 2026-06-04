import { Reflector } from '@nestjs/core';
import type { ThrottlerModuleOptions, ThrottlerStorage } from '@nestjs/throttler';
import { PerUserMcpThrottlerGuard } from './perUserMcp.throttler.guard.js';

/** The protected `getTracker` surface this unit test drives directly. */
interface GuardInternals {
  getTracker(req: Record<string, unknown>): Promise<string>;
}

/** Reaches the protected `getTracker` via one typed boundary cast. */
function trackerOf(guard: PerUserMcpThrottlerGuard, req: Record<string, unknown>): Promise<string> {
  return (guard as unknown as GuardInternals).getTracker(req);
}

describe('PerUserMcpThrottlerGuard', () => {
  let guard: PerUserMcpThrottlerGuard;

  beforeEach(() => {
    // ThrottlerGuard takes (options, storageService, reflector). For a unit test
    // we instantiate with minimal stubs and only exercise getTracker via the
    // protected method. Same pattern as PerUserVendorThrottlerGuard's spec.
    const options = {} as unknown as ThrottlerModuleOptions;
    const storage = {} as unknown as ThrottlerStorage;
    guard = new PerUserMcpThrottlerGuard(options, storage, new Reflector());
  });

  it('keys the tracker on req.user.sub → mcp:sub:<sub>', async () => {
    const req = { user: { sub: 'user-A' }, ip: '1.2.3.4' };
    const tracker = await trackerOf(guard, req);
    expect(tracker).toBe('mcp:sub:user-A');
  });

  it('yields independent keys for different users', async () => {
    const t1 = await trackerOf(guard, { user: { sub: 'user-A' }, ip: '1.2.3.4' });
    const t2 = await trackerOf(guard, { user: { sub: 'user-B' }, ip: '1.2.3.4' });
    expect(t1).not.toBe(t2);
    expect(t1).toBe('mcp:sub:user-A');
    expect(t2).toBe('mcp:sub:user-B');
  });

  it('falls back to mcp:ip:<ip> when req.user is absent', async () => {
    const req = { ip: '9.9.9.9' };
    const tracker = await trackerOf(guard, req);
    expect(tracker).toBe('mcp:ip:9.9.9.9');
  });

  it('disambiguates an authed user whose sub is literally "ip:9.9.9.9" from an unauthed request from 9.9.9.9', async () => {
    const authed = await trackerOf(guard, { user: { sub: 'ip:9.9.9.9' }, ip: '9.9.9.9' });
    const anon = await trackerOf(guard, { ip: '9.9.9.9' });
    expect(authed).toBe('mcp:sub:ip:9.9.9.9');
    expect(anon).toBe('mcp:ip:9.9.9.9');
    expect(authed).not.toBe(anon);
  });

  it('uses mcp:uid:<id> when sub is absent but id is present', async () => {
    const req = { user: { id: 'uuid-123' }, ip: '1.2.3.4' };
    const tracker = await trackerOf(guard, req);
    expect(tracker).toBe('mcp:uid:uuid-123');
  });

  it('disambiguates an id of literally "ip:9.9.9.9" (uid branch) from an unauthed request from 9.9.9.9', async () => {
    const authed = await trackerOf(guard, { user: { id: 'ip:9.9.9.9' }, ip: '9.9.9.9' });
    const anon = await trackerOf(guard, { ip: '9.9.9.9' });
    expect(authed).toBe('mcp:uid:ip:9.9.9.9');
    expect(anon).toBe('mcp:ip:9.9.9.9');
    expect(authed).not.toBe(anon);
  });

  it('returns mcp:ip:unknown when neither user nor ip is present', async () => {
    const req = {};
    const tracker = await trackerOf(guard, req);
    expect(tracker).toBe('mcp:ip:unknown');
  });
});
