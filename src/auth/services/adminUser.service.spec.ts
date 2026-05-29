import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Role, RoleMembership, User } from '@kineticflux/shared-dto';
import { RoleENUM } from '@kineticflux/shared-dto';
import { IsNull, Repository } from 'typeorm';
import { AdminUserService } from './adminUser.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';

jest.mock('bcrypt', () => ({
  hash: jest.fn(async (plain: string) => `bc(${plain})`),
}));
// eslint-disable-next-line @typescript-eslint/no-require-imports
const fakeBcrypt = require('bcrypt') as { hash: jest.Mock };
void fakeBcrypt;

function matches(rowVal: unknown, expected: unknown): boolean {
  // Treat any FindOperator (e.g. IsNull()) as a null/undefined match.
  if (expected !== null && typeof expected === 'object' && expected !== undefined && '@instanceof' in expected) {
    return rowVal === null || rowVal === undefined;
  }
  return rowVal === expected;
}

type QbResult<T> = { rows: T[]; total: number; raw?: unknown[] };

interface RecordingQb<T> {
  whereClauses: Array<{ sql: string; params?: Record<string, unknown> }>;
  result: QbResult<T>;
  andWhere: jest.Mock;
  where: jest.Mock;
  orderBy: jest.Mock;
  addOrderBy: jest.Mock;
  skip: jest.Mock;
  take: jest.Mock;
  select: jest.Mock;
  addSelect: jest.Mock;
  innerJoin: jest.Mock;
  leftJoin: jest.Mock;
  groupBy: jest.Mock;
  setParameters: jest.Mock;
  getQuery: jest.Mock;
  getParameters: jest.Mock;
  getManyAndCount: jest.Mock;
  getRawMany: jest.Mock;
}

function makeQb<T>(result: QbResult<T>): RecordingQb<T> {
  const self: any = { whereClauses: [], result };
  const recordWhere = (sql: string, params?: Record<string, unknown>) => {
    self.whereClauses.push({ sql, params });
    return self;
  };
  self.where = jest.fn((sql: string, params?: Record<string, unknown>) => recordWhere(sql, params));
  self.andWhere = jest.fn((sql: string, params?: Record<string, unknown>) => recordWhere(sql, params));
  self.orderBy = jest.fn(() => self);
  self.addOrderBy = jest.fn(() => self);
  self.skip = jest.fn(() => self);
  self.take = jest.fn(() => self);
  self.select = jest.fn(() => self);
  self.addSelect = jest.fn(() => self);
  self.innerJoin = jest.fn(() => self);
  self.leftJoin = jest.fn(() => self);
  self.groupBy = jest.fn(() => self);
  self.setParameters = jest.fn(() => self);
  self.comment = jest.fn(() => self);
  self.getQuery = jest.fn(() => '(SUBQUERY)');
  self.getParameters = jest.fn(() => ({}));
  self.getManyAndCount = jest.fn(async () => [self.result.rows, self.result.total] as const);
  self.getRawMany = jest.fn(async () => self.result.raw ?? []);
  return self;
}

function repoStub<T>(rows: T[], qbResults: Array<QbResult<T>> = []): Repository<T> & { rows: T[]; qbCalls: Array<RecordingQb<T>> } {
  const qbCalls: Array<RecordingQb<T>> = [];
  const out: any = { rows, qbCalls };
  out.find = jest.fn(async () => rows);
  out.findOne = jest.fn(async (opts: any) => rows.find((r: any) => Object.entries(opts.where).every(([k, v]) => matches(r[k], v))) ?? null);
  out.save = jest.fn(async (entity: any) => {
    rows.push(entity);
    return entity;
  });
  out.create = jest.fn((dto: any) => ({ ...dto }));
  out.update = jest.fn(async (where: any, patch: any) => {
    const r: any = rows.find((row: any) => Object.entries(where).every(([k, v]) => row[k] === v));
    if (r) Object.assign(r, patch);
    return { affected: r ? 1 : 0 };
  });
  out.increment = jest.fn(async (where: any, column: string, by: number) => {
    const r: any = rows.find((row: any) => Object.entries(where).every(([k, v]) => row[k] === v));
    if (r) r[column] = (r[column] ?? 0) + by;
    return { affected: r ? 1 : 0 };
  });
  out.createQueryBuilder = jest.fn(() => {
    const next = qbResults.shift() ?? { rows, total: rows.length };
    const qb = makeQb<T>(next);
    qbCalls.push(qb);
    return qb;
  });
  return out;
}

describe('AdminUserService', () => {
  const adminRoles: Role[] = [
    {
      roleId: 'r-platform',
      roleENUM: RoleENUM.PLATFORM_ADMIN,
      name: 'Platform Admin',
    } as Role,
    {
      roleId: 'r-super',
      roleENUM: RoleENUM.SUPER_ADMIN,
      name: 'Super Admin',
    } as Role,
    { roleId: 'r-member', roleENUM: RoleENUM.MEMBER, name: 'Member' } as Role,
  ];

  function build(users: User[] = [], memberships: RoleMembership[] = [], userQbResults: Array<QbResult<User>> = [], membershipQbResults: Array<QbResult<RoleMembership>> = []) {
    const userRepo = repoStub<User>([]);
    const userReadRepo = repoStub<User>(users, userQbResults);
    const roleReadRepo = repoStub<Role>(adminRoles);
    const membershipRepo = repoStub<RoleMembership>([]);
    const membershipReadRepo = repoStub<RoleMembership>(memberships, membershipQbResults);
    const events = { emit: jest.fn(() => true), sendMessage: jest.fn(async () => undefined) } as unknown as KFEventEmitterV2;
    const sut = new AdminUserService(userRepo, userReadRepo, roleReadRepo, membershipRepo, membershipReadRepo, events);
    return { sut, userRepo, userReadRepo, membershipRepo, membershipReadRepo, events };
  }

  it('list returns paginated envelope with default page/pageSize', async () => {
    const u: User = {
      userId: 'u1',
      emailOrUserName: 'a@b',
      name: 'A',
      isAccountActive: true,
      standardFields: { createdDate: new Date('2026-01-02T03:04:05Z') } as any,
    } as User;
    const { sut } = build([u], [], [{ rows: [u], total: 1 }], [{ rows: [], total: 0, raw: [] }]);

    const out = await sut.list({});

    expect(out.page).toBe(1);
    expect(out.pageSize).toBe(20);
    expect(out.total).toBe(1);
    expect(out.items[0]).toMatchObject({
      userId: 'u1',
      emailOrUserName: 'a@b',
      isAccountActive: true,
      platformRole: null,
      createdAt: '2026-01-02T03:04:05.000Z',
    });
  });

  it('list applies search + status filters and pagination math', async () => {
    const { sut, userReadRepo } = build([], [], [{ rows: [], total: 0 }], [{ rows: [], total: 0, raw: [] }]);

    await sut.list({ search: 'AlIcE', status: 'inactive', page: 3, pageSize: 7 });

    const qb = userReadRepo.qbCalls[0];
    expect(qb.whereClauses.some((w) => w.params && w.params.q === '%alice%')).toBe(true);
    expect(qb.whereClauses.some((w) => w.sql === 'u.isAccountActive = false')).toBe(true);
    expect(qb.skip).toHaveBeenCalledWith(14); // (3 - 1) * 7
    expect(qb.take).toHaveBeenCalledWith(7);
  });

  it('list filters by platformRole=PLATFORM_ADMIN with an IN subquery', async () => {
    const { sut, userReadRepo } = build([], [], [{ rows: [], total: 0 }], [{ rows: [], total: 0, raw: [] }]);
    await sut.list({ platformRole: 'PLATFORM_ADMIN' });
    const qb = userReadRepo.qbCalls[0];
    expect(qb.whereClauses.some((w) => w.sql.startsWith('u.userId IN'))).toBe(true);
  });

  it('list filters by platformRole=NONE with a NOT IN subquery', async () => {
    const { sut, userReadRepo } = build([], [], [{ rows: [], total: 0 }], [{ rows: [], total: 0, raw: [] }]);
    await sut.list({ platformRole: 'NONE' });
    const qb = userReadRepo.qbCalls[0];
    expect(qb.whereClauses.some((w) => w.sql.startsWith('u.userId NOT IN'))).toBe(true);
  });

  it('list hydrates platformRole, preferring SUPER_ADMIN over PLATFORM_ADMIN', async () => {
    const u1: User = { userId: 'u1', emailOrUserName: 'a@b', name: 'A', isAccountActive: true, standardFields: { createdDate: new Date(0) } as any } as User;
    const u2: User = { userId: 'u2', emailOrUserName: 'b@b', name: 'B', isAccountActive: true, standardFields: { createdDate: new Date(0) } as any } as User;
    const { sut } = build(
      [u1, u2],
      [],
      [{ rows: [u1, u2], total: 2 }],
      [
        {
          rows: [],
          total: 0,
          raw: [
            { userId: 'u1', roleENUM: RoleENUM.PLATFORM_ADMIN },
            { userId: 'u1', roleENUM: RoleENUM.SUPER_ADMIN }, // both — SUPER_ADMIN wins
            { userId: 'u2', roleENUM: RoleENUM.PLATFORM_ADMIN },
          ],
        },
      ],
    );

    const out = await sut.list({});
    const u1out = out.items.find((i) => i.userId === 'u1');
    const u2out = out.items.find((i) => i.userId === 'u2');
    expect(u1out?.platformRole).toBe(RoleENUM.SUPER_ADMIN);
    expect(u2out?.platformRole).toBe(RoleENUM.PLATFORM_ADMIN);
  });

  it('create hashes password, sets userVerified=true, saves, returns user', async () => {
    const { sut, userRepo, userReadRepo } = build();
    userReadRepo.findOne = jest.fn(async () => null) as any; // no email collision

    const out = await sut.create({
      emailOrUserName: 'new@b',
      name: 'New',
      temporaryPassword: 'correct-horse-battery-staple-92',
    });

    expect(userRepo.save).toHaveBeenCalled();
    const saved = (userRepo.save as jest.Mock).mock.calls[0][0];
    expect(saved.hashedPassword).toBe('bc(correct-horse-battery-staple-92)');
    expect(saved.userVerified).toBe(true);
    expect(saved.emailOrUserName).toBe('new@b');
    expect(out.emailOrUserName).toBe('new@b');
  });

  it('create throws Conflict on duplicate email', async () => {
    const existing: User = {
      userId: 'u-existing',
      emailOrUserName: 'new@b',
    } as User;
    const { sut } = build([existing]);
    await expect(
      sut.create({
        emailOrUserName: 'new@b',
        name: 'X',
        temporaryPassword: 'longenough',
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('get throws NotFound when missing', async () => {
    const { sut } = build([]);
    await expect(sut.get('missing')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('get returns AdminUserDetail with mapped memberships and platformRole derived', async () => {
    const u: User = {
      userId: 'u1',
      emailOrUserName: 'a@b',
      name: 'A',
      isAccountActive: true,
      standardFields: { createdDate: new Date('2026-01-02T03:04:05Z') } as any,
    } as User;
    const created = new Date('2026-02-01T00:00:00Z');
    const { sut } = build(
      [u],
      [],
      [],
      [
        {
          rows: [],
          total: 0,
          raw: [
            { roleMembershipId: 'rm-platform', roleENUM: RoleENUM.PLATFORM_ADMIN, organizationId: null, isActive: true, createdDate: created },
            { roleMembershipId: 'rm-org', roleENUM: RoleENUM.MEMBER, organizationId: 'org-A', isActive: true, createdDate: created },
            { roleMembershipId: 'rm-revoked', roleENUM: RoleENUM.SUPER_ADMIN, organizationId: null, isActive: false, createdDate: created },
          ],
        },
      ],
    );

    const out = await sut.get('u1');

    expect(out.userId).toBe('u1');
    expect(out.platformRole).toBe(RoleENUM.PLATFORM_ADMIN); // revoked SUPER_ADMIN ignored
    expect(out.memberships).toHaveLength(3);
    const platform = out.memberships.find((m) => m.roleMembershipId === 'rm-platform')!;
    expect(platform.roleENUM).toBe(RoleENUM.PLATFORM_ADMIN);
    expect(platform.organizationId).toBeNull();
    expect(platform.createdAt).toBe('2026-02-01T00:00:00.000Z');
    const org = out.memberships.find((m) => m.roleMembershipId === 'rm-org')!;
    expect(org.organizationId).toBe('org-A');
  });

  it('get with no memberships returns platformRole=null and empty array', async () => {
    const u: User = {
      userId: 'u1',
      emailOrUserName: 'a@b',
      name: 'A',
      isAccountActive: true,
      standardFields: { createdDate: new Date(0) } as any,
    } as User;
    const { sut } = build([u], [], [], [{ rows: [], total: 0, raw: [] }]);

    const out = await sut.get('u1');

    expect(out.platformRole).toBeNull();
    expect(out.memberships).toEqual([]);
  });

  it('update patches name and isAccountActive', async () => {
    const u: User = {
      userId: 'u1',
      emailOrUserName: 'a@b',
      name: 'A',
      isAccountActive: true,
    } as User;
    const { sut, userRepo } = build([u]);

    await sut.update('u1', { name: 'A2', isAccountActive: false });

    expect(userRepo.update).toHaveBeenCalledWith({ userId: 'u1' }, { name: 'A2', isAccountActive: false });
  });

  it('update bumps tokenVersion when deactivating an account (H1)', async () => {
    const u: User = { userId: 'u1', emailOrUserName: 'a@b', name: 'A', isAccountActive: true, tokenVersion: 3 } as User;
    const { sut, userRepo } = build([u]);

    await sut.update('u1', { isAccountActive: false });

    expect(userRepo.increment).toHaveBeenCalledWith({ userId: 'u1' }, 'tokenVersion', 1);
  });

  it('update does NOT bump tokenVersion on a name-only patch', async () => {
    const u: User = { userId: 'u1', emailOrUserName: 'a@b', name: 'A', isAccountActive: true, tokenVersion: 3 } as User;
    const { sut, userRepo } = build([u]);

    await sut.update('u1', { name: 'Renamed' });

    expect(userRepo.increment).not.toHaveBeenCalled();
  });

  it('update does NOT bump tokenVersion when re-activating an account', async () => {
    const u: User = { userId: 'u1', emailOrUserName: 'a@b', name: 'A', isAccountActive: false, tokenVersion: 3 } as User;
    const { sut, userRepo } = build([u]);

    await sut.update('u1', { isAccountActive: true });

    expect(userRepo.increment).not.toHaveBeenCalled();
  });

  it('grantPlatformRole rejects org-scoped role with BadRequest', async () => {
    const u: User = { userId: 'u1' } as User;
    const { sut } = build([u]);
    await expect(sut.grantPlatformRole('u1', RoleENUM.MEMBER)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('grantPlatformRole 404 when user missing', async () => {
    const { sut } = build([]);
    await expect(sut.grantPlatformRole('missing', RoleENUM.PLATFORM_ADMIN)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('grantPlatformRole creates a membership with organizationId=null', async () => {
    const u: User = { userId: 'u1' } as User;
    const { sut, membershipRepo } = build([u]);

    await sut.grantPlatformRole('u1', RoleENUM.PLATFORM_ADMIN);

    expect(membershipRepo.save).toHaveBeenCalled();
    const saved = (membershipRepo.save as jest.Mock).mock.calls[0][0];
    expect(saved.userId).toBe('u1');
    expect(saved.roleId).toBe('r-platform');
    expect(saved.organizationId).toBeNull();
    expect(saved.isActive).toBe(true);
  });

  it('grantPlatformRole conflicts when an active grant of the same role already exists', async () => {
    const u: User = { userId: 'u1' } as User;
    const existing = {
      roleMembershipId: 'rm1',
      userId: 'u1',
      roleId: 'r-platform',
      organizationId: undefined,
      isActive: true,
    } as unknown as RoleMembership;
    const { sut } = build([u], [existing]);
    await expect(sut.grantPlatformRole('u1', RoleENUM.PLATFORM_ADMIN)).rejects.toBeInstanceOf(ConflictException);
  });

  it('revokePlatformRole sets isActive=false and stamps deactivatedAt', async () => {
    const u: User = { userId: 'u1' } as User;
    const m: RoleMembership = {
      roleMembershipId: 'rm1',
      userId: 'u1',
      roleId: 'r-platform',
      organizationId: undefined,
      isActive: true,
    };
    const { sut, membershipRepo } = build([u], [m]);

    await sut.revokePlatformRole('u1', 'rm1');

    expect(membershipRepo.update).toHaveBeenCalledWith(
      { roleMembershipId: 'rm1', userId: 'u1', organizationId: IsNull() },
      expect.objectContaining({
        isActive: false,
        deactivatedAt: expect.any(Date),
      }),
    );
  });

  it('revokePlatformRole bumps the target user tokenVersion (H1)', async () => {
    const u: User = { userId: 'u1', tokenVersion: 5 } as User;
    const m: RoleMembership = {
      roleMembershipId: 'rm1',
      userId: 'u1',
      roleId: 'r-platform',
      organizationId: undefined,
      isActive: true,
    };
    const { sut, userRepo } = build([u], [m]);

    await sut.revokePlatformRole('u1', 'rm1');

    expect(userRepo.increment).toHaveBeenCalledWith({ userId: 'u1' }, 'tokenVersion', 1);
  });

  it('revokePlatformRole 404 when membership not found or org-scoped', async () => {
    const orgMembership: RoleMembership = {
      roleMembershipId: 'rm-org',
      userId: 'u1',
      roleId: 'r-member',
      organizationId: 'org-A',
      isActive: true,
    };
    const { sut } = build([{ userId: 'u1' } as User], [orgMembership]);
    await expect(sut.revokePlatformRole('u1', 'rm-org')).rejects.toBeInstanceOf(NotFoundException);
    await expect(sut.revokePlatformRole('u1', 'rm-missing')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('revokePlatformRole findOne where-clause includes organizationId IsNull so the MissingOrgFilter guard allows it', async () => {
    const u: User = { userId: 'u1' } as User;
    const m: RoleMembership = {
      roleMembershipId: 'rm1',
      userId: 'u1',
      roleId: 'r-platform',
      organizationId: undefined,
      isActive: true,
    };
    const { sut, membershipReadRepo } = build([u], [m]);

    await sut.revokePlatformRole('u1', 'rm1');

    const findOneCall = (membershipReadRepo.findOne as jest.Mock).mock.calls[0]?.[0];
    expect(findOneCall?.where).toBeDefined();
    expect(findOneCall.where.roleMembershipId).toBe('rm1');
    expect(findOneCall.where.userId).toBe('u1');
    expect(findOneCall.where.organizationId).toBeDefined();
    // IsNull() → an Object whose @instanceof tag classifies it as a FindOperator.
    expect(typeof findOneCall.where.organizationId).toBe('object');
  });

  // ── M4: admin user mutations emit domain events ────────────────────────────

  it('create emits user.created', async () => {
    const { sut, userRepo, events } = build();
    userRepo.save = jest.fn(async (e: any) => ({ ...e, userId: 'u-new' })) as any;

    await sut.create({ emailOrUserName: 'new@b', name: 'New', temporaryPassword: 'correct-horse-battery-staple-92' });

    expect(events.emit as jest.Mock).toHaveBeenCalledWith('user.created', expect.objectContaining({ userId: 'u-new', emailOrUserName: 'new@b' }));
  });

  it('update emits user.updated', async () => {
    const u: User = { userId: 'u1', emailOrUserName: 'a@b', name: 'A', isAccountActive: true } as User;
    const { sut, events } = build([u]);

    await sut.update('u1', { name: 'A2' });

    expect(events.emit as jest.Mock).toHaveBeenCalledWith('user.updated', expect.objectContaining({ userId: 'u1' }));
  });

  it('grantPlatformRole emits user.platformRole.granted', async () => {
    const u: User = { userId: 'u1' } as User;
    const { sut, membershipRepo, events } = build([u], []);
    membershipRepo.save = jest.fn(async (e: any) => ({ ...e, roleMembershipId: 'rm-new' })) as any;

    await sut.grantPlatformRole('u1', RoleENUM.PLATFORM_ADMIN);

    expect(events.emit as jest.Mock).toHaveBeenCalledWith('user.platformRole.granted', expect.objectContaining({ userId: 'u1', roleENUM: RoleENUM.PLATFORM_ADMIN, roleMembershipId: 'rm-new' }));
  });

  it('revokePlatformRole emits user.platformRole.revoked', async () => {
    const u: User = { userId: 'u1' } as User;
    const m: RoleMembership = { roleMembershipId: 'rm1', userId: 'u1', roleId: 'r-platform', organizationId: undefined, isActive: true };
    const { sut, events } = build([u], [m]);

    await sut.revokePlatformRole('u1', 'rm1');

    expect(events.emit as jest.Mock).toHaveBeenCalledWith('user.platformRole.revoked', expect.objectContaining({ userId: 'u1', roleMembershipId: 'rm1', roleId: 'r-platform' }));
  });
});
