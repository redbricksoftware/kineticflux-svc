import { BadRequestException, NotFoundException } from '@nestjs/common';
import {
  Permission,
  Role,
  RoleMembership,
  RolePermission,
} from '@integrationbuilder/shared-dto';
import type { CreateRoleDTO } from '@integrationbuilder/shared-dto';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { RolesAndPermissionService } from './rolesAndPermission.service';

export function repoStub<T>(rows: T[]): Repository<T> {
  return {
    find: jest.fn(async () => rows),
    findOne: jest.fn(async (opts: { where: Record<string, unknown>; relations?: string[] }) =>
      rows.find((r: any) =>
        Object.entries(opts.where).every(([k, v]) => r[k] === v),
      ) ?? null,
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
  return { sut, roleRepo, roleReadRepo, rolePermissionRepo, permReadRepo, membershipReadRepo, ds };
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
    (roleRepo.create as jest.Mock).mockImplementation((e) => e);
    (roleRepo.save as jest.Mock).mockImplementation(async (e) => ({ ...e, roleId: 'newRoleId' }));

    const dto: CreateRoleDTO = { name: '  Viewer Plus  ', description: 'desc' };
    const out = await sut.createRole(dto);

    expect(roleRepo.create).toHaveBeenCalledWith({
      name: 'Viewer Plus',
      description: 'desc',
      roleENUM: null,
    });
    expect(roleRepo.save).toHaveBeenCalled();
    expect(out).toEqual({ name: 'Viewer Plus', description: 'desc', roleENUM: null, roleId: 'newRoleId' });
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
