import {
  Permission,
  RoleMembership,
  User,
} from '@integrationbuilder/shared-dto';
import { PermissionENUM, RoleENUM } from '@integrationbuilder/shared-dto';
import { Repository } from 'typeorm';
import { UserService } from './user.service';

function repoStub<T>(rows: T[]): Repository<T> {
  return {
    find: jest.fn(async () => rows),
    findOne: jest.fn(
      async (opts: any) =>
        rows.find((r: any) =>
          Object.entries(opts.where).every(([k, v]) => r[k] === v),
        ) ?? null,
    ),
  } as unknown as Repository<T>;
}

describe('UserService', () => {
  const u: User = {
    userId: 'u1',
    emailOrUserName: 'a@b',
    isAccountActive: true,
  } as User;

  it('findActiveByEmail returns the row when active', async () => {
    const userRepo = repoStub<User>([u]);
    const sut = new UserService(userRepo, repoStub([]));
    expect(await sut.findActiveByEmail('a@b')).toBe(u);
  });

  it('findActiveByEmail returns null for missing or inactive', async () => {
    const userRepo = repoStub<User>([{ ...u, isAccountActive: false }]);
    const sut = new UserService(userRepo, repoStub([]));
    expect(await sut.findActiveByEmail('a@b')).toBeNull();
  });

  it('computeUserPermissions groups permissions by organizationId', async () => {
    // Two active memberships: one platform-level (orgId=null), one in org-A. Each role has 2 perms.
    const memberships: RoleMembership[] = [
      {
        roleMembershipId: 'rm1',
        userId: 'u1',
        roleId: 'r-platform',
        organizationId: undefined,
        isActive: true,
        role: {
          roleId: 'r-platform',
          roleENUM: RoleENUM.PLATFORM_ADMIN,
          name: 'Platform Admin',
          rolePermissions: [
            {
              permission: {
                permissionENUM: PermissionENUM.PLATFORM_ADMIN,
              } as Permission,
            },
            {
              permission: {
                permissionENUM: PermissionENUM.ORGANIZATION_READ,
              } as Permission,
            },
          ],
        },
      },
      {
        roleMembershipId: 'rm2',
        userId: 'u1',
        roleId: 'r-member',
        organizationId: 'org-A',
        isActive: true,
        role: {
          roleId: 'r-member',
          roleENUM: RoleENUM.MEMBER,
          name: 'Member',
          rolePermissions: [
            {
              permission: {
                permissionENUM: PermissionENUM.FLOW_READ,
              } as Permission,
            },
            {
              permission: {
                permissionENUM: PermissionENUM.FLOW_EDIT,
              } as Permission,
            },
          ],
        },
      },
      // an inactive membership — must be ignored
      {
        roleMembershipId: 'rm3',
        userId: 'u1',
        roleId: 'r-other',
        organizationId: 'org-B',
        isActive: false,
        role: {
          roleId: 'r-other',
          roleENUM: RoleENUM.OWNER,
          rolePermissions: [
            {
              permission: {
                permissionENUM: PermissionENUM.SECRET_MANAGE,
              } as Permission,
            },
          ],
        },
      },
    ];
    const membershipRepo = repoStub<RoleMembership>(memberships);
    const sut = new UserService(repoStub([]), membershipRepo);

    const out = await sut.computeUserPermissions('u1');

    // Sort for stable comparison (org-A before null so the array literal below matches)
    out.sort((a, b) =>
      String(b.organizationId).localeCompare(String(a.organizationId)),
    );
    expect(out).toEqual([
      {
        organizationId: 'org-A',
        permissions: expect.arrayContaining([
          PermissionENUM.FLOW_READ,
          PermissionENUM.FLOW_EDIT,
        ]),
      },
      {
        organizationId: null,
        permissions: expect.arrayContaining([
          PermissionENUM.PLATFORM_ADMIN,
          PermissionENUM.ORGANIZATION_READ,
        ]),
      },
    ]);
  });
});
