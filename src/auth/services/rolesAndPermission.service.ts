import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import {
  type CreateRoleDTO,
  Permission,
  Role,
  RoleMembership,
  RolePermission,
  type UpdateRoleDTO,
} from '@integrationbuilder/shared-dto';
import { DataSource, Repository } from 'typeorm';

@Injectable()
export class RolesAndPermissionService {
  constructor(
    @InjectRepository(Role) private readonly roleRepo: Repository<Role>,
    @InjectRepository(Role, 'read') private readonly roleReadRepo: Repository<Role>,
    @InjectRepository(RolePermission) private readonly rolePermissionRepo: Repository<RolePermission>,
    @InjectRepository(Permission, 'read') private readonly permissionReadRepo: Repository<Permission>,
    @InjectRepository(RoleMembership, 'read') private readonly roleMembershipReadRepo: Repository<RoleMembership>,
    @InjectDataSource() private readonly dataSource: DataSource,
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

  async createRole(dto: CreateRoleDTO): Promise<Role> {
    const name = (dto.name ?? '').trim();
    if (name.length === 0) {
      throw new BadRequestException('Role name is required');
    }
    const entity = this.roleRepo.create({
      name,
      description: dto.description,
      roleENUM: null,
    });
    return this.roleRepo.save(entity);
  }

  async updateRole(roleId: string, dto: UpdateRoleDTO): Promise<Role> {
    const existing = await this.getRole(roleId);
    if (existing.roleENUM !== null) {
      throw new ConflictException('Cannot modify built-in role');
    }
    const patch: Pick<UpdateRoleDTO, 'name' | 'description'> = {};
    if (dto.name !== undefined) {
      const trimmed = dto.name.trim();
      if (trimmed.length === 0) {
        throw new BadRequestException('Role name cannot be empty');
      }
      patch.name = trimmed;
    }
    if (dto.description !== undefined) {
      patch.description = dto.description;
    }
    await this.roleRepo.update({ roleId }, patch);
    return this.getRole(roleId);
  }

  async deleteRole(roleId: string): Promise<void> {
    const existing = await this.getRole(roleId);
    if (existing.roleENUM !== null) {
      throw new ConflictException('Cannot delete built-in role');
    }
    const activeCount = await this.roleMembershipReadRepo.count({
      where: { roleId, isActive: true },
    });
    if (activeCount > 0) {
      throw new ConflictException(`Cannot delete role with ${activeCount} active membership(s)`);
    }
    await this.roleRepo.softDelete({ roleId });
  }
}
