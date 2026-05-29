import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Organization, Role, RoleMembership, User } from '@kineticflux/shared-dto';
import { RoleENUM } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { MembershipService } from './membership.service.js';

function matchWhere(row: any, where: any): boolean {
  return Object.entries(where).every(([k, v]: [string, any]) => {
    if (v && typeof v === 'object' && '_type' in v && v._type === 'in') {
      return Array.isArray(v._value) && v._value.includes(row[k]);
    }
    return row[k] === v;
  });
}

function repoStub<T>(rows: T[]): Repository<T> & { rows: T[] } {
  const out: any = { rows };
  out.find = jest.fn(async (opts?: any) => {
    if (!opts?.where) return rows;
    return rows.filter((r: any) => matchWhere(r, opts.where));
  });
  out.findOne = jest.fn(async (opts: any) => rows.find((r: any) => matchWhere(r, opts.where)) ?? null);
  out.save = jest.fn(async (e: any) => {
    rows.push(e);
    return e;
  });
  out.create = jest.fn((d: any) => ({ ...d }));
  out.update = jest.fn(async () => ({ affected: 1 }));
  out.delete = jest.fn(async () => ({ affected: 1 }));
  return out;
}

describe('MembershipService', () => {
  const orgs: Organization[] = [
    {
      organizationId: 'org-A',
      name: 'A',
      slug: 'a',
      isActive: true,
    } as Organization,
  ];
  const users: User[] = [{ userId: 'u1', emailOrUserName: 'a@b', name: 'A' } as User];
  const roles: Role[] = [
    { roleId: 'r-member', roleENUM: RoleENUM.MEMBER, name: 'Member' } as Role,
    {
      roleId: 'r-platform',
      roleENUM: RoleENUM.PLATFORM_ADMIN,
      name: 'Platform Admin',
    } as Role,
  ];

  function build(memberships: RoleMembership[] = []) {
    const membershipRepo = repoStub<RoleMembership>([]);
    const membershipReadRepo = repoStub<RoleMembership>(memberships);
    const orgReadRepo = repoStub<Organization>(orgs);
    const userReadRepo = repoStub<User>(users);
    const roleReadRepo = repoStub<Role>(roles);
    const sut = new MembershipService(membershipRepo, membershipReadRepo, orgReadRepo, userReadRepo, roleReadRepo);
    return { sut, membershipRepo };
  }

  it('list returns memberships for the given org with joined user + role', async () => {
    const u1 = {
      userId: 'u1',
      emailOrUserName: 'u1@x',
      name: 'User One',
      isAccountActive: true,
    } as User;
    const u2 = {
      userId: 'u2',
      emailOrUserName: 'u2@x',
      name: 'User Two',
      isAccountActive: true,
    } as User;
    const memberRole = {
      roleId: 'r-member',
      name: 'Member',
      roleENUM: RoleENUM.MEMBER,
    } as Role;
    const m1 = {
      roleMembershipId: 'm1',
      userId: 'u1',
      organizationId: 'org-A',
      roleId: 'r-member',
      isActive: true,
      user: u1,
      role: memberRole,
    } as RoleMembership;
    const m2 = {
      roleMembershipId: 'm2',
      userId: 'u2',
      organizationId: 'org-X',
      roleId: 'r-member',
      isActive: true,
      user: u2,
      role: memberRole,
    } as RoleMembership;
    const { sut } = build([m1, m2]);
    const out = await sut.list('org-A');
    expect(out.map((m) => m.roleMembershipId)).toEqual(['m1']);
    expect(out[0].user.emailOrUserName).toBe('u1@x');
    expect(out[0].role.roleENUM).toBe(RoleENUM.MEMBER);
  });

  it('create rejects platform-scoped role with 400', async () => {
    const { sut } = build();
    await expect(sut.create('org-A', { userId: 'u1', roleENUM: RoleENUM.PLATFORM_ADMIN })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('create 404s when org missing', async () => {
    const { sut } = build();
    await expect(sut.create('org-missing', { userId: 'u1', roleENUM: RoleENUM.MEMBER })).rejects.toBeInstanceOf(NotFoundException);
  });

  it('create 404s when user missing', async () => {
    const { sut } = build();
    await expect(sut.create('org-A', { userId: 'u-missing', roleENUM: RoleENUM.MEMBER })).rejects.toBeInstanceOf(NotFoundException);
  });

  it('create 409s on duplicate active membership', async () => {
    const dup = {
      userId: 'u1',
      organizationId: 'org-A',
      isActive: true,
    } as unknown as RoleMembership;
    const { sut } = build([dup]);
    await expect(sut.create('org-A', { userId: 'u1', roleENUM: RoleENUM.MEMBER })).rejects.toBeInstanceOf(ConflictException);
  });

  it('create succeeds and saves', async () => {
    const { sut, membershipRepo } = build();
    await sut.create('org-A', { userId: 'u1', roleENUM: RoleENUM.MEMBER });
    const saved = (membershipRepo.save as jest.Mock).mock.calls[0][0];
    expect(saved.userId).toBe('u1');
    expect(saved.organizationId).toBe('org-A');
    expect(saved.roleId).toBe('r-member');
    expect(saved.isActive).toBe(true);
  });

  it('update can change role and isActive (stamps deactivatedAt when going inactive)', async () => {
    const m = {
      roleMembershipId: 'm1',
      userId: 'u1',
      organizationId: 'org-A',
      roleId: 'r-member',
      isActive: true,
    } as RoleMembership;
    const { sut, membershipRepo } = build([m]);

    await sut.update('org-A', 'm1', { isActive: false });

    expect(membershipRepo.update).toHaveBeenCalledWith(
      { roleMembershipId: 'm1' },
      expect.objectContaining({
        isActive: false,
        deactivatedAt: expect.any(Date),
      }),
    );
  });

  it('update 404s when membership not in this org', async () => {
    const m = {
      roleMembershipId: 'm1',
      userId: 'u1',
      organizationId: 'org-X',
      roleId: 'r-member',
      isActive: true,
    } as RoleMembership;
    const { sut } = build([m]);
    await expect(sut.update('org-A', 'm1', { isActive: false })).rejects.toBeInstanceOf(NotFoundException);
  });

  it('delete removes the row', async () => {
    const m = {
      roleMembershipId: 'm1',
      userId: 'u1',
      organizationId: 'org-A',
      roleId: 'r-member',
    } as RoleMembership;
    const { sut, membershipRepo } = build([m]);
    await sut.delete('org-A', 'm1');
    expect(membershipRepo.delete).toHaveBeenCalledWith({
      roleMembershipId: 'm1',
    });
  });

  describe('isMember', () => {
    it('returns true when an active membership exists for userId + orgId', async () => {
      const m = {
        roleMembershipId: 'm1',
        userId: 'u1',
        organizationId: 'org-A',
        roleId: 'r-member',
        isActive: true,
      } as RoleMembership;
      const { sut } = build([m]);
      await expect(sut.isMember('u1', 'org-A')).resolves.toBe(true);
    });

    it('returns false when no membership row matches userId + orgId', async () => {
      const { sut } = build([]);
      await expect(sut.isMember('u-unknown', 'org-A')).resolves.toBe(false);
    });

    it('returns false when the matching membership is inactive', async () => {
      const m = {
        roleMembershipId: 'm1',
        userId: 'u1',
        organizationId: 'org-A',
        roleId: 'r-member',
        isActive: false,
      } as RoleMembership;
      const { sut } = build([m]);
      await expect(sut.isMember('u1', 'org-A')).resolves.toBe(false);
    });
  });
});
