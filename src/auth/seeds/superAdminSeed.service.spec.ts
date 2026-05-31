import { Logger } from '@nestjs/common';
import { Role, RoleMembership, User } from '@kineticflux/shared-dto';
import { RoleENUM } from '@kineticflux/shared-dto';
import { FindOneOptions, ObjectLiteral, Repository } from 'typeorm';
import { SuperAdminSeedService } from './superAdminSeed.service.js';

// A FindOperator (e.g. IsNull()) is recognised by its `_type` discriminant.
function isFindOperator(v: unknown): v is { _type: string } {
  return typeof v === 'object' && v !== null && '_type' in v;
}

function matches(rowVal: unknown, whereVal: unknown): boolean {
  if (isFindOperator(whereVal)) {
    if (whereVal._type === 'isNull') return rowVal === null || rowVal === undefined;
  }
  return rowVal === whereVal;
}

// Reads the first argument of a mocked repo method's first call, narrowed to T.
function firstArg<T>(fn: jest.Mock): T {
  const calls = fn.mock.calls as unknown[][];
  return calls[0][0] as T;
}

// Stateful repo fake: methods are plain jest.Mock (so `expect(repo.save)` is not
// an unbound method ref); cast to the real Repository<T> at the constructor.
interface RepoStub<T> {
  rows: T[];
  findOne: jest.Mock;
  find: jest.Mock;
  save: jest.Mock;
  create: jest.Mock;
  update: jest.Mock;
}

function repoStub<T extends ObjectLiteral>(rows: T[]): RepoStub<T> {
  const findOne = jest.fn((opts: FindOneOptions<T>) => {
    const where = (opts.where ?? {}) as Record<string, unknown>;
    const found = rows.find((r) => Object.entries(where).every(([k, v]) => matches((r as Record<string, unknown>)[k], v)));
    return Promise.resolve(found ?? null);
  });
  const find = jest.fn(() => Promise.resolve(rows));
  const save = jest.fn((e: T) => {
    rows.push(e);
    return Promise.resolve(e);
  });
  const create = jest.fn((d: Partial<T>): T => ({ ...d }) as T);
  const update = jest.fn(() => Promise.resolve({ affected: 1 }));
  return { rows, findOne, find, save, create, update };
}

function asRepo<T extends ObjectLiteral>(stub: RepoStub<T>): Repository<T> {
  return stub as unknown as Repository<T>;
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
    const sut = new SuperAdminSeedService(asRepo(userRepo), asRepo(roleRepo), asRepo(membershipRepo));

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
    const m = {
      roleMembershipId: 'rm-existing',
      userId: 'u-existing',
      roleId: 'r-super',
      organizationId: undefined,
      isActive: true,
    } as unknown as RoleMembership;
    const userRepo = repoStub<User>([u]);
    const roleRepo = repoStub<Role>([SUPER_ROLE]);
    const membershipRepo = repoStub<RoleMembership>([m]);
    const sut = new SuperAdminSeedService(asRepo(userRepo), asRepo(roleRepo), asRepo(membershipRepo));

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
    const sut = new SuperAdminSeedService(asRepo(userRepo), asRepo(roleRepo), asRepo(membershipRepo));

    await sut.onApplicationBootstrap();

    expect(userRepo.save).toHaveBeenCalled();
    const savedUser = firstArg<User>(userRepo.save);
    expect(savedUser.emailOrUserName).toBe('admin@x');
    expect(savedUser.hashedPassword).toBe('$2b$10$hash');
    expect(savedUser.userVerified).toBe(true);

    expect(membershipRepo.save).toHaveBeenCalled();
    const savedMembership = firstArg<RoleMembership>(membershipRepo.save);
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
    const sut = new SuperAdminSeedService(asRepo(userRepo), asRepo(roleRepo), asRepo(membershipRepo));

    await sut.onApplicationBootstrap();

    expect(userRepo.save).not.toHaveBeenCalled(); // existing user is reused
    expect(membershipRepo.save).toHaveBeenCalled();
    const saved = firstArg<RoleMembership>(membershipRepo.save);
    expect(saved.userId).toBe('u1');
  });
});
