import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionENUM } from '@integrationbuilder/shared-dto';
import { PERMISSIONS_KEY } from '../decorators/permissions.decorator';
import { PermissionsRESTGuard } from './permissionsREST.guard';

function buildContext(opts: {
  required: PermissionENUM[] | undefined;
  user: unknown;
  params?: Record<string, string>;
}): ExecutionContext {
  return {
    getClass: () => ({ name: 'TestController' }),
    getHandler: () => ({ name: 'testHandler' }),
    switchToHttp: () => ({
      getRequest: () => ({ user: opts.user, params: opts.params ?? {} }),
    }),
  } as unknown as ExecutionContext;
}

describe('PermissionsRESTGuard', () => {
  const reflector = {
    getAllAndOverride: jest.fn(),
  } as unknown as Reflector;

  const guard = new PermissionsRESTGuard(reflector);

  beforeEach(() => jest.resetAllMocks());

  it('denies when no required permissions are declared', async () => {
    (reflector.getAllAndOverride as jest.Mock).mockReturnValue(undefined);
    const ctx = buildContext({
      required: undefined,
      user: { sub: 'u1', userPermissions: [] },
    });
    await expect(guard.canActivate(ctx)).resolves.toBe(false);
  });

  it('allows super-admin via SUPER_ADMIN_SUPER_ADMIN even with no matching org', async () => {
    (reflector.getAllAndOverride as jest.Mock).mockReturnValue([
      PermissionENUM.FLOW_READ,
    ]);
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
    (reflector.getAllAndOverride as jest.Mock).mockReturnValue([
      PermissionENUM.PLATFORM_ADMIN,
    ]);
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
    (reflector.getAllAndOverride as jest.Mock).mockReturnValue([
      PermissionENUM.FLOW_EDIT,
    ]);
    const ctx = buildContext({
      required: [PermissionENUM.FLOW_EDIT],
      user: {
        sub: 'u1',
        userPermissions: [
          { organizationId: 'org-A', permissions: [PermissionENUM.FLOW_EDIT] },
        ],
      },
      params: { orgId: 'org-A' },
    });
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
  });

  it('denies org member who lacks the required permission', async () => {
    (reflector.getAllAndOverride as jest.Mock).mockReturnValue([
      PermissionENUM.FLOW_EDIT,
    ]);
    const ctx = buildContext({
      required: [PermissionENUM.FLOW_EDIT],
      user: {
        sub: 'u1',
        userPermissions: [
          { organizationId: 'org-A', permissions: [PermissionENUM.FLOW_READ] },
        ],
      },
      params: { orgId: 'org-A' },
    });
    await expect(guard.canActivate(ctx)).resolves.toBe(false);
  });

  it('denies user who has the permission, but only for a different org', async () => {
    (reflector.getAllAndOverride as jest.Mock).mockReturnValue([
      PermissionENUM.FLOW_EDIT,
    ]);
    const ctx = buildContext({
      required: [PermissionENUM.FLOW_EDIT],
      user: {
        sub: 'u1',
        userPermissions: [
          { organizationId: 'org-B', permissions: [PermissionENUM.FLOW_EDIT] },
        ],
      },
      params: { orgId: 'org-A' },
    });
    await expect(guard.canActivate(ctx)).resolves.toBe(false);
  });
});
