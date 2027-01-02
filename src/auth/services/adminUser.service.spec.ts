import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Role, RoleMembership, User } from '@kineticflux/shared-dto';
import { RoleENUM } from '@kineticflux/shared-dto';
import { IsNull, Repository } from 'typeorm';
import { jest as jestEsm } from '@jest/globals';
import type { StandardFields } from '@kineticflux/shared-dto/shared/models/standardField.entity';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { AdminUserService as AdminUserServiceType } from './adminUser.service.js';

const bcryptHashMock = jest.fn((plain: string) => Promise.resolve(`bc(${plain})`));
jestEsm.unstable_mockModule('bcrypt', () => ({
  hash: bcryptHashMock,
}));

const { AdminUserService } = await import('./adminUser.service.js');

/**
 * Return the `argIndex`-th argument of the `callIndex`-th call to a `jest.Mock`,
 * typed as the caller-declared shape — avoids the `no-unsafe-member-access`
 * cascade from reading `mock.calls[0][0].field` (calls is `any[][]`).
 */
function callArg<T>(fn: jest.Mock, argIndex = 0, callIndex = 0): T {
  const call = fn.mock.calls[callIndex] as unknown[] | undefined;
  if (!call) throw new Error(`callArg: mock has no call at index ${callIndex}`);
  return call[argIndex] as T;
}

// `emit`/`sendMessage` exposed as plain jest.Mock handles so assertions on them
// do not trip unbound-method (the class-method shape under the service type does).
type EventsStub = KFEventEmitterV2 & { emit: jest.Mock; sendMessage: jest.Mock };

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
  comment: jest.Mock;
  getQuery: jest.Mock;
  getParameters: jest.Mock;
  getManyAndCount: jest.Mock;
  getRawMany: jest.Mock;
  getOne: jest.Mock;
}

function makeQb<T>(result: QbResult<T>): RecordingQb<T> {
  const self: RecordingQb<T> = {
    whereClauses: [],
    result,
    where: jest.fn(),
    andWhere: jest.fn(),
    orderBy: jest.fn(),
    addOrderBy: jest.fn(),
    skip: jest.fn(),
    take: jest.fn(),
    select: jest.fn(),
    addSelect: jest.fn(),
    innerJoin: jest.fn(),
    leftJoin: jest.fn(),
    groupBy: jest.fn(),
    setParameters: jest.fn(),
    comment: jest.fn(),
    getQuery: jest.fn(),
    getParameters: jest.fn(),
    getManyAndCount: jest.fn(),
    getRawMany: jest.fn(),
    getOne: jest.fn(),
  };
  const recordWhere = (sql: string, params?: Record<string, unknown>): RecordingQb<T> => {
    self.whereClauses.push({ sql, params });
    return self;
  };
  self.where.mockImplementation((sql: string, params?: Record<string, unknown>) => recordWhere(sql, params));
  self.andWhere.mockImplementation((sql: string, params?: Record<string, unknown>) => recordWhere(sql, params));
  self.orderBy.mockImplementation(() => self);
  self.addOrderBy.mockImplementation(() => self);
  self.skip.mockImplementation(() => self);
  self.take.mockImplementation(() => self);
  self.select.mockImplementation(() => self);
  self.addSelect.mockImplementation(() => self);
  self.innerJoin.mockImplementation(() => self);
  self.leftJoin.mockImplementation(() => self);
  self.groupBy.mockImplementation(() => self);
  self.setParameters.mockImplementation(() => self);
  self.comment.mockImplementation(() => self);
  self.getQuery.mockImplementation(() => '(SUBQUERY)');
  self.getParameters.mockImplementation(() => ({}));
  self.getManyAndCount.mockImplementation(() => Promise.resolve([self.result.rows, self.result.total] as const));
  self.getRawMany.mockImplementation(() => Promise.resolve(self.result.raw ?? []));
  // create()'s case-insensitive dup-check uses .getOne(); first row models a hit.
  self.getOne.mockImplementation(() => Promise.resolve(self.result.rows[0] ?? null));
  return self;
}

type RepoStub<T extends object> = Repository<T> & {
  rows: T[];
  qbCalls: Array<RecordingQb<T>>;
  find: jest.Mock;
  findOne: jest.Mock;
  save: jest.Mock;
  create: jest.Mock;
  update: jest.Mock;
  increment: jest.Mock;
  createQueryBuilder: jest.Mock;
};

interface WhereOpts {
  where: Record<string, unknown>;
}

function repoStub<T extends object>(rows: T[], qbResults: Array<QbResult<T>> = []): RepoStub<T> {
  const qbCalls: Array<RecordingQb<T>> = [];
  const asRow = (r: T): Record<string, unknown> => r as Record<string, unknown>;
  const out = {
    rows,
    qbCalls,
    find: jest.fn(() => Promise.resolve(rows)),
    findOne: jest.fn((opts: WhereOpts) => Promise.resolve(rows.find((r) => Object.entries(opts.where).every(([k, v]) => matches(asRow(r)[k], v))) ?? null)),
    save: jest.fn((entity: T) => {
      rows.push(entity);
      return Promise.resolve(entity);
    }),
    create: jest.fn((dto: Partial<T>) => ({ ...dto })),
    update: jest.fn((where: Record<string, unknown>, patch: Partial<T>) => {
      const r = rows.find((row) => Object.entries(where).every(([k, v]) => asRow(row)[k] === v));
      if (r) Object.assign(r, patch);
      return Promise.resolve({ affected: r ? 1 : 0 });
    }),
    increment: jest.fn((where: Record<string, unknown>, column: string, by: number) => {
      const r = rows.find((row) => Object.entries(where).every(([k, v]) => asRow(row)[k] === v));
      if (r) {
        const rec = asRow(r);
        rec[column] = ((rec[column] as number | undefined) ?? 0) + by;
      }
      return Promise.resolve({ affected: r ? 1 : 0 });
    }),
    createQueryBuilder: jest.fn(() => {
      const next = qbResults.shift() ?? { rows, total: rows.length };
      const qb = makeQb<T>(next);
      qbCalls.push(qb);
      return qb;
    }),
  };
  return out as unknown as RepoStub<T>;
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

  function build(users: User[] = [], memberships: RoleMembership[] = [], userQbResults: Array<QbResult<User>> = [], membershipQbResults: Array<QbResult<RoleMembership>> = [], txnInsertError?: Error) {
    // SVC-BUG-006 regression coverage: userRepo (writer) and userReadRepo
    // (replica) each get their OWN cloned copy of `users` — a mutation
    // applied via one stub does not silently appear on the other, mirroring
    // real replica-lag semantics. (Previously userRepo was seeded empty,
    // which made read-your-write staleness invisible to these tests.)
    const userRepo = repoStub<User>(users.map((u) => ({ ...u })));
    const userReadRepo = repoStub<User>(
      users.map((u) => ({ ...u })),
      userQbResults,
    );
    const roleReadRepo = repoStub<Role>(adminRoles);
    const membershipRepo = repoStub<RoleMembership>([]);
    const membershipReadRepo = repoStub<RoleMembership>(memberships, membershipQbResults);
    const events = { emit: jest.fn(() => true), sendMessage: jest.fn(() => Promise.resolve(undefined)) } as unknown as EventsStub;

    // grantPlatformRole now runs its re-check + insert inside
    // dataSource.transaction(async (em) => ...). The stub EntityManager reads
    // platform-grant rows from the SAME `memberships` array the read repo uses
    // (models the in-txn re-check seeing a committed duplicate) and writes
    // through `membershipRepo` (so existing `membershipRepo.save` assertions
    // hold). When `txnInsertError` is supplied, the first em.save throws it
    // (models a concurrent-insert 23505). As in Postgres, that aborts the
    // transaction: the winner is readable only through `membershipRepo`, afterwards.
    let txnAborted = false;
    const txnEm = {
      findOne: jest.fn((_entity: unknown, opts: WhereOpts) => {
        if (txnAborted) return Promise.reject(Object.assign(new Error('current transaction is aborted'), { code: '25P02' }));
        return Promise.resolve(memberships.find((r) => Object.entries(opts.where).every(([k, v]) => matches((r as unknown as Record<string, unknown>)[k], v))) ?? null);
      }),
      create: jest.fn((_entity: unknown, dto: Partial<RoleMembership>) => ({ ...dto })),
      save: jest.fn(),
      // Closing an account: no organization is at stake here (test/last-administrator.e2e-spec.ts covers that).
      query: jest.fn(() => Promise.resolve([])),
      update: (entity: unknown, ...args: unknown[]): unknown => ((entity === RoleMembership ? membershipRepo : userRepo).update as jest.Mock)(...args),
      increment: (_entity: unknown, ...args: unknown[]): unknown => (userRepo.increment as jest.Mock)(...args),
      delete: jest.fn(() => Promise.resolve({ affected: 0 })), // the sessions: test/session-races.e2e-spec.ts
    };
    // Write through membershipRepo.save so callers asserting on it
    // (organizationId=null shape) keep working. When `txnInsertError` is set,
    // the FIRST save models the loser of a concurrent insert: a competing tx
    // already committed the winner row, then our INSERT raises the unique-violation.
    txnEm.save.mockImplementation((_entity: unknown, value: RoleMembership) => {
      if (txnInsertError !== undefined && txnEm.save.mock.calls.length === 1) {
        txnAborted = true;
        membershipRepo.rows.push({ ...value, roleMembershipId: 'rm-winner' });
        return Promise.reject(txnInsertError);
      }
      memberships.push(value);
      // Route the return through membershipRepo.save so a test that overrides it
      // (e.g. to stamp roleMembershipId) still controls the persisted shape, and
      // membershipRepo.save assertions keep working.
      return (membershipRepo.save as jest.Mock)(value) as Promise<RoleMembership>;
    });

    const transaction = jest.fn((cb: (em: unknown) => Promise<unknown>) => cb(txnEm));
    const dataSource = { transaction } as unknown as import('typeorm').DataSource;

    const mailer = { delivers: true, send: jest.fn(() => Promise.resolve()), sendTemplate: jest.fn() };
    const sut: AdminUserServiceType = new AdminUserService(userRepo, userReadRepo, roleReadRepo, membershipRepo, membershipReadRepo, dataSource, events, mailer, 'https://app.test');
    return { sut, mailer, userRepo, userReadRepo, membershipRepo, membershipReadRepo, dataSource, transaction, txnEm, events };
  }

  it('list returns paginated envelope with default page/pageSize', async () => {
    const u: User = {
      userId: 'u1',
      emailOrUserName: 'a@b',
      name: 'A',
      isAccountActive: true,
      standardFields: { createdDate: new Date('2026-01-02T03:04:05Z') } as unknown as StandardFields,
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
    const u1: User = { userId: 'u1', emailOrUserName: 'a@b', name: 'A', isAccountActive: true, standardFields: { createdDate: new Date(0) } as unknown as StandardFields } as User;
    const u2: User = { userId: 'u2', emailOrUserName: 'b@b', name: 'B', isAccountActive: true, standardFields: { createdDate: new Date(0) } as unknown as StandardFields } as User;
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

  it('create stores no password and an unverified address, saves, returns user (D35)', async () => {
    // build() seeds no users, so the case-insensitive dup-check QB (getOne)
    // resolves null — no email collision.
    const { sut, userRepo } = build();

    const out = await sut.create({
      emailOrUserName: 'new@b',
      name: 'New',
    });

    expect(userRepo.save).toHaveBeenCalled();
    const saved = callArg<Partial<User>>(userRepo.save);
    expect(saved.hashedPassword).toBeUndefined();
    expect(saved.userVerified).toBe(false);
    expect(saved.emailOrUserName).toBe('new@b');
    expect(out.emailOrUserName).toBe('new@b');
  });

  it('create does not force a password change: the person chooses the first one', async () => {
    const { sut, userRepo, events } = build();

    await sut.create({ emailOrUserName: 'new@acme.com', name: 'New User' });

    expect(callArg<Partial<User>>(userRepo.save).mustChangePassword).toBe(false);
    expect(events.emit).toHaveBeenCalledWith('user.created', expect.objectContaining({ mustChangePassword: false }));
  });

  it('create throws Conflict on duplicate email, case-insensitively (H3)', async () => {
    const existing: User = {
      userId: 'u-existing',
      emailOrUserName: 'New@B',
    } as User;
    const { sut, userReadRepo } = build([existing]);
    await expect(
      sut.create({
        emailOrUserName: 'new@b',
        name: 'X',
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    // The dup-check matches case-insensitively via LOWER(emailOrUserName) =
    // LOWER(:email), so it hits the functional unique index.
    const qb = userReadRepo.qbCalls[0];
    expect(qb.whereClauses[0]?.sql).toMatch(/LOWER\(u\.emailOrUserName\)\s*=\s*LOWER/i);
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
      standardFields: { createdDate: new Date('2026-01-02T03:04:05Z') } as unknown as StandardFields,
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
      standardFields: { createdDate: new Date(0) } as unknown as StandardFields,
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

  it('SVC-BUG-006: update returns/emits the just-written state, not a stale read-replica snapshot', async () => {
    const u: User = { userId: 'u1', emailOrUserName: 'a@b', name: 'A', isAccountActive: true, tokenVersion: 0 } as User;
    const { sut, userReadRepo, events } = build([u]);

    const out = await sut.update('u1', { isAccountActive: false });

    // The read-replica stub's row was never touched by this update — exactly
    // what a lagging replica would still be serving. If the service regresses
    // to reloading from userReadRepo, this still shows isAccountActive: true.
    expect(userReadRepo.rows[0].isAccountActive).toBe(true);
    // The DTO and the emitted event must both reflect the fresh writer state.
    expect(out.isAccountActive).toBe(false);
    expect(events.emit).toHaveBeenCalledWith('user.updated', expect.objectContaining({ userId: 'u1', isAccountActive: false }));
  });

  it('sendSetPasswordLink locks the row before it looks at the password, so that one set at this moment is not wiped (svc-911-04)', async () => {
    const { sut, txnEm } = build();
    await expect(sut.sendSetPasswordLink('u1')).rejects.toBeInstanceOf(NotFoundException);
    expect(txnEm.findOne).toHaveBeenCalledWith(User, { where: { userId: 'u1' }, lock: { mode: 'pessimistic_write' } });
  });

  it('grantPlatformRole rejects org-scoped role with BadRequest', async () => {
    const u: User = { userId: 'u1', hashedPassword: 'hash' } as User;
    const { sut } = build([u]);
    await expect(sut.grantPlatformRole('u1', RoleENUM.MEMBER)).rejects.toBeInstanceOf(BadRequestException);
  });

  it.each([{}, { hashedPassword: 'chosen by staff', mustChangePassword: true }])('grantPlatformRole waits until the person has set a password (%j)', async (password) => {
    const { sut, membershipRepo } = build([{ userId: 'u1', ...password } as User]);
    await expect(sut.grantPlatformRole('u1', RoleENUM.PLATFORM_ADMIN)).rejects.toMatchObject({ response: { code: 'PASSWORD_NOT_SET' } });
    expect(membershipRepo.save).not.toHaveBeenCalled();
  });

  it('grantPlatformRole 404 when user missing', async () => {
    const { sut } = build([]);
    await expect(sut.grantPlatformRole('missing', RoleENUM.PLATFORM_ADMIN)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('grantPlatformRole creates a membership with organizationId=null', async () => {
    const u: User = { userId: 'u1', hashedPassword: 'hash' } as User;
    const { sut, membershipRepo } = build([u]);

    await sut.grantPlatformRole('u1', RoleENUM.PLATFORM_ADMIN);

    expect(membershipRepo.save).toHaveBeenCalled();
    const saved = callArg<Partial<RoleMembership>>(membershipRepo.save);
    expect(saved.userId).toBe('u1');
    expect(saved.roleId).toBe('r-platform');
    expect(saved.organizationId).toBeNull();
    expect(saved.isActive).toBe(true);
  });

  it('grantPlatformRole conflicts when an active grant of the same role already exists', async () => {
    const u: User = { userId: 'u1', hashedPassword: 'hash' } as User;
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

  it('grantPlatformRole runs inside a transaction (atomic re-check + insert)', async () => {
    const u: User = { userId: 'u1', hashedPassword: 'hash' } as User;
    const { sut, transaction } = build([u]);
    await sut.grantPlatformRole('u1', RoleENUM.PLATFORM_ADMIN);
    expect(transaction).toHaveBeenCalledTimes(1);
  });

  it('grantPlatformRole is idempotent on a concurrent-insert 23505 (returns the winner, does not 500 or re-emit)', async () => {
    const u: User = { userId: 'u1', hashedPassword: 'hash' } as User;
    // No pre-existing grant → the in-txn re-check passes; the INSERT then loses
    // the race and the partial unique index raises 23505.
    const pgUnique = Object.assign(new Error('duplicate key value violates unique constraint "UQ_role_memberships_active_user_role_platform"'), { code: '23505' });
    const { sut, events } = build([u], [], [], [], pgUnique);

    const out = await sut.grantPlatformRole('u1', RoleENUM.PLATFORM_ADMIN);

    // The winner row is returned, not a 500.
    expect(out.roleMembershipId).toBe('rm-winner');
    expect(out.userId).toBe('u1');
    expect(out.roleId).toBe('r-platform');
    // An idempotent race no-op must NOT re-fire the audit event.
    expect(events.emit).not.toHaveBeenCalled();
  });

  it('revokePlatformRole sets isActive=false and stamps deactivatedAt', async () => {
    const u: User = { userId: 'u1' } as User;
    const m = {
      roleMembershipId: 'rm1',
      userId: 'u1',
      roleId: 'r-platform',
      organizationId: undefined,
      isActive: true,
    } as unknown as RoleMembership;
    const { sut, membershipRepo } = build([u], [m]);

    await sut.revokePlatformRole('u1', 'rm1');

    expect(membershipRepo.update).toHaveBeenCalledWith({ roleMembershipId: 'rm1', userId: 'u1', organizationId: IsNull() }, expect.objectContaining({ isActive: false }));
    const patch = callArg<{ isActive: boolean; deactivatedAt: Date }>(membershipRepo.update, 1);
    expect(patch.deactivatedAt).toBeInstanceOf(Date);
  });

  it('revokePlatformRole bumps the target user tokenVersion (H1)', async () => {
    const u: User = { userId: 'u1', tokenVersion: 5 } as User;
    const m = {
      roleMembershipId: 'rm1',
      userId: 'u1',
      roleId: 'r-platform',
      organizationId: undefined,
      isActive: true,
    } as unknown as RoleMembership;
    const { sut, userRepo } = build([u], [m]);

    await sut.revokePlatformRole('u1', 'rm1');

    expect(userRepo.increment).toHaveBeenCalledWith({ userId: 'u1' }, 'tokenVersion', 1);
  });

  it('revokePlatformRole 404 when membership not found or org-scoped', async () => {
    const orgMembership = {
      roleMembershipId: 'rm-org',
      userId: 'u1',
      roleId: 'r-member',
      organizationId: 'org-A',
      isActive: true,
    } as unknown as RoleMembership;
    const { sut } = build([{ userId: 'u1' } as User], [orgMembership]);
    await expect(sut.revokePlatformRole('u1', 'rm-org')).rejects.toBeInstanceOf(NotFoundException);
    await expect(sut.revokePlatformRole('u1', 'rm-missing')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('revokePlatformRole findOne where-clause includes organizationId IsNull so the MissingOrgFilter guard allows it', async () => {
    const u: User = { userId: 'u1' } as User;
    const m = {
      roleMembershipId: 'rm1',
      userId: 'u1',
      roleId: 'r-platform',
      organizationId: undefined,
      isActive: true,
    } as unknown as RoleMembership;
    const { sut, membershipReadRepo } = build([u], [m]);

    await sut.revokePlatformRole('u1', 'rm1');

    const findOneCall = callArg<{ where?: Record<string, unknown> }>(membershipReadRepo.findOne);
    expect(findOneCall?.where).toBeDefined();
    const where = findOneCall.where!;
    expect(where.roleMembershipId).toBe('rm1');
    expect(where.userId).toBe('u1');
    expect(where.organizationId).toBeDefined();
    // IsNull() → an Object whose @instanceof tag classifies it as a FindOperator.
    expect(typeof where.organizationId).toBe('object');
  });

  // ── M4: admin user mutations emit domain events ────────────────────────────

  it('create emits user.created', async () => {
    const { sut, userRepo, events } = build();
    (userRepo as { save: jest.Mock }).save = jest.fn((e: Partial<User>) => Promise.resolve({ ...e, userId: 'u-new' }));

    await sut.create({ emailOrUserName: 'new@b', name: 'New' });

    expect(events.emit as jest.Mock).toHaveBeenCalledWith('user.created', expect.objectContaining({ userId: 'u-new', emailOrUserName: 'new@b' }));
  });

  it('update emits user.updated', async () => {
    const u: User = { userId: 'u1', emailOrUserName: 'a@b', name: 'A', isAccountActive: true } as User;
    const { sut, events } = build([u]);

    await sut.update('u1', { name: 'A2' });

    expect(events.emit as jest.Mock).toHaveBeenCalledWith('user.updated', expect.objectContaining({ userId: 'u1' }));
  });

  it('grantPlatformRole emits user.platform_role.granted', async () => {
    const u: User = { userId: 'u1', hashedPassword: 'hash' } as User;
    const { sut, membershipRepo, events } = build([u], []);
    (membershipRepo as { save: jest.Mock }).save = jest.fn((e: Partial<RoleMembership>) => Promise.resolve({ ...e, roleMembershipId: 'rm-new' }));

    await sut.grantPlatformRole('u1', RoleENUM.PLATFORM_ADMIN);

    expect(events.emit as jest.Mock).toHaveBeenCalledWith('user.platform_role.granted', expect.objectContaining({ userId: 'u1', roleENUM: RoleENUM.PLATFORM_ADMIN, roleMembershipId: 'rm-new' }));
  });

  it('revokePlatformRole emits user.platform_role.revoked', async () => {
    const u: User = { userId: 'u1' } as User;
    const m = { roleMembershipId: 'rm1', userId: 'u1', roleId: 'r-platform', organizationId: undefined, isActive: true } as unknown as RoleMembership;
    const { sut, events } = build([u], [m]);

    await sut.revokePlatformRole('u1', 'rm1');

    expect(events.emit as jest.Mock).toHaveBeenCalledWith('user.platform_role.revoked', expect.objectContaining({ userId: 'u1', roleMembershipId: 'rm1', roleId: 'r-platform' }));
  });

  // SVC-SEC-134/141: the controller threads the acting admin so the audit row
  // records WHO granted the privilege — the payload actorUserId is the granter,
  // distinct from the grantee `userId`. Additive: with no actor the payload is
  // unchanged (proven by the tests above), so this only asserts the enrichment.
  it('grantPlatformRole threads the acting admin into the emit payload (SVC-SEC-141)', async () => {
    const u: User = { userId: 'grantee-1', hashedPassword: 'hash' } as User;
    const { sut, membershipRepo, events } = build([u], []);
    (membershipRepo as { save: jest.Mock }).save = jest.fn((e: Partial<RoleMembership>) => Promise.resolve({ ...e, roleMembershipId: 'rm-new' }));

    await sut.grantPlatformRole('grantee-1', RoleENUM.PLATFORM_ADMIN, { userId: 'admin-9', role: 'SUPER_ADMIN' });

    expect(events.emit as jest.Mock).toHaveBeenCalledWith('user.platform_role.granted', expect.objectContaining({ userId: 'grantee-1', actorUserId: 'admin-9', actorRole: 'SUPER_ADMIN' }));
  });

  // ── Response projections must never leak sensitive User columns ──────────────
  // Regression-lock for the web-remediation svc follow-up (GET /admin/users/:id
  // hashedPassword false-positive). adminUser.service hand-builds allowlist DTOs;
  // these tests fail the instant a projection starts spreading the raw entity.
  describe('response projections exclude sensitive User columns', () => {
    // Every @Exclude()'d / internal column on the User entity. Asserting the FULL
    // set (not just hashedPassword) catches a `return { ...row }` regression on
    // any of them.
    const SENSITIVE_USER_KEYS = [
      'hashedPassword',
      'verificationCode',
      'verificationCodeExpiry',
      'passwordResetCodeHash',
      'passwordResetCodeExpiresAt',
      'googleUserId',
      'appleUserId',
      'facebookUserId',
      'tokenVersion',
      'userVerified',
      'notificationPreferences',
      'standardFields',
      'roleMemberships',
    ] as const;

    const SUMMARY_KEYS = ['userId', 'emailOrUserName', 'name', 'isAccountActive', 'preferredLanguage', 'preferredTheme', 'createdAt', 'platformRole'];
    const DETAIL_KEYS = [...SUMMARY_KEYS, 'memberships', 'hasOwnPassword'];
    const USER_SUMMARY_KEYS = ['userId', 'emailOrUserName', 'name', 'preferredLanguage', 'preferredTheme', 'isAccountActive', 'mustChangePassword'];

    // A row with EVERY sensitive column populated, so any leak is visible.
    function secretUser(): User {
      return {
        userId: 'u1',
        emailOrUserName: 'a@b',
        name: 'A',
        isAccountActive: true,
        hashedPassword: 'TOP-SECRET-HASH',
        verificationCode: 'verify-code-123',
        verificationCodeExpiry: new Date('2026-03-01T00:00:00Z'),
        passwordResetCodeHash: 'RESET-SECRET',
        passwordResetCodeExpiresAt: new Date('2026-03-02T00:00:00Z'),
        googleUserId: 'g-123',
        appleUserId: 'ap-123',
        facebookUserId: 'fb-123',
        tokenVersion: 7,
        userVerified: true,
        notificationPreferences: { email: true },
        standardFields: { createdDate: new Date('2026-01-02T03:04:05Z') } as unknown as StandardFields,
      } as unknown as User;
    }

    function expectNoSensitiveKeys(obj: Record<string, unknown>): void {
      for (const k of SENSITIVE_USER_KEYS) {
        expect(obj).not.toHaveProperty(k);
      }
    }

    it('get() returns only the AdminUserDetail allowlist', async () => {
      const { sut } = build([secretUser()], [], [], [{ rows: [], total: 0, raw: [] }]);
      const out = await sut.get('u1');
      expectNoSensitiveKeys(out as unknown as Record<string, unknown>);
      expect(Object.keys(out).sort()).toEqual([...DETAIL_KEYS].sort());
    });

    it('list() items return only the AdminUserSummary allowlist', async () => {
      const u = secretUser();
      const { sut } = build([u], [], [{ rows: [u], total: 1 }], [{ rows: [], total: 0, raw: [] }]);
      const out = await sut.list({});
      expect(out.items).toHaveLength(1);
      const item = out.items[0] as unknown as Record<string, unknown>;
      expectNoSensitiveKeys(item);
      expect(Object.keys(item).sort()).toEqual([...SUMMARY_KEYS].sort());
    });

    it('create() returns only the UserSummary allowlist (no hashedPassword)', async () => {
      const { sut, userReadRepo } = build();
      userReadRepo.findOne = jest.fn(() => Promise.resolve(null)); // no email collision
      const out = await sut.create({ emailOrUserName: 'new@b', name: 'New' });
      expectNoSensitiveKeys(out as unknown as Record<string, unknown>);
      expect(Object.keys(out).sort()).toEqual([...USER_SUMMARY_KEYS, 'setPasswordLinkSent', 'mailSetUp'].sort());
    });

    it('says that no link was sent where the server only logs its mails', async () => {
      const { sut, mailer, userReadRepo } = build();
      mailer.delivers = false;
      userReadRepo.findOne = jest.fn(() => Promise.resolve(null));
      expect(await sut.create({ emailOrUserName: 'new@b', name: 'New' })).toMatchObject({ setPasswordLinkSent: false, mailSetUp: false });
    });

    it('gives the administrator the link where the installation has no mail', async () => {
      const { sut, mailer, userReadRepo } = build();
      Object.assign(mailer, { delivers: false, handsOutLinks: true });
      userReadRepo.findOne = jest.fn(() => Promise.resolve(null));
      expect(await sut.create({ emailOrUserName: 'new@b', name: 'New' })).toMatchObject({ setPasswordLinkSent: false, mailSetUp: false, setPasswordLink: expect.stringMatching(/^https?:\/\//) as string });
      expect(mailer.sendTemplate).not.toHaveBeenCalled();
    });

    it('update() returns only the UserSummary allowlist (no hashedPassword)', async () => {
      const { sut } = build([secretUser()]);
      const out = await sut.update('u1', { name: 'A2' });
      expectNoSensitiveKeys(out as unknown as Record<string, unknown>);
      expect(Object.keys(out).sort()).toEqual([...USER_SUMMARY_KEYS].sort());
    });
  });
});
