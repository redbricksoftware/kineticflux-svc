// svc/src/mcp-servers/guards/perActorMcp.throttler.guard.spec.ts
import { Reflector } from '@nestjs/core';
import type { ThrottlerModuleOptions, ThrottlerStorage } from '@nestjs/throttler';
import type { McpActor } from '../../oauth/oauth.types.js';
import { PerActorMcpThrottlerGuard } from './perActorMcp.throttler.guard.js';

/** The protected `getTracker` surface this unit test drives directly. */
interface GuardInternals {
  getTracker(req: Record<string, unknown>): Promise<string>;
}

/** Reaches the protected `getTracker` via one typed boundary cast. */
function trackerOf(guard: PerActorMcpThrottlerGuard, req: Record<string, unknown>): Promise<string> {
  return (guard as unknown as GuardInternals).getTracker(req);
}

function makeUserActor(overrides: Partial<McpActor> = {}): McpActor {
  return { kind: 'user', userId: 'user-A', clientId: 'client-A', organizationId: 'org-A', mcpServerId: 'server-A', scopes: [], ...overrides };
}
function makeClientActor(overrides: Partial<McpActor> = {}): McpActor {
  return { kind: 'client', clientId: 'client-A', organizationId: 'org-A', mcpServerId: 'server-A', scopes: [], ...overrides };
}

describe('PerActorMcpThrottlerGuard', () => {
  let guard: PerActorMcpThrottlerGuard;

  beforeEach(() => {
    // ThrottlerGuard takes (options, storageService, reflector). For a unit test
    // we instantiate with minimal stubs and only exercise getTracker via the
    // protected method. Same pattern as PerUserMcpThrottlerGuard's spec.
    const options = {} as unknown as ThrottlerModuleOptions;
    const storage = {} as unknown as ThrottlerStorage;
    guard = new PerActorMcpThrottlerGuard(options, storage, new Reflector());
  });

  it('keys the tracker on a user actor → mcp-server:user:<userId>', async () => {
    const req = { mcpActor: makeUserActor({ userId: 'user-A' }), ip: '1.2.3.4' };
    const tracker = await trackerOf(guard, req);
    expect(tracker).toBe('mcp-server:user:user-A');
  });

  it('yields independent keys for different users', async () => {
    const t1 = await trackerOf(guard, { mcpActor: makeUserActor({ userId: 'user-A' }), ip: '1.2.3.4' });
    const t2 = await trackerOf(guard, { mcpActor: makeUserActor({ userId: 'user-B' }), ip: '1.2.3.4' });
    expect(t1).not.toBe(t2);
    expect(t1).toBe('mcp-server:user:user-A');
    expect(t2).toBe('mcp-server:user:user-B');
  });

  it('keys the tracker on a client actor → mcp-server:client:<clientId>', async () => {
    const req = { mcpActor: makeClientActor({ clientId: 'client-B' }), ip: '1.2.3.4' };
    const tracker = await trackerOf(guard, req);
    expect(tracker).toBe('mcp-server:client:client-B');
  });

  it('yields independent keys for different clients', async () => {
    const t1 = await trackerOf(guard, { mcpActor: makeClientActor({ clientId: 'client-A' }), ip: '1.2.3.4' });
    const t2 = await trackerOf(guard, { mcpActor: makeClientActor({ clientId: 'client-B' }), ip: '1.2.3.4' });
    expect(t1).not.toBe(t2);
    expect(t1).toBe('mcp-server:client:client-A');
    expect(t2).toBe('mcp-server:client:client-B');
  });

  it('falls back to mcp-server:ip:<ip> when req.mcpActor is absent', async () => {
    const req = { ip: '9.9.9.9' };
    const tracker = await trackerOf(guard, req);
    expect(tracker).toBe('mcp-server:ip:9.9.9.9');
  });

  it('returns mcp-server:ip:unknown when neither mcpActor nor ip is present', async () => {
    const req = {};
    const tracker = await trackerOf(guard, req);
    expect(tracker).toBe('mcp-server:ip:unknown');
  });
});
