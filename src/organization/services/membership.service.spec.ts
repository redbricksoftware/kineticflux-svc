import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Organization, PermissionENUM, Role, RoleMembership, User } from '@kineticflux/shared-dto';
import { RoleENUM } from '@kineticflux/shared-dto';
import { FindManyOptions, FindOneOptions, ObjectLiteral, QueryFailedError, Repository } from 'typeorm';
import { MembershipService } from './membership.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';

// A FindOperator (e.g. In([...])) is recognised by its `_type`/`_value` shape.
function isInOperator(v: unknown): v is { _type: string; _value: unknown } {
  return typeof v === 'object' && v !== null && '_type' in v;
}

function matchWhere(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (isInOperator(v) && v._type === 'in') {
      return Array.isArray(v._value) && (v._value as unknown[]).includes(row[k]);
    }
    if (isInOperator(v) && v._type === 'isNull') return row[k] === null;
    return row[k] === v;
  });
}

// Stateful repo fake: methods are plain jest.Mock (so `expect(repo.save)` is
// not an unbound method ref); cast to the real Repository<T> at the constructor.
interface RepoStub<T extends ObjectLiteral> {
  rows: T[];
  find: jest.Mock;
  findOne: jest.Mock;
  save: jest.Mock;
  create: jest.Mock;
  update: jest.Mock;
  delete: jest.Mock;
  increment: jest.Mock;
}

function repoStub<T extends ObjectLiteral>(rows: T[]): RepoStub<T> {
  const find = jest.fn((opts?: FindManyOptions<T>) => {
    const where = opts?.where as Record<string, unknown> | undefined;
    if (!where) return Promise.resolve(rows);
    return Promise.resolve(rows.filter((r) => matchWhere(r as Record<string, unknown>, where)));
  });
  const findOne = jest.fn((opts: FindOneOptions<T>) => {
    const where = (opts.where ?? {}) as Record<string, unknown>;
    return Promise.resolve(rows.find((r) => matchWhere(r as Record<string, unknown>, where)) ?? null);
  });
  const save = jest.fn((e: T) => {
    rows.push(e);
    return Promise.resolve(e);
  });
  const create = jest.fn((d: Partial<T>): T => ({ ...d }) as T);
  const update = jest.fn(() => Promise.resolve({ affected: 1 }));
  const del = jest.fn(() => Promise.resolve({ affected: 1 }));
  const increment = jest.fn(() => Promise.resolve({ affected: 1 }));
  return { rows, find, findOne, save, create, update, delete: del, increment };
}

/** Gives `userRepo` a transaction whose writes show up on the two stubs. */
function withTransaction(userRepo: RepoStub<User>, membershipRepo: RepoStub<RoleMembership>): Repository<User> {
  const em = {
    query: jest.fn(() => Promise.resolve([])), // no organization at stake: test/last-administrator.e2e-spec.ts covers that
    update: (_entity: unknown, ...args: unknown[]): unknown => membershipRepo.update(...args),
    delete: jest.fn(() => Promise.resolve({ affected: 0 })),
    increment: (_entity: unknown, ...args: unknown[]): unknown => userRepo.increment(...args),
    find: (_entity: unknown, ...args: unknown[]): unknown => membershipRepo.find(...args),
    findOne: (_entity: unknown, ...args: unknown[]): unknown => membershipRepo.findOne(...args),
  };
  return Object.assign(asRepo(userRepo), { manager: { ...em, transaction: (run: (m: typeof em) => unknown) => run(em) } });
}

function asRepo<T extends ObjectLiteral>(stub: RepoStub<T>): Repository<T> {
  return stub as unknown as Repository<T>;
}

// Reads the first argument of a mocked repo method's first call, narrowed to T.
function firstArg<T>(fn: jest.Mock): T {
  const calls = fn.mock.calls as unknown[][];
  return calls[0][0] as T;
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
  // rolePermissions populated (a single non-forbidden perm) so these general
  // CRUD-path fixtures reflect a genuinely-seeded role and aren't rejected by
  // the SVC-SEC-002 fail-closed empty-relation guard (assertMayGrantPrivilegedRole).
  const roles: Role[] = [
    { roleId: 'r-member', roleENUM: RoleENUM.MEMBER, name: 'Member', rolePermissions: [{ permission: { permissionENUM: PermissionENUM.FLOW_READ } }] } as unknown as Role,
    {
      roleId: 'r-platform',
      roleENUM: RoleENUM.PLATFORM_ADMIN,
      name: 'Platform Admin',
      rolePermissions: [{ permission: { permissionENUM: PermissionENUM.FLOW_READ } }],
    } as unknown as Role,
  ];

  function build(memberships: RoleMembership[] = []) {
    const membershipRepo = repoStub<RoleMembership>([...memberships]);
    const membershipReadRepo = repoStub<RoleMembership>(memberships);
    const orgReadRepo = repoStub<Organization>(orgs);
    const userRepo = repoStub<User>([...users]);
    const userReadRepo = repoStub<User>(users);
    const roleReadRepo = repoStub<Role>(roles);
    const events = { sendMessage: jest.fn(() => Promise.resolve()), emit: jest.fn(() => true) };
    const sut = new MembershipService(asRepo(membershipRepo), asRepo(membershipReadRepo), asRepo(orgReadRepo), withTransaction(userRepo, membershipRepo), asRepo(userReadRepo), asRepo(roleReadRepo), events as unknown as KFEventEmitterV2);
    return { sut, membershipRepo, membershipReadRepo, userRepo, events };
  }

  it('list sorts by a unique column last, or a member of the same name is on two pages or on none (svc-911-04)', async () => {
    const { sut, membershipReadRepo } = build();
    const sorts: string[] = [];
    const qb: Record<string, unknown> = { getManyAndCount: () => Promise.resolve([[], 0]) };
    for (const method of ['innerJoinAndSelect', 'where', 'andWhere', 'skip', 'take']) qb[method] = () => qb;
    for (const method of ['orderBy', 'addOrderBy']) qb[method] = (column: string) => (sorts.push(column), qb);
    Object.assign(membershipReadRepo, { createQueryBuilder: () => qb });
    await sut.list('org-A');
    expect(sorts).toEqual(['m.isActive', 'u.name', 'm.roleMembershipId']);
  });

  it('create rejects platform-scoped role with 400', async () => {
    const { sut } = build();
    await expect(sut.create('org-A', { userId: 'u1', roleENUM: RoleENUM.PLATFORM_ADMIN }, 'actor-1', 'actor-1')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('create 404s when org missing', async () => {
    const { sut } = build();
    await expect(sut.create('org-missing', { userId: 'u1', roleENUM: RoleENUM.MEMBER }, 'actor-1', 'actor-1')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('create 404s when user missing', async () => {
    const { sut } = build();
    await expect(sut.create('org-A', { userId: 'u-missing', roleENUM: RoleENUM.MEMBER }, 'actor-1', 'actor-1')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('create 409s on duplicate active membership', async () => {
    const dup = {
      userId: 'u1',
      organizationId: 'org-A',
      isActive: true,
    } as unknown as RoleMembership;
    const { sut } = build([dup]);
    await expect(sut.create('org-A', { userId: 'u1', roleENUM: RoleENUM.MEMBER }, 'actor-1', 'actor-1')).rejects.toBeInstanceOf(ConflictException);
  });

  it('create answers 409, not 500, when a concurrent add wins the unique index (svc-066-02)', async () => {
    const { sut, membershipRepo, events } = build();
    const uniqueViolation = new QueryFailedError('INSERT', [], Object.assign(new Error('duplicate key'), { code: '23505', constraint: 'UQ_role_memberships_active_user_role_org' }));
    membershipRepo.save.mockRejectedValueOnce(uniqueViolation);
    await expect(sut.create('org-A', { userId: 'u1', roleENUM: RoleENUM.MEMBER }, 'actor-1', 'actor-1')).rejects.toBeInstanceOf(ConflictException);
    expect(events.sendMessage).not.toHaveBeenCalled();
  });

  it('create succeeds, saves, and emits membership.created with actorUserId (svc-auth-rbac-7)', async () => {
    const { sut, membershipRepo, events } = build();
    await sut.create('org-A', { userId: 'u1', roleENUM: RoleENUM.MEMBER }, 'actor-1', 'actor-1');
    const saved = firstArg<RoleMembership>(membershipRepo.save);
    expect(saved.userId).toBe('u1');
    expect(saved.organizationId).toBe('org-A');
    expect(saved.roleId).toBe('r-member');
    expect(saved.isActive).toBe(true);
    // actorUserId attributes WHO made the grant in the audit trail.
    expect(events.sendMessage).toHaveBeenCalledWith('membership.created', expect.objectContaining({ userId: 'u1', organizationId: 'org-A', roleId: 'r-member', actorUserId: 'actor-1' }));
  });

  it('update can change role and isActive (stamps deactivatedAt when going inactive)', async () => {
    const m = {
      roleMembershipId: 'm1',
      userId: 'u1',
      organizationId: 'org-A',
      roleId: 'r-member',
      isActive: true,
    } as RoleMembership;
    const { sut, membershipRepo, userRepo, events } = build([m]);

    await sut.update('org-A', 'm1', { isActive: false }, 'actor-1', 'actor-1');

    const anyDate: unknown = expect.any(Date);
    const updateMatcher: unknown = expect.objectContaining({
      isActive: false,
      deactivatedAt: anyDate,
    });
    // PATTERN-ORGSCOPE: the write WHERE carries organizationId, not bare PK.
    expect(membershipRepo.update).toHaveBeenCalledWith({ roleMembershipId: 'm1', organizationId: 'org-A' }, updateMatcher);
    // RBAC revocation: deactivating an active membership bumps the target user's tokenVersion.
    expect(userRepo.increment).toHaveBeenCalledWith({ userId: 'u1' }, 'tokenVersion', 1);
    // PATTERN-EVENT (payload mirrors the persisted/read-back row).
    expect(events.sendMessage).toHaveBeenCalledWith('membership.updated', expect.objectContaining({ roleMembershipId: 'm1', userId: 'u1', organizationId: 'org-A', actorUserId: 'actor-1' }));
  });

  it('update does NOT bump tokenVersion when nothing access-relevant changes', async () => {
    const m = {
      roleMembershipId: 'm1',
      userId: 'u1',
      organizationId: 'org-A',
      roleId: 'r-member',
      isActive: true,
    } as RoleMembership;
    const { sut, userRepo } = build([m]);
    // No role change, no deactivation (re-activating / no-op patch).
    await sut.update('org-A', 'm1', {}, 'actor-1', 'actor-1');
    expect(userRepo.increment).not.toHaveBeenCalled();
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
    await expect(sut.update('org-A', 'm1', { isActive: false }, 'actor-1', 'actor-1')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('delete soft-deactivates the row (org-scoped), bumps tokenVersion, and emits', async () => {
    const m = {
      roleMembershipId: 'm1',
      userId: 'u1',
      organizationId: 'org-A',
      roleId: 'r-member',
      isActive: true,
    } as RoleMembership;
    const { sut, membershipRepo, userRepo, events } = build([m]);
    await sut.delete('org-A', 'm1', 'actor-1', 'actor-1');
    // Soft-deactivate, not a hard DELETE — and org-scoped WHERE.
    expect(membershipRepo.delete).not.toHaveBeenCalled();
    const deactivateMatcher: unknown = expect.objectContaining({ isActive: false, deactivatedAt: expect.any(Date) as unknown });
    expect(membershipRepo.update).toHaveBeenCalledWith({ roleMembershipId: 'm1', organizationId: 'org-A' }, deactivateMatcher);
    expect(userRepo.increment).toHaveBeenCalledWith({ userId: 'u1' }, 'tokenVersion', 1);
    expect(events.sendMessage).toHaveBeenCalledWith('membership.deleted', expect.objectContaining({ roleMembershipId: 'm1', userId: 'u1', organizationId: 'org-A', actorUserId: 'actor-1' }));
  });

  it('delete 404s when membership not in this org', async () => {
    const m = {
      roleMembershipId: 'm1',
      userId: 'u1',
      organizationId: 'org-X',
      roleId: 'r-member',
      isActive: true,
    } as RoleMembership;
    const { sut } = build([m]);
    await expect(sut.delete('org-A', 'm1', 'actor-1', 'actor-1')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('delete does NOT bump tokenVersion when the membership was already inactive', async () => {
    const m = {
      roleMembershipId: 'm1',
      userId: 'u1',
      organizationId: 'org-A',
      roleId: 'r-member',
      isActive: false,
    } as RoleMembership;
    const { sut, userRepo } = build([m]);
    await sut.delete('org-A', 'm1', 'actor-1', 'actor-1');
    expect(userRepo.increment).not.toHaveBeenCalled();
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

// ─────────────────────────────────────────────────────────────────────────────
// SVC-SEC-002 (+ SEC-229 analysis): a PLATFORM-derived MEMBERSHIP_MANAGE holder
// must NOT be able to grant a vault-authority role (ADMIN/OWNER) cross-org, while
// a GENUINE org ADMIN/OWNER and all non-vault grants (MEMBER/VIEWER/OPERATOR)
// stay UNAFFECTED. Proven both-ways below.
// ─────────────────────────────────────────────────────────────────────────────
describe('MembershipService — SVC-SEC-002 cross-org vault-role guard', () => {
  const ORG = 'org-A';

  /** Build a Role fixture with its seeded permission grants eager-loaded. */
  function roleWith(roleId: string, roleENUM: RoleENUM, perms: PermissionENUM[]): Role {
    return {
      roleId,
      roleENUM,
      name: String(roleENUM),
      rolePermissions: perms.map((permissionENUM) => ({ permission: { permissionENUM } })),
    } as unknown as Role;
  }

  // ADMIN/OWNER carry MANAGE_ORG_VAULT (a PLATFORM_EXCLUDED authority perm).
  // MEMBER carries only the READ-ONLY VIEW_ORG_VAULT_STATUS (also PLATFORM_EXCLUDED,
  // but deliberately seeded to MEMBER → carved out of the block set), plus FLOW_READ.
  const adminRole = roleWith('r-admin', RoleENUM.ADMIN, [PermissionENUM.MEMBERSHIP_MANAGE, PermissionENUM.MANAGE_ORG_VAULT, PermissionENUM.VIEW_ORG_VAULT_STATUS]);
  const ownerRole = roleWith('r-owner', RoleENUM.OWNER, [PermissionENUM.MEMBERSHIP_MANAGE, PermissionENUM.MANAGE_ORG_VAULT, PermissionENUM.VIEW_ORG_VAULT_STATUS, PermissionENUM.ORGANIZATION_DELETE]);
  const memberRole = roleWith('r-member', RoleENUM.MEMBER, [PermissionENUM.FLOW_READ, PermissionENUM.VIEW_ORG_VAULT_STATUS]);
  const operatorRole = roleWith('r-operator', RoleENUM.OPERATOR, [PermissionENUM.FLOW_EXECUTE]);
  const allRoles = [adminRole, ownerRole, memberRole, operatorRole];

  const users: User[] = [
    { userId: 'p-admin', emailOrUserName: 'p@x', name: 'Platform Admin' } as User, // platform actor (self-grant target)
    { userId: 'org-admin', emailOrUserName: 'oa@x', name: 'Org Admin' } as User, // genuine org ADMIN actor
    { userId: 'u-target', emailOrUserName: 't@x', name: 'Target' } as User, // grantee
    { userId: 'u-victim', emailOrUserName: 'v@x', name: 'Victim' } as User, // existing member (update target)
  ];

  // A null-org platform membership for the platform actor: it satisfies the
  // @RequirePermissions(MEMBERSHIP_MANAGE) guard for EVERY org, but is NOT genuine
  // org authority (organizationId is null, not ORG) — the crux of SVC-SEC-002.
  const platformMembership = { roleMembershipId: 'pm', userId: 'p-admin', organizationId: null, roleId: 'r-padmin', isActive: true, role: roleWith('r-padmin', RoleENUM.PLATFORM_ADMIN, [PermissionENUM.MEMBERSHIP_MANAGE]) } as unknown as RoleMembership;
  // A genuine org-scoped ADMIN membership for the org-admin actor.
  const genuineAdminMembership = { roleMembershipId: 'gm', userId: 'org-admin', organizationId: ORG, roleId: 'r-admin', isActive: true, role: adminRole } as unknown as RoleMembership;
  // An existing MEMBER row that update() targets.
  const victimMembership = { roleMembershipId: 'm-victim', userId: 'u-victim', organizationId: ORG, roleId: 'r-member', isActive: true, role: memberRole } as unknown as RoleMembership;

  function buildSec(memberships: RoleMembership[]) {
    const membershipRepo = repoStub<RoleMembership>([...memberships]);
    const membershipReadRepo = repoStub<RoleMembership>([...memberships]);
    const orgReadRepo = repoStub<Organization>([{ organizationId: ORG, name: 'A', slug: 'a', isActive: true } as Organization]);
    const userRepo = repoStub<User>([...users]);
    const userReadRepo = repoStub<User>([...users]);
    const roleReadRepo = repoStub<Role>([...allRoles]);
    const events = { sendMessage: jest.fn(() => Promise.resolve()), emit: jest.fn(() => true) };
    const sut = new MembershipService(asRepo(membershipRepo), asRepo(membershipReadRepo), asRepo(orgReadRepo), withTransaction(userRepo, membershipRepo), asRepo(userReadRepo), asRepo(roleReadRepo), events as unknown as KFEventEmitterV2);
    return { sut, membershipRepo, events };
  }

  // ── OVER-BLOCK direction (must REJECT) ──────────────────────────────────────

  it('create: BLOCKS a platform-derived caller self-granting org ADMIN, emits membership.grant_blocked, does not save', async () => {
    const { sut, membershipRepo, events } = buildSec([platformMembership]);
    await expect(sut.create(ORG, { userId: 'p-admin', roleENUM: RoleENUM.ADMIN }, 'p-admin', 'p-admin')).rejects.toBeInstanceOf(ForbiddenException);
    expect(membershipRepo.save).not.toHaveBeenCalled();
    expect(events.sendMessage).toHaveBeenCalledWith(
      'membership.grant_blocked',
      expect.objectContaining({
        organizationId: ORG,
        actorUserId: 'p-admin',
        targetUserId: 'p-admin',
        attemptedRoleENUM: RoleENUM.ADMIN,
        operation: 'create',
        blockedPermissions: [PermissionENUM.MANAGE_ORG_VAULT],
        reason: 'platform_derived_cross_org_vault_role',
      }),
    );
    // The success event must NOT have fired.
    expect(events.sendMessage).not.toHaveBeenCalledWith('membership.created', expect.anything());
  });

  it('create: BLOCKS a platform-derived caller granting org OWNER to another account', async () => {
    const { sut, membershipRepo, events } = buildSec([platformMembership]);
    await expect(sut.create(ORG, { userId: 'u-target', roleENUM: RoleENUM.OWNER }, 'p-admin', 'p-admin')).rejects.toBeInstanceOf(ForbiddenException);
    expect(membershipRepo.save).not.toHaveBeenCalled();
    expect(events.sendMessage).toHaveBeenCalledWith('membership.grant_blocked', expect.objectContaining({ attemptedRoleENUM: RoleENUM.OWNER, targetUserId: 'u-target' }));
  });

  it('update: BLOCKS a platform-derived caller promoting a member to OWNER, does not patch', async () => {
    const { sut, membershipRepo, events } = buildSec([platformMembership, victimMembership]);
    await expect(sut.update(ORG, 'm-victim', { roleENUM: RoleENUM.OWNER }, 'p-admin', 'p-admin')).rejects.toBeInstanceOf(ForbiddenException);
    expect(membershipRepo.update).not.toHaveBeenCalled();
    expect(events.sendMessage).toHaveBeenCalledWith('membership.grant_blocked', expect.objectContaining({ operation: 'update', attemptedRoleENUM: RoleENUM.OWNER, targetUserId: 'u-victim', roleMembershipId: 'm-victim' }));
  });

  describe('during impersonation the rights of the target count, and staff are recorded (svc-1003-02)', () => {
    const ownerRow = { ...genuineAdminMembership, roleMembershipId: 'm-owner', userId: 'org-owner', role: ownerRole, roleId: ownerRole.roleId };
    const staffIsOwner = { ...ownerRow, roleMembershipId: 'm-staff', userId: 'staff' };

    it('staff who own the organization make nobody an OWNER while they act as an ADMIN', async () => {
      const { sut, membershipRepo, events } = buildSec([genuineAdminMembership, staffIsOwner, ownerRow, victimMembership]);
      await expect(sut.update(ORG, 'm-victim', { roleENUM: RoleENUM.OWNER }, 'staff', 'org-admin')).rejects.toBeInstanceOf(ForbiddenException);
      await expect(sut.create(ORG, { userId: 'u-target', roleENUM: RoleENUM.OWNER }, 'staff', 'org-admin')).rejects.toBeInstanceOf(ForbiddenException);
      expect(membershipRepo.update).not.toHaveBeenCalled();
      expect(membershipRepo.save).not.toHaveBeenCalled();
      expect(events.sendMessage).toHaveBeenCalledWith('membership.grant_blocked', expect.objectContaining({ actorUserId: 'staff', attemptedRoleENUM: RoleENUM.OWNER }));
    });

    it('staff without a membership make somebody ADMIN while they act as an OWNER, and are recorded', async () => {
      const { sut, events } = buildSec([platformMembership, ownerRow]);
      await sut.create(ORG, { userId: 'u-target', roleENUM: RoleENUM.ADMIN }, 'p-admin', 'org-owner');
      expect(events.sendMessage).toHaveBeenCalledWith('membership.created', expect.objectContaining({ userId: 'u-target', actorUserId: 'p-admin' }));
    });

    it('the event says which role the person has now, also when the replica lags (svc-1015-11)', async () => {
      const { sut, membershipRepo, events } = buildSec([ownerRow, { ...victimMembership }]);
      membershipRepo.update.mockImplementation((_where: unknown, patch: object) => {
        const i = membershipRepo.rows.findIndex((row) => row.roleMembershipId === 'm-victim');
        membershipRepo.rows[i] = { ...membershipRepo.rows[i], ...patch };
        return Promise.resolve({ affected: 1 });
      });
      await sut.update(ORG, 'm-victim', { roleENUM: RoleENUM.ADMIN }, 'org-owner', 'org-owner');
      expect(events.sendMessage).toHaveBeenCalledWith('membership.updated', expect.objectContaining({ userId: 'u-victim', roleId: genuineAdminMembership.roleId }));
    });

    it('staff do not give themselves or each other a role that would outlast the session', async () => {
      const { sut, membershipRepo, events } = buildSec([platformMembership, ownerRow]);
      await expect(sut.create(ORG, { userId: 'p-admin', roleENUM: RoleENUM.ADMIN }, 'p-admin', 'org-owner')).rejects.toBeInstanceOf(ForbiddenException);
      await expect(sut.create(ORG, { userId: 'p-admin', roleENUM: RoleENUM.ADMIN }, 'other-staff', 'org-owner')).rejects.toBeInstanceOf(ForbiddenException);
      expect(membershipRepo.save).not.toHaveBeenCalled();
      expect(events.sendMessage).toHaveBeenCalledWith('membership.grant_blocked', expect.objectContaining({ reason: 'staff_account_during_impersonation' }));
    });
  });

  it('a lost audit emit does NOT suppress the block (Forbidden still thrown)', async () => {
    // Build the service with an emitter whose sendMessage rejects; the security
    // block must still win (the emit is wrapped best-effort inside the guard).
    const membershipRepo = repoStub<RoleMembership>([]);
    const membershipReadRepo = repoStub<RoleMembership>([platformMembership]);
    const orgReadRepo = repoStub<Organization>([{ organizationId: ORG, name: 'A', slug: 'a', isActive: true } as Organization]);
    const userRepo = repoStub<User>([...users]);
    const userReadRepo = repoStub<User>([...users]);
    const roleReadRepo = repoStub<Role>([...allRoles]);
    const events = { sendMessage: jest.fn(() => Promise.reject(new Error('emitter down'))), emit: jest.fn(() => true) };
    const sut = new MembershipService(asRepo(membershipRepo), asRepo(membershipReadRepo), asRepo(orgReadRepo), withTransaction(userRepo, membershipRepo), asRepo(userReadRepo), asRepo(roleReadRepo), events as unknown as KFEventEmitterV2);
    await expect(sut.create(ORG, { userId: 'p-admin', roleENUM: RoleENUM.ADMIN }, 'p-admin', 'p-admin')).rejects.toBeInstanceOf(ForbiddenException);
    expect(membershipRepo.save).not.toHaveBeenCalled();
  });

  // ── UNDER-BLOCK direction (must ALLOW — no over-blocking) ────────────────────

  it('create: a GENUINE org ADMIN can still add an ADMIN teammate (not over-blocked)', async () => {
    const { sut, membershipRepo, events } = buildSec([genuineAdminMembership]);
    const saved = await sut.create(ORG, { userId: 'u-target', roleENUM: RoleENUM.ADMIN }, 'org-admin', 'org-admin');
    expect(saved.userId).toBe('u-target');
    expect(membershipRepo.save).toHaveBeenCalledTimes(1);
    expect(events.sendMessage).toHaveBeenCalledWith('membership.created', expect.objectContaining({ userId: 'u-target', organizationId: ORG }));
    expect(events.sendMessage).not.toHaveBeenCalledWith('membership.grant_blocked', expect.anything());
  });

  it('create: a platform-derived caller can still grant MEMBER (read-only VIEW_ORG_VAULT_STATUS does NOT over-block)', async () => {
    const { sut, membershipRepo, events } = buildSec([platformMembership]);
    const saved = await sut.create(ORG, { userId: 'u-target', roleENUM: RoleENUM.MEMBER }, 'p-admin', 'p-admin');
    expect(saved.roleId).toBe('r-member');
    expect(membershipRepo.save).toHaveBeenCalledTimes(1);
    expect(events.sendMessage).not.toHaveBeenCalledWith('membership.grant_blocked', expect.anything());
  });

  it('create: a platform-derived caller can still grant OPERATOR (no excluded perm)', async () => {
    const { sut, membershipRepo, events } = buildSec([platformMembership]);
    await sut.create(ORG, { userId: 'u-target', roleENUM: RoleENUM.OPERATOR }, 'p-admin', 'p-admin');
    expect(membershipRepo.save).toHaveBeenCalledTimes(1);
    expect(events.sendMessage).not.toHaveBeenCalledWith('membership.grant_blocked', expect.anything());
  });

  it('update: a GENUINE org ADMIN can still change a member to ADMIN (not over-blocked)', async () => {
    const { sut, membershipRepo, events } = buildSec([genuineAdminMembership, victimMembership]);
    await sut.update(ORG, 'm-victim', { roleENUM: RoleENUM.ADMIN }, 'org-admin', 'org-admin');
    expect(membershipRepo.update).toHaveBeenCalled();
    expect(events.sendMessage).toHaveBeenCalledWith('membership.updated', expect.objectContaining({ roleMembershipId: 'm-victim' }));
    expect(events.sendMessage).not.toHaveBeenCalledWith('membership.grant_blocked', expect.anything());
  });

  it('update: a platform-derived caller can still set a MEMBER role (not over-blocked)', async () => {
    const { sut, membershipRepo, events } = buildSec([platformMembership, victimMembership]);
    await sut.update(ORG, 'm-victim', { roleENUM: RoleENUM.MEMBER }, 'p-admin', 'p-admin');
    expect(membershipRepo.update).toHaveBeenCalled();
    expect(events.sendMessage).not.toHaveBeenCalledWith('membership.grant_blocked', expect.anything());
  });

  // ── FAIL-CLOSED direction (empty/absent rolePermissions relation) ───────────
  // Review SVC-SEC-002 item #5: `conferredForbidden.length === 0` also matches an
  // anomalous empty/absent relation (load failure / seeding race), not just a
  // role that legitimately carries no forbidden perms. Every seeded role carries
  // >= 1 permission, so an empty relation must REJECT, never pass through.

  it('create: REJECTS when the target role loads with an EMPTY rolePermissions relation, even for a platform-derived caller', async () => {
    const emptyRole = roleWith('r-empty', RoleENUM.ADMIN, []); // rolePermissions: []
    const roleReadRepoRows = [emptyRole, ...allRoles]; // emptyRole first: repoStub.findOne returns the FIRST where-match, and it shares roleENUM=ADMIN with the real adminRole fixture
    const membershipRepo = repoStub<RoleMembership>([]);
    const membershipReadRepo = repoStub<RoleMembership>([platformMembership]);
    const orgReadRepo = repoStub<Organization>([{ organizationId: ORG, name: 'A', slug: 'a', isActive: true } as Organization]);
    const userRepo = repoStub<User>([...users]);
    const userReadRepo = repoStub<User>([...users]);
    const roleReadRepo = repoStub<Role>(roleReadRepoRows);
    const events = { sendMessage: jest.fn(() => Promise.resolve()), emit: jest.fn(() => true) };
    const sut = new MembershipService(asRepo(membershipRepo), asRepo(membershipReadRepo), asRepo(orgReadRepo), withTransaction(userRepo, membershipRepo), asRepo(userReadRepo), asRepo(roleReadRepo), events as unknown as KFEventEmitterV2);

    await expect(sut.create(ORG, { userId: 'u-target', roleENUM: RoleENUM.ADMIN }, 'p-admin', 'p-admin')).rejects.toBeInstanceOf(ForbiddenException);
    expect(membershipRepo.save).not.toHaveBeenCalled();
    expect(events.sendMessage).toHaveBeenCalledWith(
      'membership.grant_blocked',
      expect.objectContaining({
        organizationId: ORG,
        actorUserId: 'p-admin',
        targetUserId: 'u-target',
        attemptedRoleENUM: RoleENUM.ADMIN,
        operation: 'create',
        blockedPermissions: [],
        reason: 'empty_role_permissions_relation',
      }),
    );
    expect(events.sendMessage).not.toHaveBeenCalledWith('membership.created', expect.anything());
  });

  it('create: REJECTS an empty-relation role even for a GENUINE org ADMIN (fail-closed is unconditional, not just platform-derived)', async () => {
    const emptyRole = roleWith('r-empty', RoleENUM.ADMIN, []);
    const roleReadRepoRows = [emptyRole, ...allRoles]; // emptyRole first: repoStub.findOne returns the FIRST where-match, and it shares roleENUM=ADMIN with the real adminRole fixture
    const { sut, membershipRepo, events } = (() => {
      const membershipRepo = repoStub<RoleMembership>([]);
      const membershipReadRepo = repoStub<RoleMembership>([genuineAdminMembership]);
      const orgReadRepo = repoStub<Organization>([{ organizationId: ORG, name: 'A', slug: 'a', isActive: true } as Organization]);
      const userRepo = repoStub<User>([...users]);
      const userReadRepo = repoStub<User>([...users]);
      const roleReadRepo = repoStub<Role>(roleReadRepoRows);
      const events = { sendMessage: jest.fn(() => Promise.resolve()), emit: jest.fn(() => true) };
      const sut = new MembershipService(asRepo(membershipRepo), asRepo(membershipReadRepo), asRepo(orgReadRepo), withTransaction(userRepo, membershipRepo), asRepo(userReadRepo), asRepo(roleReadRepo), events as unknown as KFEventEmitterV2);
      return { sut, membershipRepo, events };
    })();

    await expect(sut.create(ORG, { userId: 'u-target', roleENUM: RoleENUM.ADMIN }, 'org-admin', 'org-admin')).rejects.toBeInstanceOf(ForbiddenException);
    expect(membershipRepo.save).not.toHaveBeenCalled();
    expect(events.sendMessage).toHaveBeenCalledWith('membership.grant_blocked', expect.objectContaining({ reason: 'empty_role_permissions_relation' }));
  });

  it('create: a role with a legitimately non-empty relation and no forbidden perms (MEMBER) still ALLOWS (not over-blocked by the fail-closed branch)', async () => {
    const { sut, membershipRepo, events } = buildSec([platformMembership]);
    const saved = await sut.create(ORG, { userId: 'u-target', roleENUM: RoleENUM.MEMBER }, 'p-admin', 'p-admin');
    expect(saved.roleId).toBe('r-member');
    expect(membershipRepo.save).toHaveBeenCalledTimes(1);
    expect(events.sendMessage).not.toHaveBeenCalledWith('membership.grant_blocked', expect.anything());
  });

  it('a lost audit emit on the empty-relation path is logged via logger.warn (not silently swallowed)', async () => {
    const emptyRole = roleWith('r-empty', RoleENUM.ADMIN, []);
    const roleReadRepoRows = [emptyRole, ...allRoles]; // emptyRole first: repoStub.findOne returns the FIRST where-match, and it shares roleENUM=ADMIN with the real adminRole fixture
    const membershipRepo = repoStub<RoleMembership>([]);
    const membershipReadRepo = repoStub<RoleMembership>([platformMembership]);
    const orgReadRepo = repoStub<Organization>([{ organizationId: ORG, name: 'A', slug: 'a', isActive: true } as Organization]);
    const userRepo = repoStub<User>([...users]);
    const userReadRepo = repoStub<User>([...users]);
    const roleReadRepo = repoStub<Role>(roleReadRepoRows);
    const events = { sendMessage: jest.fn(() => Promise.reject(new Error('emitter down'))), emit: jest.fn(() => true) };
    const sut = new MembershipService(asRepo(membershipRepo), asRepo(membershipReadRepo), asRepo(orgReadRepo), withTransaction(userRepo, membershipRepo), asRepo(userReadRepo), asRepo(roleReadRepo), events as unknown as KFEventEmitterV2);
    const warnSpy = jest.spyOn((sut as unknown as { logger: { warn: (...a: unknown[]) => void } }).logger, 'warn').mockImplementation(() => undefined);

    await expect(sut.create(ORG, { userId: 'u-target', roleENUM: RoleENUM.ADMIN }, 'p-admin', 'p-admin')).rejects.toBeInstanceOf(ForbiddenException);
    expect(membershipRepo.save).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0] as string).toContain('membership.grant_blocked audit emit failed');
  });
});
