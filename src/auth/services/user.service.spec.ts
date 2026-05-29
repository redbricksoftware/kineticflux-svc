import { Permission, RoleMembership, User } from '@kineticflux/shared-dto';
import { PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { UserService } from './user.service.js';

interface QbState {
  comments: string[];
  whereClauses: Array<{ sql: string; params?: Record<string, unknown> }>;
  rows: unknown[];
}

function userRepoStub(rows: User[]): Repository<User> {
  return {
    find: jest.fn(async () => rows),
    findOne: jest.fn(async (opts: any) => rows.find((r: any) => Object.entries(opts.where).every(([k, v]) => r[k] === v)) ?? null),
  } as unknown as Repository<User>;
}

function membershipRepoStub(rows: RoleMembership[]): { repo: Repository<RoleMembership>; qb: QbState } {
  const qb: QbState = { comments: [], whereClauses: [], rows };
  const qbObj: any = {
    comment: jest.fn((c: string) => {
      qb.comments.push(c);
      return qbObj;
    }),
    leftJoinAndSelect: jest.fn(() => qbObj),
    where: jest.fn((sql: string, params?: Record<string, unknown>) => {
      qb.whereClauses.push({ sql, params });
      return qbObj;
    }),
    andWhere: jest.fn((sql: string, params?: Record<string, unknown>) => {
      qb.whereClauses.push({ sql, params });
      return qbObj;
    }),
    getMany: jest.fn(async () => qb.rows),
  };
  const repo = {
    createQueryBuilder: jest.fn((_alias?: string) => qbObj),
  } as unknown as Repository<RoleMembership>;
  return { repo, qb };
}

describe('UserService', () => {
  const u: User = {
    userId: 'u1',
    emailOrUserName: 'a@b',
    isAccountActive: true,
  } as User;

  it('findActiveByEmail returns the row when active', async () => {
    const userRepo = userRepoStub([u]);
    const sut = new UserService(userRepo, membershipRepoStub([]).repo);
    expect(await sut.findActiveByEmail('a@b')).toBe(u);
  });

  it('findActiveByEmail returns null for missing or inactive', async () => {
    const userRepo = userRepoStub([{ ...u, isAccountActive: false }]);
    const sut = new UserService(userRepo, membershipRepoStub([]).repo);
    expect(await sut.findActiveByEmail('a@b')).toBeNull();
  });

  describe('computeUserPermissions', () => {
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
          rolePermissions: [{ permission: { permissionENUM: PermissionENUM.PLATFORM_ADMIN } as Permission }, { permission: { permissionENUM: PermissionENUM.ORGANIZATION_READ } as Permission }],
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
          rolePermissions: [{ permission: { permissionENUM: PermissionENUM.FLOW_READ } as Permission }, { permission: { permissionENUM: PermissionENUM.FLOW_EDIT } as Permission }],
        },
      },
    ] as unknown as RoleMembership[];

    it('groups permissions by organizationId', async () => {
      const { repo } = membershipRepoStub(memberships);
      const sut = new UserService(userRepoStub([]), repo);

      const out = await sut.computeUserPermissions('u1');

      out.sort((a, b) => String(b.organizationId).localeCompare(String(a.organizationId)));
      expect(out).toEqual([
        {
          organizationId: 'org-A',
          permissions: expect.arrayContaining([PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT]),
        },
        {
          organizationId: null,
          permissions: expect.arrayContaining([PermissionENUM.PLATFORM_ADMIN, PermissionENUM.ORGANIZATION_READ]),
        },
      ]);
    });

    it('queries via QueryBuilder carrying the @cross-org: marker so the MissingOrgFilter guard allows it', async () => {
      const { repo, qb } = membershipRepoStub(memberships);
      const sut = new UserService(userRepoStub([]), repo);

      await sut.computeUserPermissions('u1');

      expect(repo.createQueryBuilder).toHaveBeenCalled();
      expect(qb.comments.length).toBeGreaterThan(0);
      expect(qb.comments.some((c) => /@cross-org:/i.test(c))).toBe(true);
    });
  });
});
