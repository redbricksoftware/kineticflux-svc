import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { PermissionsRESTGuard } from './permissionsREST.guard.js';
import { NO_PERMISSION_CHECK_KEY, PERMISSIONS_ALL_KEY, PERMISSIONS_KEY } from '../decorators/permissions.decorator.js';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator.js';

function buildContext(opts: { required: PermissionENUM[] | undefined; user: unknown; params?: Record<string, string>; impersonation?: unknown }): ExecutionContext {
  return {
    getClass: () => ({ name: 'TestController' }),
    getHandler: () => ({ name: 'testHandler' }),
    switchToHttp: () => ({
      getRequest: () => ({ user: opts.user, params: opts.params ?? {}, impersonation: opts.impersonation ?? null }),
    }),
  } as unknown as ExecutionContext;
}

/**
 * Builds an ExecutionContext + a key-aware Reflector mock so each metadata key
 * (PERMISSIONS_KEY, NO_PERMISSION_CHECK_KEY, IS_PUBLIC_KEY, …) can be set
 * independently — needed to test the deny-by-default + opt-out precedence.
 */
function buildKeyedScenario(meta: { requireAny?: PermissionENUM[]; requireAll?: PermissionENUM[]; noCheck?: boolean; isPublic?: boolean; user?: unknown; params?: Record<string, string> }): { ctx: ExecutionContext; reflector: Reflector } {
  const reflector = {
    getAllAndOverride: jest.fn((key: string) => {
      if (key === PERMISSIONS_KEY) return meta.requireAny;
      if (key === PERMISSIONS_ALL_KEY) return meta.requireAll;
      if (key === NO_PERMISSION_CHECK_KEY) return meta.noCheck;
      if (key === IS_PUBLIC_KEY) return meta.isPublic;
      return undefined;
    }),
  } as unknown as Reflector;
  const ctx = {
    getClass: () => ({ name: 'TestController' }),
    getHandler: () => ({ name: 'testHandler' }),
    switchToHttp: () => ({ getRequest: () => ({ user: meta.user, params: meta.params ?? {}, impersonation: null }) }),
  } as unknown as ExecutionContext;
  return { ctx, reflector };
}

describe('PermissionsRESTGuard', () => {
  const reflector = {
    getAllAndOverride: jest.fn(),
  } as unknown as Reflector;

  const guard = new PermissionsRESTGuard(reflector);

  // Key-aware stub: tests set the required-permissions array via `stub(perms)`;
  // it is returned ONLY for the permission metadata keys. The opt-out
  // (NO_PERMISSION_CHECK_KEY) and public (IS_PUBLIC_KEY) keys default to
  // undefined so the pre-existing permission-evaluation tests are unaffected by
  // the new deny-by-default short-circuits. Tests that exercise the opt-out
  // path use buildKeyedScenario() with its own dedicated reflector instead.
  const stub = (required: PermissionENUM[] | undefined): void => {
    (reflector.getAllAndOverride as jest.Mock).mockImplementation((key: string) => (key === PERMISSIONS_KEY ? required : undefined));
  };

  beforeEach(() => jest.resetAllMocks());

  it('denies when no required permissions are declared', async () => {
    stub(undefined);
    const ctx = buildContext({
      required: undefined,
      user: { sub: 'u1', userPermissions: [] },
    });
    await expect(guard.canActivate(ctx)).resolves.toBe(false);
  });

  it('allows super-admin via SUPER_ADMIN_SUPER_ADMIN even with no matching org', async () => {
    stub([PermissionENUM.FLOW_READ]);
    const ctx = buildContext({
      required: [PermissionENUM.FLOW_READ],
      user: {
        sub: 'u1',
        userPermissions: [
          {
            organizationId: null,
            permissions: [PermissionENUM.SUPER_ADMIN_SUPER_ADMIN],
          },
        ],
      },
      params: { orgId: 'org-X' },
    });
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
  });

  it('allows platform-admin (no orgId in path) via platform-level entry', async () => {
    stub([PermissionENUM.PLATFORM_ADMIN]);
    const ctx = buildContext({
      required: [PermissionENUM.PLATFORM_ADMIN],
      user: {
        sub: 'u1',
        userPermissions: [
          {
            organizationId: null,
            permissions: [PermissionENUM.PLATFORM_ADMIN],
          },
        ],
      },
    });
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
  });

  it('allows org member who has the required permission for the targeted org', async () => {
    stub([PermissionENUM.FLOW_EDIT]);
    const ctx = buildContext({
      required: [PermissionENUM.FLOW_EDIT],
      user: {
        sub: 'u1',
        userPermissions: [{ organizationId: 'org-A', permissions: [PermissionENUM.FLOW_EDIT] }],
      },
      params: { orgId: 'org-A' },
    });
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
  });

  it('denies org member who lacks the required permission', async () => {
    stub([PermissionENUM.FLOW_EDIT]);
    const ctx = buildContext({
      required: [PermissionENUM.FLOW_EDIT],
      user: {
        sub: 'u1',
        userPermissions: [{ organizationId: 'org-A', permissions: [PermissionENUM.FLOW_READ] }],
      },
      params: { orgId: 'org-A' },
    });
    await expect(guard.canActivate(ctx)).resolves.toBe(false);
  });

  it('denies user who has the permission, but only for a different org', async () => {
    stub([PermissionENUM.FLOW_EDIT]);
    const ctx = buildContext({
      required: [PermissionENUM.FLOW_EDIT],
      user: {
        sub: 'u1',
        userPermissions: [{ organizationId: 'org-B', permissions: [PermissionENUM.FLOW_EDIT] }],
      },
      params: { orgId: 'org-A' },
    });
    await expect(guard.canActivate(ctx)).resolves.toBe(false);
  });

  describe('impersonation propagation', () => {
    it('evaluates against req.impersonation.effectiveUserPermissions when impersonation is active', async () => {
      stub([PermissionENUM.FLOW_READ]);
      const ctx = buildContext({
        required: [PermissionENUM.FLOW_READ],
        user: { sub: 'admin', userPermissions: [{ organizationId: null, permissions: [PermissionENUM.PLATFORM_ADMIN] }] },
        params: { orgId: 'org-1' },
        impersonation: {
          sessionId: 's',
          adminUserId: 'admin',
          effectiveUserId: 'u',
          effectiveOrgId: 'org-1',
          effectiveUserPermissions: [{ organizationId: 'org-1', permissions: [PermissionENUM.FLOW_READ] }],
          expiresAt: new Date(),
        },
      });
      await expect(guard.canActivate(ctx)).resolves.toBe(true);
    });

    it('403s a platform-only check when the impersonated user lacks PLATFORM_ADMIN', async () => {
      stub([PermissionENUM.PLATFORM_ADMIN]);
      const ctx = buildContext({
        required: [PermissionENUM.PLATFORM_ADMIN],
        user: { sub: 'admin', userPermissions: [{ organizationId: null, permissions: [PermissionENUM.PLATFORM_ADMIN] }] },
        params: { orgId: 'org-1' },
        impersonation: {
          sessionId: 's',
          adminUserId: 'admin',
          effectiveUserId: 'u',
          effectiveOrgId: 'org-1',
          effectiveUserPermissions: [{ organizationId: 'org-1', permissions: [PermissionENUM.FLOW_READ] }],
          expiresAt: new Date(),
        },
      });
      await expect(guard.canActivate(ctx)).resolves.toBe(false);
    });
  });

  describe('deny-by-default + opt-out precedence (global APP_GUARD)', () => {
    it('denies a route with no @RequirePermissions and no opt-out', async () => {
      const { ctx, reflector } = buildKeyedScenario({ user: { sub: 'u1', userPermissions: [] } });
      const g = new PermissionsRESTGuard(reflector);
      await expect(g.canActivate(ctx)).resolves.toBe(false);
    });

    it('allows a route with @NoPermissionCheck() and no @RequirePermissions', async () => {
      const { ctx, reflector } = buildKeyedScenario({ noCheck: true, user: { sub: 'u1', userPermissions: [] } });
      const g = new PermissionsRESTGuard(reflector);
      await expect(g.canActivate(ctx)).resolves.toBe(true);
    });

    it('allows a @Public() route even with no authenticated user', async () => {
      const { ctx, reflector } = buildKeyedScenario({ isPublic: true, user: undefined });
      const g = new PermissionsRESTGuard(reflector);
      await expect(g.canActivate(ctx)).resolves.toBe(true);
    });

    it('@RequirePermissions wins over a class-level @NoPermissionCheck() (still enforced)', async () => {
      // Simulates a mostly-auth-only controller (class @NoPermissionCheck) with
      // one handler that re-declares @RequirePermissions — the permission MUST
      // still be enforced, so a user lacking it is denied.
      const { ctx, reflector } = buildKeyedScenario({
        requireAny: [PermissionENUM.FLOW_EDIT],
        noCheck: true,
        user: { sub: 'u1', userPermissions: [{ organizationId: 'org-A', permissions: [PermissionENUM.FLOW_READ] }] },
        params: { orgId: 'org-A' },
      });
      const g = new PermissionsRESTGuard(reflector);
      await expect(g.canActivate(ctx)).resolves.toBe(false);
    });

    it('@RequirePermissions present + satisfied still allows even with class-level opt-out', async () => {
      const { ctx, reflector } = buildKeyedScenario({
        requireAny: [PermissionENUM.FLOW_EDIT],
        noCheck: true,
        user: { sub: 'u1', userPermissions: [{ organizationId: 'org-A', permissions: [PermissionENUM.FLOW_EDIT] }] },
        params: { orgId: 'org-A' },
      });
      const g = new PermissionsRESTGuard(reflector);
      await expect(g.canActivate(ctx)).resolves.toBe(true);
    });
  });
});
