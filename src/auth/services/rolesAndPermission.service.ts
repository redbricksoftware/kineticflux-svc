import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Permission, Role } from '@integrationbuilder/shared-dto';
import { Repository } from 'typeorm';

@Injectable()
export class RolesAndPermissionService {
  constructor(
    @InjectRepository(Role, 'read') private readonly roleReadRepo: Repository<Role>,
    @InjectRepository(Permission, 'read') private readonly permissionReadRepo: Repository<Permission>,
  ) {}

  listRoles(): Promise<Role[]> {
    return this.roleReadRepo.find();
  }

  async getRole(roleId: string): Promise<Role> {
    const row = await this.roleReadRepo.findOne({ where: { roleId } });
    if (!row) throw new NotFoundException(`Role not found: ${roleId}`);
    return row;
  }

  listPermissions(): Promise<Permission[]> {
    return this.permissionReadRepo.find();
  }

  async getPermission(permissionId: string): Promise<Permission> {
    const row = await this.permissionReadRepo.findOne({ where: { permissionId } });
    if (!row) throw new NotFoundException(`Permission not found: ${permissionId}`);
    return row;
  }
}
