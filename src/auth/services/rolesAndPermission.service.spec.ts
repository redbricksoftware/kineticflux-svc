import { NotFoundException } from '@nestjs/common';
import { Permission, Role } from '@integrationbuilder/shared-dto';
import { Repository } from 'typeorm';
import { RolesAndPermissionService } from './rolesAndPermission.service';

function repoStub<T>(rows: T[]): Repository<T> {
  return {
    find: jest.fn(async () => rows),
    findOne: jest.fn(async (opts: { where: { roleId?: string; permissionId?: string } }) =>
      rows.find((r: any) => {
        if (opts.where.roleId !== undefined) return r.roleId === opts.where.roleId;
        if (opts.where.permissionId !== undefined) return r.permissionId === opts.where.permissionId;
        return false;
      }) ?? null,
    ),
  } as unknown as Repository<T>;
}

describe('RolesAndPermissionService', () => {
  const roles = [{ roleId: 'r1', name: 'Viewer' } as Role];
  const perms = [{ permissionId: 'p1', name: 'FLOW_READ' } as Permission];

  it('listRoles returns all', async () => {
    const sut = new RolesAndPermissionService(repoStub(roles), repoStub(perms));
    expect(await sut.listRoles()).toEqual(roles);
  });

  it('getRole returns the matching row', async () => {
    const sut = new RolesAndPermissionService(repoStub(roles), repoStub(perms));
    expect(await sut.getRole('r1')).toEqual(roles[0]);
  });

  it('getRole throws 404 if not found', async () => {
    const sut = new RolesAndPermissionService(repoStub<Role>([]), repoStub(perms));
    await expect(sut.getRole('missing')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('listPermissions and getPermission mirror the role behavior', async () => {
    const sut = new RolesAndPermissionService(repoStub(roles), repoStub(perms));
    expect(await sut.listPermissions()).toEqual(perms);
    expect(await sut.getPermission('p1')).toEqual(perms[0]);
    await expect(sut.getPermission('missing')).rejects.toBeInstanceOf(NotFoundException);
  });
});
