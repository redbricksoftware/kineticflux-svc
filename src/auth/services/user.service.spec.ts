import { Permission, RoleMembership, User } from '@kineticflux/shared-dto';
import { PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import { type EntityManager, Repository } from 'typeorm';
import { UserService } from './user.service.js';

interface QbState {
  comments: string[];
  whereClauses: Array<{ sql: string; params?: Record<string, unknown> }>;
  rows: unknown[];
}

interface QbMock {
  comment: jest.Mock;
  leftJoin: jest.Mock;
  leftJoinAndSelect: jest.Mock;
  where: jest.Mock;
  andWhere: jest.Mock;
  getMany: jest.Mock;
}

interface EmailQbMock {
  where: jest.Mock<EmailQbMock, [string, ({ email?: string } | undefined)?]>;
  getOne: jest.Mock<Promise<User | null>>;
}

interface MembershipRepoMock {
  createQueryBuilder: jest.Mock;
}

function userRepoStub(rows: User[]): Repository<User> {
  // findActiveByEmail now uses a QueryBuilder with a LOWER(emailOrUserName) =
  // LOWER(:email) predicate (H3 case-insensitive login). The QB stub captures
  // the :email param and resolves getOne() with a case-insensitive match,
  // mirroring the functional unique index UQ_users_emailOrUserName.
  const makeEmailQb = (): EmailQbMock => {
    let emailParam = '';
    const qb: EmailQbMock = {
      where: jest.fn((_sql: string, params?: { email?: string }) => {
        emailParam = params?.email ?? '';
        return qb;
      }),
      getOne: jest.fn(() => Promise.resolve(rows.find((r) => r.emailOrUserName.toLowerCase() === emailParam.toLowerCase()) ?? null)),
    };
    return qb;
  };
  return {
    find: jest.fn(() => Promise.resolve(rows)),
    findOne: jest.fn((opts: { where: Partial<User> }) => Promise.resolve(rows.find((r) => Object.entries(opts.where).every(([k, v]) => r[k as keyof User] === v)) ?? null)),
    createQueryBuilder: jest.fn(() => makeEmailQb()),
  } as unknown as Repository<User>;
}

function membershipRepoStub(rows: RoleMembership[]): { repo: MembershipRepoMock; qb: QbState } {
  const qb: QbState = { comments: [], whereClauses: [], rows };
  const qbObj: QbMock = {
    comment: jest.fn((c: string) => {
      qb.comments.push(c);
      return qbObj;
    }),
    leftJoin: jest.fn(() => qbObj),
    leftJoinAndSelect: jest.fn(() => qbObj),
    where: jest.fn((sql: string, params?: Record<string, unknown>) => {
      qb.whereClauses.push({ sql, params });
      return qbObj;
    }),
    andWhere: jest.fn((sql: string, params?: Record<string, unknown>) => {
      qb.whereClauses.push({ sql, params });
      return qbObj;
    }),
    getMany: jest.fn(() => Promise.resolve(qb.rows)),
  };
  const repo: MembershipRepoMock = {
    createQueryBuilder: jest.fn((_alias?: string) => qbObj),
  };
  return { repo, qb };
}

const asMembershipRepo = (m: MembershipRepoMock): Repository<RoleMembership> => m as unknown as Repository<RoleMembership>;

describe('UserService', () => {
  const u: User = {
    userId: 'u1',
    emailOrUserName: 'a@b',
    isAccountActive: true,
  } as User;

  it('findActiveByEmail returns the row when active', async () => {
    const userRepo = userRepoStub([u]);
    const sut = new UserService(userRepo, asMembershipRepo(membershipRepoStub([]).repo));
    expect(await sut.findActiveByEmail('a@b')).toBe(u);
  });

  it('findActiveByEmail returns null for missing or inactive', async () => {
    const userRepo = userRepoStub([{ ...u, isAccountActive: false }]);
    const sut = new UserService(userRepo, asMembershipRepo(membershipRepoStub([]).repo));
    expect(await sut.findActiveByEmail('a@b')).toBeNull();
  });

  it('findActiveByEmail is case-insensitive (H3)', async () => {
    const mixedCase: User = { ...u, emailOrUserName: 'Jane@Acme.com' };
    const userRepo = userRepoStub([mixedCase]);
    const sut = new UserService(userRepo, asMembershipRepo(membershipRepoStub([]).repo));
    expect(await sut.findActiveByEmail('jane@acme.com')).toBe(mixedCase);
    expect(await sut.findActiveByEmail('JANE@ACME.COM')).toBe(mixedCase);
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
      const sut = new UserService(userRepoStub([]), asMembershipRepo(repo));

      const out = await sut.computeUserPermissions('u1');

      out.sort((a, b) => String(b.organizationId).localeCompare(String(a.organizationId)));
      expect(out.map((g) => g.organizationId)).toEqual(['org-A', null]);
      expect(out[0].permissions).toEqual(expect.arrayContaining([PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT]));
      expect(out[1].permissions).toEqual(expect.arrayContaining([PermissionENUM.PLATFORM_ADMIN, PermissionENUM.ORGANIZATION_READ]));
    });

    it('reads with the entity manager it is given, not from the replica (svc-962-03)', async () => {
      const replica = membershipRepoStub([]).repo;
      const primary = membershipRepoStub(memberships).repo;
      const getRepository = jest.fn(() => primary);
      const sut = new UserService(userRepoStub([]), asMembershipRepo(replica));

      await expect(sut.computeUserPermissions('u1', { getRepository } as unknown as EntityManager)).resolves.toHaveLength(2);
      expect(getRepository).toHaveBeenCalledWith(RoleMembership);
      expect(replica.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('queries via QueryBuilder carrying the @cross-org: marker so the MissingOrgFilter guard allows it', async () => {
      const { repo, qb } = membershipRepoStub(memberships);
      const sut = new UserService(userRepoStub([]), asMembershipRepo(repo));

      await sut.computeUserPermissions('u1');

      expect(repo.createQueryBuilder).toHaveBeenCalled();
      expect(qb.comments.length).toBeGreaterThan(0);
      expect(qb.comments.some((c) => /@cross-org:/i.test(c))).toBe(true);
    });
  });
});
