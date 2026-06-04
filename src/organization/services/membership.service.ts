import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { CreateMembershipDTO, Organization, Role, RoleENUM, RoleMembership, UpdateMembershipDTO, User } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';

const PLATFORM_ROLES: ReadonlySet<RoleENUM> = new Set([RoleENUM.PLATFORM_ADMIN, RoleENUM.SUPER_ADMIN]);

/**
 * Org-membership row shape returned by `GET /organizations/:orgId/memberships`.
 * Joins user (name, email) and role (roleENUM, name) so the org Members page
 * doesn't need N+1 fetches per row. Sensitive User fields are dropped.
 */
export interface OrgMembershipResponse {
  roleMembershipId: string;
  userId: string;
  user: {
    userId: string;
    emailOrUserName: string;
    name: string;
    isAccountActive: boolean;
  };
  roleId: string;
  role: {
    roleId: string;
    roleENUM: RoleENUM | null;
    name: string;
  };
  organizationId: string | null;
  isActive: boolean;
  deactivatedAt: Date | null;
  createdAt: Date | null;
}

function toMembershipResponse(m: RoleMembership): OrgMembershipResponse {
  return {
    roleMembershipId: m.roleMembershipId,
    userId: m.userId,
    user: {
      userId: m.user.userId,
      emailOrUserName: m.user.emailOrUserName,
      name: m.user.name,
      isAccountActive: m.user.isAccountActive,
    },
    roleId: m.roleId,
    role: {
      roleId: m.role.roleId,
      roleENUM: m.role.roleENUM ?? null,
      name: m.role.name,
    },
    organizationId: m.organizationId ?? null,
    isActive: m.isActive,
    deactivatedAt: m.deactivatedAt ?? null,
    createdAt: m.standardFields?.createdDate ?? null,
  };
}

@Injectable()
export class MembershipService {
  constructor(
    @InjectRepository(RoleMembership)
    private readonly membershipRepo: Repository<RoleMembership>,
    @InjectRepository(RoleMembership, 'read')
    private readonly membershipReadRepo: Repository<RoleMembership>,
    @InjectRepository(Organization, 'read')
    private readonly orgReadRepo: Repository<Organization>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    @InjectRepository(User, 'read')
    private readonly userReadRepo: Repository<User>,
    @InjectRepository(Role, 'read')
    private readonly roleReadRepo: Repository<Role>,
    private readonly events: KFEventEmitterV2,
  ) {}

  async list(organizationId: string): Promise<OrgMembershipResponse[]> {
    const rows = await this.membershipReadRepo.find({
      where: { organizationId },
      relations: { user: true, role: true },
    });
    return rows.map(toMembershipResponse);
  }

  /**
   * Grant an org-scoped role membership to an existing user.
   *
   * INVITE SEMANTICS (svc-auth-rbac-7): any authenticated MEMBERSHIP_MANAGE
   * holder may add ANY existing user (by UUID) into this org — there is no check
   * that the target user already belongs to a related org or was previously
   * invited. This is intentional: it is the org-admin "add a teammate by their
   * account id" path. Invitation-by-link (where the invitee opts in) is a future
   * feature. Because arbitrary-user grants are allowed, the `membership.created`
   * event carries `actorUserId` so the platform audit trail attributes WHO made
   * the grant (the consumer's `actor()` helper reads it).
   */
  async create(organizationId: string, dto: CreateMembershipDTO, actorUserId: string): Promise<RoleMembership> {
    if (PLATFORM_ROLES.has(dto.roleENUM)) {
      throw new BadRequestException(`Role ${dto.roleENUM} is platform-scoped — use POST /admin/users/:userId/platform-role.`);
    }
    const org = await this.orgReadRepo.findOne({ where: { organizationId } });
    if (!org) throw new NotFoundException(`Organization not found: ${organizationId}`);

    const user = await this.userReadRepo.findOne({
      where: { userId: dto.userId },
    });
    if (!user) throw new NotFoundException(`User not found: ${dto.userId}`);

    const role = await this.roleReadRepo.findOne({
      where: { roleENUM: dto.roleENUM },
    });
    if (!role) throw new NotFoundException(`Role ${dto.roleENUM} not seeded.`);

    const dup = await this.membershipReadRepo.findOne({
      where: { userId: dto.userId, organizationId, isActive: true },
    });
    if (dup) throw new ConflictException(`User ${dto.userId} already has active membership in ${organizationId}.`);

    const saved = await this.membershipRepo.save(
      this.membershipRepo.create({
        userId: dto.userId,
        organizationId,
        roleId: role.roleId,
        isActive: true,
      }),
    );
    // PATTERN-EVENT: a membership grant changes the user's effective access in
    // this org; downstream consumers (audit log, cache invalidation) need it.
    // `actorUserId` attributes WHO made the grant in the platform audit trail
    // (svc-auth-rbac-7) — without it the audit row would fall back to the SYSTEM
    // sentinel and the grant would be unattributable.
    await this.events.sendMessage('membership.created', {
      roleMembershipId: saved.roleMembershipId,
      userId: saved.userId,
      organizationId,
      roleId: saved.roleId,
      actorUserId,
    });
    return saved;
  }

  async update(organizationId: string, roleMembershipId: string, dto: UpdateMembershipDTO): Promise<RoleMembership> {
    // PATTERN-ORGSCOPE: org-scope the lookup directly (predicate in the WHERE,
    // not a post-fetch code check) so a bare-PK match can't surface another
    // org's row.
    const m = await this.membershipReadRepo.findOne({
      where: { roleMembershipId, organizationId },
    });
    if (!m) {
      throw new NotFoundException(`Membership not found: ${roleMembershipId}`);
    }

    const patch: { roleId?: string; isActive?: boolean; deactivatedAt?: Date } = {};
    let roleChanged = false;
    if (dto.roleENUM !== undefined) {
      if (PLATFORM_ROLES.has(dto.roleENUM)) {
        throw new BadRequestException(`Role ${dto.roleENUM} is platform-scoped.`);
      }
      const role = await this.roleReadRepo.findOne({
        where: { roleENUM: dto.roleENUM },
      });
      if (!role) throw new NotFoundException(`Role ${dto.roleENUM} not seeded.`);
      patch.roleId = role.roleId;
      roleChanged = role.roleId !== m.roleId;
    }
    let deactivated = false;
    if (dto.isActive !== undefined) {
      patch.isActive = dto.isActive;
      if (!dto.isActive) {
        patch.deactivatedAt = new Date();
        deactivated = m.isActive; // only counts as a deactivation if it was active
      }
    }

    // PATTERN-ORGSCOPE: org-scope the write itself — a bare-PK update could
    // touch another org's row if the read-replica pre-check is stale/raced.
    await this.membershipRepo.update({ roleMembershipId, organizationId }, patch);

    // RBAC revocation (H1/W3/W14): a role change OR a deactivation alters the
    // target user's effective permissions. Bump their tokenVersion so existing
    // access tokens are rejected on the user's NEXT request (they re-derive
    // permissions via /auth/refresh_token rather than waiting out the access TTL).
    // Mirrors AdminUserService.revokePlatformRole's increment.
    if (roleChanged || deactivated) {
      await this.userRepo.increment({ userId: m.userId }, 'tokenVersion', 1);
    }

    const refreshed = await this.membershipReadRepo.findOne({
      where: { roleMembershipId, organizationId },
    });
    if (!refreshed) throw new NotFoundException(`Membership disappeared: ${roleMembershipId}`);
    // PATTERN-EVENT
    await this.events.sendMessage('membership.updated', {
      roleMembershipId: refreshed.roleMembershipId,
      userId: refreshed.userId,
      organizationId,
      roleId: refreshed.roleId,
      isActive: refreshed.isActive,
    });
    return refreshed;
  }

  async delete(organizationId: string, roleMembershipId: string): Promise<void> {
    // PATTERN-ORGSCOPE: org-scope the lookup directly so a bare-PK match can't
    // surface another org's row.
    const m = await this.membershipReadRepo.findOne({
      where: { roleMembershipId, organizationId },
    });
    if (!m) {
      throw new NotFoundException(`Membership not found: ${roleMembershipId}`);
    }
    // Soft-deactivate (the entity carries isActive + deactivatedAt) rather than a
    // hard DELETE: preserves the audit trail of who held what, and keeps the row
    // for downstream consumers — consistent with revokePlatformRole. The write is
    // org-scoped so a bare-PK update can't touch another org's row.
    await this.membershipRepo.update({ roleMembershipId, organizationId }, { isActive: false, deactivatedAt: new Date() });
    // RBAC revocation: removing a membership strips the user's access in this
    // org; bump tokenVersion so outstanding access tokens are rejected on the
    // next request. Only meaningful when the membership was still active.
    if (m.isActive) {
      await this.userRepo.increment({ userId: m.userId }, 'tokenVersion', 1);
    }
    // PATTERN-EVENT
    await this.events.sendMessage('membership.deleted', {
      roleMembershipId: m.roleMembershipId,
      userId: m.userId,
      organizationId,
      roleId: m.roleId,
    });
  }

  /**
   * Returns true if the user has an active membership in the given org.
   * Used by McpToolDispatcher to confirm org membership before serving MCP tool results.
   */
  async isMember(userId: string, organizationId: string): Promise<boolean> {
    const m = await this.membershipReadRepo.findOne({
      where: { userId, organizationId, isActive: true },
    });
    return m !== null;
  }
}
