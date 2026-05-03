import { NotFoundException } from '@nestjs/common';
import {
  Permission,
  Role,
  RoleMembership,
  RolePermission,
} from '@integrationbuilder/shared-dto';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { RolesAndPermissionService } from './rolesAndPermission.service';

type FindOneWhere = {
  roleId?: string;
  permissionId?: string;
  roleMembershipId?: string;
};

export function repoStub<T>(rows: T[]): Repository<T> {
  return {
    find: jest.fn(async () => rows),
    findOne: jest.fn(async (opts: { where: FindOneWhere; relations?: string[] }) =>
      rows.find((r: any) => {
        if (opts.where.roleId !== undefined) return r.roleId === opts.where.roleId;
        if (opts.where.permissionId !== undefined) return r.permissionId === opts.where.permissionId;
        if (opts.where.roleMembershipId !== undefined) return r.roleMembershipId === opts.where.roleMembershipId;
        return false;
      }) ?? null,
    ),
    count: jest.fn(async () => 0),
    save: jest.fn(async (entity: any) => entity),
    create: jest.fn((entity: any) => entity),
    update: jest.fn(async () => ({ affected: 1 })),
    softDelete: jest.fn(async () => ({ affected: 1 })),
    insert: jest.fn(async () => ({})),
    delete: jest.fn(async () => ({ affected: 0 })),
  } as unknown as Repository<T>;
}

export function dataSourceStub(): {
  ds: DataSource;
  manager: { delete: jest.Mock; insert: jest.Mock };
  transaction: jest.Mock;
} {
  const manager = {
    delete: jest.fn(async () => ({ affected: 0 })),
    insert: jest.fn(async () => ({})),
  };
  const transaction = jest.fn(async (cb: (mgr: EntityManager) => Promise<unknown>) =>
    cb(manager as unknown as EntityManager),
  );
  const ds = { transaction } as unknown as DataSource;
  return { ds, manager, transaction };
}

function makeSut(opts: {
  roles?: Role[];
  permissions?: Permission[];
  memberships?: RoleMembership[];
  ds?: DataSource;
}) {
  const roles = opts.roles ?? [];
  const perms = opts.permissions ?? [];
  const memberships = opts.memberships ?? [];
  const roleRepo = repoStub<Role>(roles);
  const roleReadRepo = repoStub<Role>(roles);
  const rolePermissionRepo = repoStub<RolePermission>([]);
  const permReadRepo = repoStub<Permission>(perms);
  const membershipReadRepo = repoStub<RoleMembership>(memberships);
  const ds = opts.ds ?? dataSourceStub().ds;
  const sut = new RolesAndPermissionService(
    roleRepo,
    roleReadRepo,
    rolePermissionRepo,
    permReadRepo,
    membershipReadRepo,
    ds,
  );
  return { sut, roleRepo, roleReadRepo, rolePermissionRepo, permReadRepo, membershipReadRepo };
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
