import { ExecutionContext } from '@nestjs/common';
import { McpAuthBridgeGuard } from './mcp-auth-bridge.guard.js';

function ctxFor(req: unknown): ExecutionContext {
  return { switchToHttp: () => ({ getRequest: () => req }) } as ExecutionContext;
}

describe('McpAuthBridgeGuard', () => {
  const guard = new McpAuthBridgeGuard();

  it("returns false when req.user is missing (AuthGuard('jwt') failed upstream)", () => {
    const req: { user?: unknown; auth?: unknown } = {};
    expect(guard.canActivate(ctxFor(req))).toBe(false);
    expect(req.auth).toBeUndefined();
  });

  it('sets req.auth from req.user with the right AuthInfo shape', () => {
    const req: { user?: unknown; auth?: unknown; header?: (n: string) => string } = {
      user: {
        sub: 'u1',
        username: 'u1@example.com',
        tokenVersion: 1,
        exp: 1700000000,
        userPermissions: [{ organizationId: 'org1', permissions: ['FLOW_READ'] }],
      },
      header: (name: string) => (name.toLowerCase() === 'authorization' ? 'Bearer abc.def.ghi' : ''),
    };
    expect(guard.canActivate(ctxFor(req))).toBe(true);
    expect(req.auth).toEqual({
      token: 'abc.def.ghi',
      clientId: 'u1',
      scopes: ['FLOW_READ'],
      expiresAt: 1700000000,
      extra: { user: req.user },
    });
  });

  it('refuses a temporary password and impersonation, which the global guards do not see on this route', () => {
    const user = { sub: 'u1', username: 'u1', tokenVersion: 1, userPermissions: [] };
    expect(() => guard.canActivate(ctxFor({ user: { ...user, mustChangePassword: true } }))).toThrow(expect.objectContaining({ response: expect.objectContaining({ code: 'PASSWORD_CHANGE_REQUIRED' }) as object }) as Error);
    expect(() => guard.canActivate(ctxFor({ user, impersonation: { sessionId: 's' } }))).toThrow(expect.objectContaining({ response: expect.objectContaining({ code: 'IMPERSONATION_NOT_ALLOWED' }) as object }) as Error);
  });

  it('handles missing Authorization header by setting token to empty string (AuthGuard would have failed first, but the bridge is defensive)', () => {
    const req: { user?: unknown; auth?: unknown; header?: (n: string) => string } = {
      user: { sub: 'u1', username: 'u1', tokenVersion: 1, userPermissions: [] },
      header: () => '',
    };
    expect(guard.canActivate(ctxFor(req))).toBe(true);
    expect((req.auth as { token: string }).token).toBe('');
  });
});
