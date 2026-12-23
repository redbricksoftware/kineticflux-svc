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
function buildKeyedScenario(meta: { requireAny?: PermissionENUM[]; requireAll?: PermissionENUM[]; noCheck?: boolean; isPublic?: boolean; user?: unknown; params?: Record<string, string>; impersonation?: unknown }): {
  ctx: ExecutionContext;
  reflector: Reflector;
} {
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
    switchToHttp: () => ({ getRequest: () => ({ user: meta.user, params: meta.params ?? {}, impersonation: meta.impersonation ?? null }) }),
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

  it('denies when no required permissions are declared', () => {
    stub(undefined);
    const ctx = buildContext({
      required: undefined,
      user: { sub: 'u1', userPermissions: [] },
    });
    expect(guard.canActivate(ctx)).toBe(false);
  });

  it('allows super-admin via SUPER_ADMIN_SUPER_ADMIN even with no matching org', () => {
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
    expect(guard.canActivate(ctx)).toBe(true);
  });

  it('allows platform-admin (no orgId in path) via platform-level entry', () => {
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
    expect(guard.canActivate(ctx)).toBe(true);
  });

  it('allows org member who has the required permission for the targeted org', () => {
    stub([PermissionENUM.FLOW_EDIT]);
    const ctx = buildContext({
      required: [PermissionENUM.FLOW_EDIT],
      user: {
        sub: 'u1',
        userPermissions: [{ organizationId: 'org-A', permissions: [PermissionENUM.FLOW_EDIT] }],
      },
      params: { orgId: 'org-A' },
    });
    expect(guard.canActivate(ctx)).toBe(true);
  });

  it('denies org member who lacks the required permission', () => {
    stub([PermissionENUM.FLOW_EDIT]);
    const ctx = buildContext({
      required: [PermissionENUM.FLOW_EDIT],
      user: {
        sub: 'u1',
        userPermissions: [{ organizationId: 'org-A', permissions: [PermissionENUM.FLOW_READ] }],
      },
      params: { orgId: 'org-A' },
    });
    expect(guard.canActivate(ctx)).toBe(false);
  });

  it('denies user who has the permission, but only for a different org', () => {
    stub([PermissionENUM.FLOW_EDIT]);
    const ctx = buildContext({
      required: [PermissionENUM.FLOW_EDIT],
      user: {
        sub: 'u1',
        userPermissions: [{ organizationId: 'org-B', permissions: [PermissionENUM.FLOW_EDIT] }],
      },
      params: { orgId: 'org-A' },
    });
    expect(guard.canActivate(ctx)).toBe(false);
  });

  describe('impersonation propagation', () => {
    it('evaluates against req.impersonation.effectiveUserPermissions when impersonation is active', () => {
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
      expect(guard.canActivate(ctx)).toBe(true);
    });

    // svc-085-01: the admin has given a reason for one organization, and only that one is in the audit trail.
    it.each([
      ['with a permission', { requireAny: [PermissionENUM.FLOW_READ] }],
      ['that checks for itself', { noCheck: true }],
    ])('refuses a route %s of another organization of the impersonated user', (_name, meta) => {
      const impersonation = { effectiveUserId: 'u', effectiveOrgId: 'org-1', effectiveUserPermissions: ['org-1', 'org-2'].map((organizationId) => ({ organizationId, permissions: [PermissionENUM.FLOW_READ] })) };
      const allowed = (orgId?: string) => {
        const { ctx, reflector: keyed } = buildKeyedScenario({ ...meta, user: { sub: 'admin' }, params: orgId ? { orgId } : {}, impersonation });
        return new PermissionsRESTGuard(keyed).canActivate(ctx);
      };
      expect(allowed('org-1')).toBe(true);
      expect(allowed('org-2')).toBe(false);
    });

    it('403s a platform-only check when the impersonated user lacks PLATFORM_ADMIN', () => {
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
      expect(guard.canActivate(ctx)).toBe(false);
    });
  });

  describe('deny-by-default + opt-out precedence (global APP_GUARD)', () => {
    it('denies a route with no @RequirePermissions and no opt-out', () => {
      const { ctx, reflector } = buildKeyedScenario({ user: { sub: 'u1', userPermissions: [] } });
      const g = new PermissionsRESTGuard(reflector);
      expect(g.canActivate(ctx)).toBe(false);
    });

    it('allows a route with @NoPermissionCheck() and no @RequirePermissions', () => {
      const { ctx, reflector } = buildKeyedScenario({ noCheck: true, user: { sub: 'u1', userPermissions: [] } });
      const g = new PermissionsRESTGuard(reflector);
      expect(g.canActivate(ctx)).toBe(true);
    });

    it('allows a @Public() route even with no authenticated user', () => {
      const { ctx, reflector } = buildKeyedScenario({ isPublic: true, user: undefined });
      const g = new PermissionsRESTGuard(reflector);
      expect(g.canActivate(ctx)).toBe(true);
    });

    it('@RequirePermissions wins over a class-level @NoPermissionCheck() (still enforced)', () => {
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
      expect(g.canActivate(ctx)).toBe(false);
    });

    it('@RequirePermissions present + satisfied still allows even with class-level opt-out', () => {
      const { ctx, reflector } = buildKeyedScenario({
        requireAny: [PermissionENUM.FLOW_EDIT],
        noCheck: true,
        user: { sub: 'u1', userPermissions: [{ organizationId: 'org-A', permissions: [PermissionENUM.FLOW_EDIT] }] },
        params: { orgId: 'org-A' },
      });
      const g = new PermissionsRESTGuard(reflector);
      expect(g.canActivate(ctx)).toBe(true);
    });
  });
});
