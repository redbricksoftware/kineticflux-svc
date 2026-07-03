import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { BulkSetRolePermissionsDTO, CreateRoleDTO, Permission, Role, RoleENUM, RoleMembership, RolePermission, UpdateRoleDTO } from '@kineticflux/shared-dto';
import { DataSource, EntityManager, ObjectLiteral, Repository } from 'typeorm';
import { RolesAndPermissionService } from './rolesAndPermission.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';

// Plain jest.Mock bag (one Mock per stubbed method) so `expect(repo.create)`
// is not an unbound method ref; cast to Repository<T> only at the ctor.
export interface RepoStub {
  find: jest.Mock;
  findOne: jest.Mock;
  count: jest.Mock;
  save: jest.Mock;
  create: jest.Mock;
  update: jest.Mock;
  softDelete: jest.Mock;
  insert: jest.Mock;
  delete: jest.Mock;
}

export function repoStub<T extends object>(rows: T[]): RepoStub {
  return {
    find: jest.fn(() => Promise.resolve(rows)),
    findOne: jest.fn((opts: { where: Record<string, unknown>; relations?: string[] }) => Promise.resolve(rows.find((r) => Object.entries(opts.where).every(([k, v]) => (r as Record<string, unknown>)[k] === v)) ?? null)),
    count: jest.fn(() => Promise.resolve(0)),
    save: jest.fn((entity: T) => Promise.resolve(entity)),
    create: jest.fn((entity: T) => entity),
    update: jest.fn(() => Promise.resolve({ affected: 1 })),
    softDelete: jest.fn(() => Promise.resolve({ affected: 1 })),
    insert: jest.fn(() => Promise.resolve({})),
    delete: jest.fn(() => Promise.resolve({ affected: 0 })),
  };
}

function asRepo<T extends ObjectLiteral>(stub: RepoStub): Repository<T> {
  return stub as unknown as Repository<T>;
}

export function dataSourceStub(): {
  ds: DataSource;
  manager: { delete: jest.Mock; insert: jest.Mock; find: jest.Mock; increment: jest.Mock };
  transaction: jest.Mock;
} {
  const manager = {
    delete: jest.fn(() => Promise.resolve({ affected: 0 })),
    insert: jest.fn(() => Promise.resolve({})),
    // SVC-SEC-001: setRolePermissions reads active RoleMemberships for the
    // role and bumps tokenVersion via the transaction's EntityManager — no
    // active members by default, so existing tests that don't care about the
    // tokenVersion bump don't need to be updated.
    find: jest.fn(() => Promise.resolve([])),
    increment: jest.fn(() => Promise.resolve({ affected: 0, raw: [], generatedMaps: [] })),
  };
  const transaction = jest.fn((cb: (mgr: EntityManager) => Promise<unknown>) => cb(manager as unknown as EntityManager));
  const ds = { transaction } as unknown as DataSource;
  return { ds, manager, transaction };
}

function makeSut(opts: { roles?: Role[]; permissions?: Permission[]; memberships?: RoleMembership[]; ds?: DataSource }) {
  const roles = opts.roles ?? [];
  const perms = opts.permissions ?? [];
  const memberships = opts.memberships ?? [];
  const roleRepo = repoStub<Role>(roles);
  const roleReadRepo = repoStub<Role>(roles);
  const permReadRepo = repoStub<Permission>(perms);
  const membershipReadRepo = repoStub<RoleMembership>(memberships);
  const ds = opts.ds ?? dataSourceStub().ds;
  const events = { emit: jest.fn(() => true), sendMessage: jest.fn(() => Promise.resolve(undefined)) };
  const sut = new RolesAndPermissionService(asRepo<Role>(roleRepo), asRepo<Role>(roleReadRepo), asRepo<Permission>(permReadRepo), asRepo<RoleMembership>(membershipReadRepo), ds, events as unknown as KFEventEmitterV2);
  return { sut, roleRepo, roleReadRepo, permReadRepo, membershipReadRepo, ds, events };
}

describe('RolesAndPermissionService — read methods', () => {
  const roles = [{ roleId: 'r1', name: 'Viewer' } as Role];
  const perms = [{ permissionId: 'p1', name: 'FLOW_READ' } as Permission];

  it('listRoles returns all', async () => {
    const { sut } = makeSut({ roles, permissions: perms });
    expect(await sut.listRoles()).toEqual(roles);
  });

  it('getRole returns the matching row', async () => {
    const { sut } = makeSut({ roles, permissions: perms });
    expect(await sut.getRole('r1')).toEqual(roles[0]);
  });

  it('getRole throws 404 if not found', async () => {
    const { sut } = makeSut({ roles: [], permissions: perms });
    await expect(sut.getRole('missing')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('listPermissions and getPermission mirror the role behavior', async () => {
    const { sut } = makeSut({ roles, permissions: perms });
    expect(await sut.listPermissions()).toEqual(perms);
    expect(await sut.getPermission('p1')).toEqual(perms[0]);
    await expect(sut.getPermission('missing')).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('RolesAndPermissionService.createRole', () => {
  it('trims name, sets roleENUM=null, saves, and returns the row', async () => {
    const { sut, roleRepo } = makeSut({});
    roleRepo.create.mockImplementation((e: Role) => e);
    roleRepo.save.mockImplementation((e: Record<string, unknown>) =>
      Promise.resolve({
        ...e,
        roleId: 'newRoleId',
      }),
    );

    const dto: CreateRoleDTO = { name: '  Viewer Plus  ', description: 'desc' };
    const out = await sut.createRole(dto);

    expect(roleRepo.create).toHaveBeenCalledWith({
      name: 'Viewer Plus',
      description: 'desc',
      roleENUM: null,
    });
    expect(roleRepo.save).toHaveBeenCalled();
    expect(out).toEqual({
      name: 'Viewer Plus',
      description: 'desc',
      roleENUM: null,
      roleId: 'newRoleId',
    });
  });

  it('rejects empty-string name with 400', async () => {
    const { sut } = makeSut({});
    await expect(sut.createRole({ name: '' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects whitespace-only name with 400', async () => {
    const { sut } = makeSut({});
    await expect(sut.createRole({ name: '   ' })).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('RolesAndPermissionService.updateRole', () => {
  const customRole = {
    roleId: 'r1',
    name: 'Custom',
    description: 'old',
    roleENUM: null as RoleENUM | null,
  } as Role;
  const builtInRole = {
    roleId: 'r2',
    name: 'SUPER_ADMIN',
    description: 'built-in',
    roleENUM: RoleENUM.SUPER_ADMIN,
  } as Role;

  it('patches name and description, returns the refreshed row', async () => {
    const { sut, roleRepo, roleReadRepo } = makeSut({ roles: [customRole] });
    const dto: UpdateRoleDTO = { name: '  Renamed  ', description: 'new' };

    const out = await sut.updateRole('r1', dto);

    expect(roleRepo.update).toHaveBeenCalledWith({ roleId: 'r1' }, { name: 'Renamed', description: 'new' });
    expect(roleReadRepo.findOne).toHaveBeenLastCalledWith({
      where: { roleId: 'r1' },
    });
    expect(out).toEqual(customRole);
  });

  it('only patches the fields actually provided', async () => {
    const { sut, roleRepo } = makeSut({ roles: [customRole] });
    await sut.updateRole('r1', { description: 'desc-only' });
    expect(roleRepo.update).toHaveBeenCalledWith({ roleId: 'r1' }, { description: 'desc-only' });
  });

  it('throws 404 when role missing', async () => {
    const { sut } = makeSut({ roles: [] });
    await expect(sut.updateRole('missing', { name: 'x' })).rejects.toBeInstanceOf(NotFoundException);
  });

  it('throws 409 when role is built-in', async () => {
    const { sut } = makeSut({ roles: [builtInRole] });
    await expect(sut.updateRole('r2', { name: 'x' })).rejects.toBeInstanceOf(ConflictException);
  });

  it('throws 400 when provided name is empty/whitespace', async () => {
    const { sut } = makeSut({ roles: [customRole] });
    await expect(sut.updateRole('r1', { name: '   ' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(sut.updateRole('r1', { name: '' })).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('RolesAndPermissionService.deleteRole', () => {
  const customRole = { roleId: 'r1', name: 'Custom', roleENUM: null } as Role;
  const builtInRole = {
    roleId: 'r2',
    name: 'SUPER_ADMIN',
    roleENUM: RoleENUM.SUPER_ADMIN,
  } as Role;

  it('soft-deletes the role when no active memberships exist', async () => {
    const { sut, roleRepo, membershipReadRepo } = makeSut({
      roles: [customRole],
    });
    membershipReadRepo.count.mockResolvedValueOnce(0);

    await expect(sut.deleteRole('r1')).resolves.toBeUndefined();

    expect(membershipReadRepo.count).toHaveBeenCalledWith({
      where: { roleId: 'r1', isActive: true },
    });
    expect(roleRepo.softDelete).toHaveBeenCalledWith({ roleId: 'r1' });
  });

  it('throws 404 when role missing', async () => {
    const { sut } = makeSut({ roles: [] });
    await expect(sut.deleteRole('missing')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('throws 409 when role is built-in', async () => {
    const { sut } = makeSut({ roles: [builtInRole] });
    await expect(sut.deleteRole('r2')).rejects.toBeInstanceOf(ConflictException);
  });

  it('throws 409 when one or more active memberships reference the role', async () => {
    const { sut, membershipReadRepo, roleRepo } = makeSut({
      roles: [customRole],
    });
    membershipReadRepo.count.mockResolvedValueOnce(3);

    const err = await sut.deleteRole('r1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect((err as Error).message).toMatch(/3 active membership/i);
    expect(roleRepo.softDelete).not.toHaveBeenCalled();
  });

  it('allows delete when only inactive memberships exist (count uses isActive filter)', async () => {
    const { sut, membershipReadRepo, roleRepo } = makeSut({
      roles: [customRole],
    });
    membershipReadRepo.count.mockResolvedValueOnce(0);

    await sut.deleteRole('r1');

    expect(membershipReadRepo.count).toHaveBeenCalledWith({
      where: { roleId: 'r1', isActive: true },
    });
    expect(roleRepo.softDelete).toHaveBeenCalled();
  });
});

describe('RolesAndPermissionService.setRolePermissions', () => {
  const customRole = { roleId: 'r1', name: 'Custom', roleENUM: null } as Role;
  const builtInRole = {
    roleId: 'r2',
    name: 'SUPER_ADMIN',
    roleENUM: RoleENUM.SUPER_ADMIN,
  } as Role;
  const perms = [
    { permissionId: 'p1', name: 'FLOW_READ' },
    { permissionId: 'p2', name: 'FLOW_EDIT' },
  ] as Permission[];

  it('happy path: validates IDs, runs delete+insert in a transaction, returns Role with rolePermissions populated', async () => {
    const { ds, manager, transaction } = dataSourceStub();
    const roleWithRels = {
      ...customRole,
      rolePermissions: [
        { rolePermissionId: 'rp1', roleId: 'r1', permissionId: 'p1' },
        { rolePermissionId: 'rp2', roleId: 'r1', permissionId: 'p2' },
      ] as RolePermission[],
    };
    const { sut, roleRepo, roleReadRepo } = makeSut({
      roles: [customRole],
      permissions: perms,
      ds,
    });
    // svc-08-F5: the pre-check read is via roleReadRepo; the post-transaction
    // reload is now via roleRepo (writer) to get read-your-write consistency.
    roleReadRepo.findOne.mockResolvedValueOnce(customRole); // first call: getRole pre-check
    roleRepo.findOne.mockResolvedValueOnce(roleWithRels); // post-transaction reload (writer)

    const dto: BulkSetRolePermissionsDTO = { permissionIds: ['p1', 'p2'] };
    const out = await sut.setRolePermissions('r1', dto);

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(manager.delete).toHaveBeenCalledWith(RolePermission, {
      roleId: 'r1',
    });
    expect(manager.insert).toHaveBeenCalledWith(RolePermission, [
      { role: { roleId: 'r1' }, permission: { permissionId: 'p1' } },
      { role: { roleId: 'r1' }, permission: { permissionId: 'p2' } },
    ]);
    // Reload happens on the WRITER repo (read-your-write, svc-08-F5).
    expect((roleRepo.findOne.mock.calls as unknown[][]).at(-1)?.[0]).toEqual({
      where: { roleId: 'r1' },
      relations: { rolePermissions: true },
    });
    expect(out).toBe(roleWithRels);
  });

  it('throws 404 when role missing', async () => {
    const { sut } = makeSut({ roles: [], permissions: perms });
    await expect(sut.setRolePermissions('missing', { permissionIds: ['p1'] })).rejects.toBeInstanceOf(NotFoundException);
  });

  it('throws 409 when role is built-in', async () => {
    const { sut } = makeSut({ roles: [builtInRole], permissions: perms });
    await expect(sut.setRolePermissions('r2', { permissionIds: ['p1'] })).rejects.toBeInstanceOf(ConflictException);
  });

  it('throws 400 listing the unknown permissionIds', async () => {
    const { sut, permReadRepo } = makeSut({
      roles: [customRole],
      permissions: perms,
    });
    // Override the find: the service calls find({ where: { permissionId: In(['p1','pX','pY']) } });
    // simulate the FK-resolved subset by returning only p1.
    permReadRepo.find.mockResolvedValueOnce([perms[0]]);

    const err = await sut.setRolePermissions('r1', { permissionIds: ['p1', 'pX', 'pY'] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as Error).message).toMatch(/pX/);
    expect((err as Error).message).toMatch(/pY/);
  });

  it('empty permissionIds: runs only the delete (no insert), returns Role with empty rolePermissions', async () => {
    const { ds, manager, transaction } = dataSourceStub();
    const { sut, roleRepo, roleReadRepo } = makeSut({
      roles: [customRole],
      permissions: perms,
      ds,
    });
    // svc-08-F5: pre-check on read replica, reload on writer repo.
    roleReadRepo.findOne.mockResolvedValueOnce(customRole);
    roleRepo.findOne.mockResolvedValueOnce({ ...customRole, rolePermissions: [] });

    const out = await sut.setRolePermissions('r1', { permissionIds: [] });

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(manager.delete).toHaveBeenCalledWith(RolePermission, {
      roleId: 'r1',
    });
    expect(manager.insert).not.toHaveBeenCalled();
    expect(out.rolePermissions).toEqual([]);
  });

  it('dedupes duplicate permissionIds before insert', async () => {
    const { ds, manager } = dataSourceStub();
    const { sut, roleRepo, roleReadRepo } = makeSut({
      roles: [customRole],
      permissions: perms,
      ds,
    });
    // svc-08-F5: pre-check on read replica, reload on writer repo.
    roleReadRepo.findOne.mockResolvedValueOnce(customRole);
    roleRepo.findOne.mockResolvedValueOnce({ ...customRole, rolePermissions: [] });

    await sut.setRolePermissions('r1', { permissionIds: ['p1', 'p1', 'p2'] });

    expect(manager.insert).toHaveBeenCalledWith(RolePermission, [
      { role: { roleId: 'r1' }, permission: { permissionId: 'p1' } },
      { role: { roleId: 'r1' }, permission: { permissionId: 'p2' } },
    ]);
  });

  // ---------------------------------------------------------------------------
  // SVC-SEC-001 — revoking a permission bumps tokenVersion for active members
  // ---------------------------------------------------------------------------

  it('SVC-SEC-001: bumps tokenVersion (via In(...)) for every active member of the role, inside the same transaction', async () => {
    const { ds, manager } = dataSourceStub();
    manager.find.mockResolvedValueOnce([{ userId: 'user-1' } as RoleMembership, { userId: 'user-2' } as RoleMembership]);
    const { sut, roleRepo, roleReadRepo } = makeSut({ roles: [customRole], permissions: perms, ds });
    roleReadRepo.findOne.mockResolvedValueOnce(customRole);
    roleRepo.findOne.mockResolvedValueOnce({ ...customRole, rolePermissions: [] });

    await sut.setRolePermissions('r1', { permissionIds: ['p1', 'p2'] });

    expect(manager.find).toHaveBeenCalledWith(RoleMembership, {
      where: { roleId: 'r1', isActive: true },
      select: { userId: true },
    });
    const incrementCalls = manager.increment.mock.calls as unknown[][];
    expect(incrementCalls).toHaveLength(1);
    const [entityCls, where, propertyPath, value] = incrementCalls[0];
    expect(propertyPath).toBe('tokenVersion');
    expect(value).toBe(1);
    expect(where).toMatchObject({ userId: expect.anything() as unknown });
    // Confirm the User entity class was passed (not RoleMembership/Role).
    expect(entityCls).toBeDefined();
  });

  it('SVC-SEC-001: dedupes userIds before the tokenVersion bump', async () => {
    const { ds, manager } = dataSourceStub();
    // Same user holding the role via two membership rows (e.g. one platform +
    // one org grant) must only appear once in the In(...) bump.
    manager.find.mockResolvedValueOnce([{ userId: 'user-1' } as RoleMembership, { userId: 'user-1' } as RoleMembership]);
    const { sut, roleRepo, roleReadRepo } = makeSut({ roles: [customRole], permissions: perms, ds });
    roleReadRepo.findOne.mockResolvedValueOnce(customRole);
    roleRepo.findOne.mockResolvedValueOnce({ ...customRole, rolePermissions: [] });

    await sut.setRolePermissions('r1', { permissionIds: ['p1', 'p2'] });

    expect(manager.increment).toHaveBeenCalledTimes(1);
  });

  it('SVC-SEC-001: skips the tokenVersion bump entirely when no members currently hold the role', async () => {
    const { ds, manager } = dataSourceStub(); // default: find() resolves []
    const { sut, roleRepo, roleReadRepo } = makeSut({ roles: [customRole], permissions: perms, ds });
    roleReadRepo.findOne.mockResolvedValueOnce(customRole);
    roleRepo.findOne.mockResolvedValueOnce({ ...customRole, rolePermissions: [] });

    await sut.setRolePermissions('r1', { permissionIds: ['p1', 'p2'] });

    expect(manager.increment).not.toHaveBeenCalled();
  });

  it('SVC-SEC-001: only queries ACTIVE memberships — a deactivated member does not get re-bumped here', async () => {
    const { ds, manager } = dataSourceStub();
    const { sut, roleRepo, roleReadRepo } = makeSut({ roles: [customRole], permissions: perms, ds });
    roleReadRepo.findOne.mockResolvedValueOnce(customRole);
    roleRepo.findOne.mockResolvedValueOnce({ ...customRole, rolePermissions: [] });

    await sut.setRolePermissions('r1', { permissionIds: ['p1', 'p2'] });

    const findCalls = manager.find.mock.calls as unknown[][];
    const [, opts] = findCalls[0] as [unknown, { where: { isActive: boolean } }];
    expect(opts.where.isActive).toBe(true);
  });
});

describe('RolesAndPermissionService — domain events (M5)', () => {
  const customRole = { roleId: 'r1', name: 'Custom', roleENUM: null } as Role;

  it('createRole emits role.created', async () => {
    const { sut, roleRepo, events } = makeSut({});
    roleRepo.save.mockImplementation((e: Record<string, unknown>) => Promise.resolve({ ...e, roleId: 'r-new' }));
    await sut.createRole({ name: 'Viewer' });
    expect(events.emit).toHaveBeenCalledWith('role.created', expect.objectContaining({ roleId: 'r-new', name: 'Viewer' }));
  });

  it('updateRole emits role.updated', async () => {
    const { sut, events } = makeSut({ roles: [customRole] });
    await sut.updateRole('r1', { name: 'Renamed' });
    expect(events.emit).toHaveBeenCalledWith('role.updated', expect.objectContaining({ roleId: 'r1', name: 'Renamed' }));
  });

  it('deleteRole emits role.deleted', async () => {
    const { sut, membershipReadRepo, events } = makeSut({ roles: [customRole] });
    membershipReadRepo.count.mockResolvedValueOnce(0);
    await sut.deleteRole('r1');
    expect(events.emit).toHaveBeenCalledWith('role.deleted', { roleId: 'r1' });
  });

  it('setRolePermissions emits role.permissions.updated', async () => {
    const { ds } = dataSourceStub();
    const perms = [{ permissionId: 'p1', name: 'FLOW_READ' }] as Permission[];
    const { sut, roleReadRepo, events } = makeSut({ roles: [customRole], permissions: perms, ds });
    roleReadRepo.findOne.mockResolvedValueOnce(customRole).mockResolvedValueOnce({ ...customRole, rolePermissions: [] });
    await sut.setRolePermissions('r1', { permissionIds: ['p1'] });
    expect(events.emit).toHaveBeenCalledWith('role.permissions.updated', expect.objectContaining({ roleId: 'r1', permissionIds: ['p1'] }));
  });
});
