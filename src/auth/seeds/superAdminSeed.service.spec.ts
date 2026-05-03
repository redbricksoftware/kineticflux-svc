import { Logger } from '@nestjs/common';
import { Role, RoleMembership, User } from '@integrationbuilder/shared-dto';
import { RoleENUM } from '@integrationbuilder/shared-dto';
import { Repository } from 'typeorm';
import { SuperAdminSeedService } from './superAdminSeed.service';

function matches(rowVal: any, whereVal: any): boolean {
  if (whereVal && typeof whereVal === 'object' && '_type' in whereVal) {
    if (whereVal._type === 'isNull')
      return rowVal === null || rowVal === undefined;
  }
  return rowVal === whereVal;
}

function repoStub<T>(rows: T[]): Repository<T> & { rows: T[] } {
  const out: any = { rows };
  out.findOne = jest.fn(
    async (opts: any) =>
      rows.find((r: any) =>
        Object.entries(opts.where).every(([k, v]) => matches(r[k], v)),
      ) ?? null,
  );
  out.find = jest.fn(async () => rows);
  out.save = jest.fn(async (e: any) => {
    rows.push(e);
    return e;
  });
  out.create = jest.fn((d: any) => ({ ...d }));
  out.update = jest.fn(async () => ({ affected: 1 }));
  return out;
}

const SUPER_ROLE: Role = {
  roleId: 'r-super',
  roleENUM: RoleENUM.SUPER_ADMIN,
  name: 'Super Admin',
} as Role;

describe('SuperAdminSeedService', () => {
  beforeEach(() => {
    delete process.env.SUPER_ADMIN_EMAIL;
    delete process.env.SUPER_ADMIN_PASSWORD_HASH;
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
  });

  it('skips with a warning when env vars are missing', async () => {
    const userRepo = repoStub<User>([]);
    const roleRepo = repoStub<Role>([SUPER_ROLE]);
    const membershipRepo = repoStub<RoleMembership>([]);
    const sut = new SuperAdminSeedService(userRepo, roleRepo, membershipRepo);

    await sut.onApplicationBootstrap();

    expect(userRepo.save).not.toHaveBeenCalled();
    expect(membershipRepo.save).not.toHaveBeenCalled();
  });

  it('skips when an active super-admin already exists', async () => {
    process.env.SUPER_ADMIN_EMAIL = 'admin@x';
    process.env.SUPER_ADMIN_PASSWORD_HASH = '$2b$10$hash';
    const u: User = {
      userId: 'u-existing',
      emailOrUserName: 'existing@x',
    } as User;
    const m: RoleMembership = {
      roleMembershipId: 'rm-existing',
      userId: 'u-existing',
      roleId: 'r-super',
      organizationId: undefined,
      isActive: true,
    };
    const userRepo = repoStub<User>([u]);
    const roleRepo = repoStub<Role>([SUPER_ROLE]);
    const membershipRepo = repoStub<RoleMembership>([m]);
    const sut = new SuperAdminSeedService(userRepo, roleRepo, membershipRepo);

    await sut.onApplicationBootstrap();

    expect(userRepo.save).not.toHaveBeenCalled();
    expect(membershipRepo.save).not.toHaveBeenCalled();
  });

  it('creates the user (if missing) and the platform-level membership', async () => {
    process.env.SUPER_ADMIN_EMAIL = 'admin@x';
    process.env.SUPER_ADMIN_PASSWORD_HASH = '$2b$10$hash';
    const userRepo = repoStub<User>([]);
    const roleRepo = repoStub<Role>([SUPER_ROLE]);
    const membershipRepo = repoStub<RoleMembership>([]);
    const sut = new SuperAdminSeedService(userRepo, roleRepo, membershipRepo);

    await sut.onApplicationBootstrap();

    expect(userRepo.save).toHaveBeenCalled();
    const savedUser = (userRepo.save as jest.Mock).mock.calls[0][0];
    expect(savedUser.emailOrUserName).toBe('admin@x');
    expect(savedUser.hashedPassword).toBe('$2b$10$hash');
    expect(savedUser.userVerified).toBe(true);

    expect(membershipRepo.save).toHaveBeenCalled();
    const savedMembership = (membershipRepo.save as jest.Mock).mock.calls[0][0];
    expect(savedMembership.roleId).toBe('r-super');
    expect(savedMembership.organizationId).toBeNull();
    expect(savedMembership.isActive).toBe(true);
  });

  it('reuses an existing user (matched by email) when granting the role', async () => {
    process.env.SUPER_ADMIN_EMAIL = 'admin@x';
    process.env.SUPER_ADMIN_PASSWORD_HASH = '$2b$10$hash';
    const u: User = { userId: 'u1', emailOrUserName: 'admin@x' } as User;
    const userRepo = repoStub<User>([u]);
    const roleRepo = repoStub<Role>([SUPER_ROLE]);
    const membershipRepo = repoStub<RoleMembership>([]);
    const sut = new SuperAdminSeedService(userRepo, roleRepo, membershipRepo);

    await sut.onApplicationBootstrap();

    expect(userRepo.save).not.toHaveBeenCalled(); // existing user is reused
    expect(membershipRepo.save).toHaveBeenCalled();
    const saved = (membershipRepo.save as jest.Mock).mock.calls[0][0];
    expect(saved.userId).toBe('u1');
  });
});
