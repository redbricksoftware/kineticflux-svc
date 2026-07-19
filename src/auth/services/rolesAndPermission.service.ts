import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { BulkSetRolePermissionsDTO, CreateRoleDTO, Permission, Role, RoleMembership, RolePermission, UpdateRoleDTO, User } from '@kineticflux/shared-dto';
import { DataSource, In, Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { auditActorFields, type AuditActor } from '../helpers/auditActor.js';

@Injectable()
export class RolesAndPermissionService {
  constructor(
    @InjectRepository(Role) private readonly roleRepo: Repository<Role>,
    @InjectRepository(Role, 'read')
    private readonly roleReadRepo: Repository<Role>,
    @InjectRepository(Permission, 'read')
    private readonly permissionReadRepo: Repository<Permission>,
    @InjectRepository(RoleMembership, 'read')
    private readonly roleMembershipReadRepo: Repository<RoleMembership>,
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly events: KFEventEmitterV2,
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
    const row = await this.permissionReadRepo.findOne({
      where: { permissionId },
    });
    if (!row) throw new NotFoundException(`Permission not found: ${permissionId}`);
    return row;
  }

  async createRole(dto: CreateRoleDTO, actor?: AuditActor): Promise<Role> {
    const name = (dto.name ?? '').trim();
    if (name.length === 0) {
      throw new BadRequestException('Role name is required');
    }
    const entity = this.roleRepo.create({
      name,
      description: dto.description,
      roleENUM: null,
    });
    const saved = await this.roleRepo.save(entity);
    // AUDIT (audit M5): role/permission mutations must emit domain events.
    this.events.emit('role.created', { roleId: saved.roleId, name: saved.name, ...auditActorFields(actor) });
    return saved;
  }

  async updateRole(roleId: string, dto: UpdateRoleDTO, actor?: AuditActor): Promise<Role> {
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
    this.events.emit('role.updated', { roleId, ...patch, ...auditActorFields(actor) });
    return this.getRole(roleId);
  }

  async deleteRole(roleId: string, actor?: AuditActor): Promise<void> {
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
    this.events.emit('role.deleted', { roleId, ...auditActorFields(actor) });
  }

  async setRolePermissions(roleId: string, dto: BulkSetRolePermissionsDTO, actor?: AuditActor): Promise<Role> {
    const existing = await this.getRole(roleId);
    if (existing.roleENUM !== null) {
      throw new ConflictException('Cannot modify permissions of built-in role');
    }

    const ids = Array.from(new Set(dto.permissionIds ?? []));

    if (ids.length > 0) {
      const found = await this.permissionReadRepo.find({
        where: { permissionId: In(ids) },
      });
      if (found.length !== ids.length) {
        const known = new Set(found.map((p) => p.permissionId));
        const unknown = ids.filter((id) => !known.has(id));
        throw new BadRequestException(`Unknown permissionId(s): ${unknown.join(', ')}`);
      }
    }

    await this.dataSource.transaction(async (mgr) => {
      await mgr.delete(RolePermission, { roleId });
      if (ids.length > 0) {
        // Relation-object form is required: RolePermission's roleId/permissionId are
        // @RelationId virtual columns (read-only) — TypeORM .insert() can't write through them.
        await mgr.insert(
          RolePermission,
          ids.map((pid) => ({
            role: { roleId },
            permission: { permissionId: pid },
          })),
        );
      }

      // SVC-SEC-001: access tokens bake in userPermissions at mint time and are
      // evaluated solely from that JWT snapshot (accessToken.strategy.ts /
      // PermissionsRESTGuard) — this method previously never bumped tokenVersion,
      // so every user holding this role kept passing permission checks for up
      // to the access-token TTL after an admin revoked a permission. Bump
      // tokenVersion for every currently-active member of this role in the SAME
      // transaction the permission rows change, so outstanding access tokens
      // are rejected on the user's NEXT request (they re-derive permissions via
      // /auth/refresh_token). Mirrors membership.service.ts's revocation
      // discipline (H1/W3/W14) for role-change/deactivation.
      const activeMembers = await mgr.find(RoleMembership, {
        where: { roleId, isActive: true },
        select: { userId: true },
      });
      if (activeMembers.length > 0) {
        const userIds = [...new Set(activeMembers.map((m) => m.userId))];
        await mgr.increment(User, { userId: In(userIds) }, 'tokenVersion', 1);
      }
    });

    // svc-08-F5: reload from the WRITER repo so the response reflects the just-committed
    // permissions rather than potentially-lagging read-replica data (read-your-write).
    const reloaded = await this.roleRepo.findOne({
      where: { roleId },
      relations: {
        rolePermissions: true,
      },
    });
    if (!reloaded) {
      throw new NotFoundException(`Role not found: ${roleId}`);
    }
    this.events.emit('role.permissions.updated', { roleId, permissionIds: ids, ...auditActorFields(actor) });
    return reloaded;
  }
}
