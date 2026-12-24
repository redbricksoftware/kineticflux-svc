import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { CreateMembershipDTO, Organization, PermissionENUM, Role, RoleENUM, RoleMembership, UpdateMembershipDTO, User } from '@kineticflux/shared-dto';
import { OAuthAuthorizationCode } from '@kineticflux/shared-dto/oauth/oauthAuthorizationCode.entity';
import { OAuthConsentGrant } from '@kineticflux/shared-dto/oauth/oauthConsentGrant.entity';
import { OAuthRefreshToken } from '@kineticflux/shared-dto/oauth/oauthRefreshToken.entity';
import { EntityManager, IsNull, QueryFailedError, Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { keepAnAdministrator } from '../../auth/helpers/keepAnAdministrator.js';
import { StringUtil } from '../../utils/string.util.js';
import type { ListMembershipsQueryDTO } from '../dto/listMemberships.dto.js';
import { PLATFORM_EXCLUDED_PERMISSIONS } from '../../auth/services/platformExcludedPermissions.js';

/**
 * Turns a violation of the active-membership unique index into a 409. Removed
 * memberships are outside the index, so it fires only when the user already holds
 * this role actively: a concurrent add, or reactivating an old row next to a newer one.
 */
function rethrowDuplicateAsConflict(err: unknown): never {
  const pg = err as { code?: string; constraint?: string };
  if (err instanceof QueryFailedError && pg.code === '23505' && pg.constraint === 'UQ_role_memberships_active_user_role_org') {
    throw new ConflictException('User already has an active membership with this role in this organization.');
  }
  throw err;
}

const ONLY_AN_OWNER = 'only_an_owner_manages_owners';
const PLATFORM_ROLES: ReadonlySet<RoleENUM> = new Set([RoleENUM.PLATFORM_ADMIN, RoleENUM.SUPER_ADMIN]);

/**
 * SVC-SEC-002 — vault crypto-AUTHORITY permissions that a caller whose
 * MEMBERSHIP_MANAGE is PLATFORM-derived (a null-org membership that the
 * permission-evaluator applies to EVERY org) must never confer on anyone,
 * cross-org, through a role grant.
 *
 * Derived from the single source of truth `PLATFORM_EXCLUDED_PERMISSIONS`
 * (auth/services/platformExcludedPermissions.ts) MINUS the read-only
 * `VIEW_ORG_VAULT_STATUS`, which the RBAC seed deliberately grants to the
 * baseline MEMBER role (rbacSeed GRANT_MATRIX line 314). Gating teammate
 * assignment on a read-only status permission would over-block ordinary
 * MEMBER/VIEWER/OPERATOR grants — the escalation SVC-SEC-002 closes is the
 * acquisition of MANAGE_ORG_VAULT (full key-management authority), not vault
 * status visibility. Any NEW crypto-AUTHORITY permission added to
 * PLATFORM_EXCLUDED_PERMISSIONS automatically joins this block set (only the one
 * documented read-only carve-out is excluded), so the guard stays in lockstep
 * with the vault-isolation invariant rather than hardcoding {ADMIN, OWNER}.
 * See docs/superpowers/specs/2026-05-08-vault-per-org-cryptographic-isolation-design.md §11.4.
 */
const PLATFORM_DERIVED_FORBIDDEN_PERMISSIONS: ReadonlySet<PermissionENUM> = new Set([...PLATFORM_EXCLUDED_PERMISSIONS].filter((p) => p !== PermissionENUM.VIEW_ORG_VAULT_STATUS));

/**
 * The set of `PermissionENUM`s a role's seeded grants confer, read from the
 * eager-loaded `role.rolePermissions[].permission` relation. Pure — derives the
 * role→permission intersection from the DB seed output (the true source of
 * truth) rather than a hardcoded role literal, so it tracks any future role or
 * grant change.
 */
function rolePermissionEnums(role: Role | null | undefined): Set<PermissionENUM> {
  const out = new Set<PermissionENUM>();
  for (const rp of role?.rolePermissions ?? []) {
    const pe = rp?.permission?.permissionENUM;
    if (pe) out.add(pe);
  }
  return out;
}

/** Whether a role is one that platform staff may not grant (SVC-SEC-002). */
export function confersVaultAuthority(role: Role): boolean {
  return [...rolePermissionEnums(role)].some((p) => PLATFORM_DERIVED_FORBIDDEN_PERMISSIONS.has(p));
}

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

/** The same envelope as `GET /admin/users`. */
export interface OrgMembershipPage {
  items: OrgMembershipResponse[];
  total: number;
  page: number;
  pageSize: number;
}

const DEFAULT_MEMBERSHIP_PAGE_SIZE = 20;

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
  private readonly logger = new Logger(MembershipService.name);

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

  /** One page of the members, active ones first, and how many match in all. */
  async list(organizationId: string, query: ListMembershipsQueryDTO = {}): Promise<OrgMembershipPage> {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? DEFAULT_MEMBERSHIP_PAGE_SIZE;
    const qb = this.membershipReadRepo.createQueryBuilder('m').innerJoinAndSelect('m.user', 'u').innerJoinAndSelect('m.role', 'r').where('m.organizationId = :organizationId', { organizationId });
    if (query.role) qb.andWhere('r.roleENUM = :role', { role: query.role });
    if (query.search) {
      const search = `%${StringUtil.escapeLikeWildcards(query.search.toLowerCase())}%`;
      qb.andWhere("(LOWER(u.name) LIKE :search ESCAPE '\\' OR LOWER(u.emailOrUserName) LIKE :search ESCAPE '\\')", { search });
    }
    // The id makes the order total, so that no member is on two pages or on none.
    qb.orderBy('m.isActive', 'DESC').addOrderBy('u.name', 'ASC').addOrderBy('m.roleMembershipId', 'ASC');
    qb.skip((page - 1) * pageSize).take(pageSize);
    const [rows, total] = await qb.getManyAndCount();
    return { items: rows.map(toMembershipResponse), total, page, pageSize };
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
   *
   * Here, in `update` and in `delete`: `actorUserId` is who is recorded, `actingUserId`
   * whose rights count. During impersonation that is the target (svc-1003-02).
   */
  async create(organizationId: string, dto: CreateMembershipDTO, actorUserId: string, actingUserId: string): Promise<RoleMembership> {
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
      // Eager-load the role's seeded grants so the SVC-SEC-002 guard can decide
      // whether this role confers vault crypto-authority.
      relations: { rolePermissions: { permission: true } },
    });
    if (!role) throw new NotFoundException(`Role ${dto.roleENUM} not seeded.`);

    // SVC-SEC-002: a PLATFORM-derived MEMBERSHIP_MANAGE holder may not grant a
    // vault-authority role cross-org (throws Forbidden + audits). No-op for
    // MEMBER/VIEWER/OPERATOR and for genuine org ADMIN/OWNER of this org.
    await this.assertMayGrantPrivilegedRole(organizationId, actorUserId, actingUserId, role, user.userId, 'create', null);

    const dup = await this.membershipReadRepo.findOne({
      where: { userId: dto.userId, organizationId, isActive: true },
    });
    if (dup) throw new ConflictException(`User ${dto.userId} already has active membership in ${organizationId}.`);

    const saved = await this.membershipRepo
      .save(
        this.membershipRepo.create({
          userId: dto.userId,
          organizationId,
          roleId: role.roleId,
          isActive: true,
        }),
      )
      .catch(rethrowDuplicateAsConflict);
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

  async update(organizationId: string, roleMembershipId: string, dto: UpdateMembershipDTO, actorUserId: string, actingUserId: string): Promise<RoleMembership> {
    // The DTO's @IsOptional also lets an explicit null through.
    if (dto.roleENUM === null || dto.isActive === null) {
      throw new BadRequestException('roleENUM and isActive cannot be null. Leave out the one that does not change.');
    }
    // PATTERN-ORGSCOPE: org-scope the lookup directly (predicate in the WHERE,
    // not a post-fetch code check) so a bare-PK match can't surface another
    // org's row.
    const m = await this.membershipReadRepo.findOne({
      where: { roleMembershipId, organizationId },
    });
    if (!m) {
      throw new NotFoundException(`Membership not found: ${roleMembershipId}`);
    }

    const patch: { roleId?: string; isActive?: boolean; deactivatedAt?: Date | (() => string) } = {};
    let roleChanged = false;
    if (dto.roleENUM !== undefined) {
      if (PLATFORM_ROLES.has(dto.roleENUM)) {
        throw new BadRequestException(`Role ${dto.roleENUM} is platform-scoped.`);
      }
      const role = await this.roleReadRepo.findOne({
        where: { roleENUM: dto.roleENUM },
        // Eager-load grants for the SVC-SEC-002 guard (see create()).
        relations: { rolePermissions: { permission: true } },
      });
      if (!role) throw new NotFoundException(`Role ${dto.roleENUM} not seeded.`);
      // SVC-SEC-002: same platform-derived cross-org vault-role block as create().
      // The membership's `userId` is the grantee whose role is being changed.
      await this.assertMayGrantPrivilegedRole(organizationId, actorUserId, actingUserId, role, m.userId, 'update', roleMembershipId);
      patch.roleId = role.roleId;
      roleChanged = role.roleId !== m.roleId;
    } else if (dto.isActive === true) {
      // Reactivating a removed membership gives its role back, so it is a grant and
      // the SVC-SEC-002 guard applies to the role the row holds. Read that role from
      // the primary, and do not skip the guard when the replica row looks active:
      // a lagging replica must not decide this.
      const current = await this.membershipRepo.findOne({
        where: { roleMembershipId, organizationId },
        relations: { role: { rolePermissions: { permission: true } } },
      });
      if (!current) throw new NotFoundException(`Membership not found: ${roleMembershipId}`);
      await this.assertMayGrantPrivilegedRole(organizationId, actorUserId, actingUserId, current.role, current.userId, 'update', roleMembershipId);
    }
    let deactivated = false;
    if (dto.isActive !== undefined) {
      patch.isActive = dto.isActive;
      patch.deactivatedAt = dto.isActive ? () => 'NULL' : new Date();
      if (!dto.isActive) {
        deactivated = m.isActive; // only counts as a deactivation if it was active
      }
    }

    // PATTERN-ORGSCOPE: org-scope the write itself — a bare-PK update could
    // touch another org's row if the read-replica pre-check is stale/raced.
    //
    // RBAC revocation (H1/W3/W14): a role change OR a deactivation alters the
    // target user's effective permissions. Bump their tokenVersion so existing
    // access tokens are rejected on the user's NEXT request (they re-derive
    // permissions via /auth/refresh_token rather than waiting out the access TTL).
    // Mirrors AdminUserService.revokePlatformRole's increment.
    await this.userRepo.manager.transaction((em) =>
      keepAnAdministrator(em, m.userId, organizationId, async () => {
        await this.assertMayChangeMembership(em, organizationId, actorUserId, actingUserId, roleMembershipId, 'update');
        await em.update(RoleMembership, { roleMembershipId, organizationId }, patch).catch(rethrowDuplicateAsConflict);
        if (roleChanged || deactivated) await em.increment(User, { userId: m.userId }, 'tokenVersion', 1);
        if (deactivated) {
          await em.update(OAuthConsentGrant, { userId: m.userId, organizationId, revokedAt: IsNull() }, { revokedAt: () => 'now()' });
          await em.delete(OAuthRefreshToken, { userId: m.userId, organizationId });
          await em.delete(OAuthAuthorizationCode, { userId: m.userId, organizationId });
        }
      }),
    );

    // From the primary: the event says which role the person has now.
    const refreshed = await this.membershipRepo.findOne({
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
      actorUserId,
    });
    return refreshed;
  }

  /**
   * SVC-SEC-002 privilege-escalation guard.
   *
   * A null-org (platform) membership satisfies `@RequirePermissions(MEMBERSHIP_MANAGE)`
   * for EVERY org (permission-evaluator: `entry.organizationId === null` applies
   * everywhere), so a PLATFORM_ADMIN/SUPER_ADMIN — both deliberately excluded
   * from MANAGE_ORG_VAULT (PLATFORM_EXCLUDED_PERMISSIONS) — reaches this service
   * for any org. Without this guard they could self-grant (or grant a colluding
   * account) org ADMIN/OWNER cross-org and materialise a REAL org-scoped
   * MANAGE_ORG_VAULT grant that the evaluator's wildcard-exempt filter does NOT
   * strip (it only suppresses the SUPER_ADMIN wildcard short-circuit), defeating
   * the vault cryptographic-isolation exclusion. A materialised self-granted org
   * ADMIN is indistinguishable from a legitimately-granted one, so the block can
   * ONLY live at the membership layer.
   *
   * Decision:
   *  - The target role's `rolePermissions` relation loads EMPTY/absent (zero
   *    permissions total, not merely zero forbidden ones) → REJECT, fail CLOSED.
   *    Every seeded role carries >= 1 permission (e.g. ORGANIZATION_READ), so an
   *    empty relation is a load failure / seeding-race anomaly, never a
   *    legitimate "this role has no permissions" state. Treating it as "no
   *    forbidden perms found, so allow" would let the guard silently pass
   *    through whenever the eager-load didn't come back — the exact
   *    defense-in-depth gap this branch closes (review SVC-SEC-002 item #5).
   *  - The caller holds GENUINE org-scoped MEMBERSHIP_MANAGE of THIS org (a real
   *    ADMIN/OWNER adding a teammate) → allow what they hold themselves, and the
   *    OWNER role only if they are an OWNER (svc-073-04): an ADMIN who could make
   *    themselves OWNER could delete the organization.
   *  - The target role confers NO vault authority (MEMBER/VIEWER/OPERATOR) → allow.
   *  - Otherwise (authority is platform-derived only) → REJECT loudly with a
   *    Forbidden (never a silent no-op) and emit a privileged-security audit row.
   */
  private async assertMayGrantPrivilegedRole(organizationId: string, actorUserId: string, actingUserId: string, role: Role, targetUserId: string, operation: 'create' | 'update', roleMembershipId: string | null): Promise<void> {
    const allConferred = rolePermissionEnums(role);
    if (allConferred.size === 0) {
      // Fail CLOSED: cannot verify what this role confers, so we cannot verify it
      // does NOT confer vault authority. Reject unconditionally — do not fall
      // through to the genuine-org-admin check below, since that check itself
      // trusts a `rolePermissions` relation that may be equally unreliable here.
      await this.emitGrantBlocked(organizationId, actorUserId, targetUserId, role.roleENUM ?? null, operation, [], roleMembershipId, 'empty_role_permissions_relation');
      throw new ForbiddenException(`Role ${role.roleENUM ?? role.roleId} loaded with an empty or absent rolePermissions relation — cannot verify role permissions, so the grant is rejected (SVC-SEC-002 fail-closed).`);
    }

    const conferredForbidden = [...allConferred].filter((p) => PLATFORM_DERIVED_FORBIDDEN_PERMISSIONS.has(p));
    // The session of an impersonation ends; a role that staff gave themselves or each other in it would stay.
    // As in firstOwner.service.ts: platform staff do not get the vault keys of an organization.
    if (actingUserId !== actorUserId && conferredForbidden.length > 0 && (targetUserId === actorUserId || (await this.isPlatformStaff(targetUserId)))) {
      await this.emitGrantBlocked(organizationId, actorUserId, targetUserId, role.roleENUM ?? null, operation, conferredForbidden, roleMembershipId, 'staff_account_during_impersonation');
      throw new ForbiddenException(`You cannot give platform staff the role ${role.roleENUM ?? role.name} while you act as somebody else.`);
    }

    const actor = await this.authorityIn(this.userRepo.manager, actingUserId, organizationId);
    if (actor.permissions.has(PermissionENUM.MEMBERSHIP_MANAGE)) {
      const beyond = [...allConferred].filter((p) => !actor.permissions.has(p));
      if (beyond.length === 0 && (role.roleENUM !== RoleENUM.OWNER || actor.isOwner)) return;
      await this.emitGrantBlocked(organizationId, actorUserId, targetUserId, role.roleENUM ?? null, operation, beyond, roleMembershipId, beyond.length > 0 ? 'beyond_own_permissions' : ONLY_AN_OWNER);
      throw new ForbiddenException(role.roleENUM === RoleENUM.OWNER ? 'Only an owner of the organization can make somebody an owner.' : `You cannot give somebody the role ${role.roleENUM ?? role.name}, because it allows more than your own role.`);
    }

    if (conferredForbidden.length === 0) return; // non-vault role — always assignable.

    // Platform-derived caller attempting a cross-org vault-authority grant.
    await this.emitGrantBlocked(organizationId, actorUserId, targetUserId, role.roleENUM ?? null, operation, conferredForbidden, roleMembershipId);
    throw new ForbiddenException(
      `Role ${role.roleENUM ?? role.roleId} confers organization vault-key authority (${conferredForbidden.join(', ')}) and cannot be granted by a platform-derived membership manager in another organization (SVC-SEC-002). ` +
        `Platform operators must use time-boxed, audited PLATFORM_IMPERSONATE for cross-org work.`,
    );
  }

  /**
   * What the user's active memberships of THIS org confer. A null-org platform
   * membership is left out, so platform-derived authority is NOT treated as genuine
   * org authority (the whole point of SVC-SEC-002). Read from the primary: a lagging
   * replica must not decide this.
   */
  private async authorityIn(em: EntityManager, userId: string, organizationId: string): Promise<{ isOwner: boolean; permissions: Set<PermissionENUM> }> {
    const memberships = await em.find(RoleMembership, {
      where: { userId, organizationId, isActive: true },
      relations: { role: { rolePermissions: { permission: true } } },
    });
    return {
      isOwner: memberships.some((m) => m.role?.roleENUM === RoleENUM.OWNER),
      permissions: new Set(memberships.flatMap((m) => [...rolePermissionEnums(m.role)])),
    };
  }

  /** From the primary, like `authorityIn`. */
  private async isPlatformStaff(userId: string): Promise<boolean> {
    return (await this.userRepo.manager.findOne(RoleMembership, { where: { userId, organizationId: IsNull(), isActive: true } })) !== null;
  }

  /**
   * Only an OWNER changes or removes the membership of an OWNER (svc-073-04). Call it
   * inside `keepAnAdministrator`, whose lock on the member keeps the role as it is read.
   */
  private async assertMayChangeMembership(em: EntityManager, organizationId: string, actorUserId: string, actingUserId: string, roleMembershipId: string, operation: 'update' | 'delete'): Promise<void> {
    const held = await em.findOne(RoleMembership, { where: { roleMembershipId, organizationId, isActive: true }, relations: { role: true } });
    if (held?.role?.roleENUM !== RoleENUM.OWNER || (await this.authorityIn(em, actingUserId, organizationId)).isOwner) return;
    await this.emitGrantBlocked(organizationId, actorUserId, held.userId, RoleENUM.OWNER, operation, [], roleMembershipId, ONLY_AN_OWNER);
    throw new ForbiddenException('Only an owner of the organization can change or remove an owner.');
  }

  /**
   * Emit the `membership.grant_blocked` privileged-security event so
   * MutationAuditConsumer writes a PlatformAuditLog row (WS-4a audit shape).
   * Best-effort: an audit failure must never suppress the Forbidden block.
   */
  private async emitGrantBlocked(
    organizationId: string,
    actorUserId: string,
    targetUserId: string,
    attemptedRoleENUM: RoleENUM | null,
    operation: 'create' | 'update' | 'delete',
    blockedPermissions: PermissionENUM[],
    roleMembershipId: string | null,
    reason: string = 'platform_derived_cross_org_vault_role',
  ): Promise<void> {
    try {
      await this.events.sendMessage('membership.grant_blocked', {
        organizationId,
        actorUserId,
        targetUserId,
        attemptedRoleENUM,
        operation,
        blockedPermissions,
        roleMembershipId,
        reason,
      });
    } catch (err) {
      // Swallow — the ForbiddenException is the security-critical outcome; a lost
      // audit row must not turn the block into a throw-before-emit no-op. Still
      // log so the lost audit row is visible to an operator (review SVC-SEC-002
      // minor nit — a silent catch{} hid this from every log aggregator).
      this.logger.warn(
        `membership.grant_blocked audit emit failed (audit row lost): organizationId=${organizationId} actorUserId=${actorUserId} targetUserId=${targetUserId} operation=${operation} reason=${reason} err=${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async delete(organizationId: string, roleMembershipId: string, actorUserId: string, actingUserId: string): Promise<void> {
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
    // RBAC revocation: removing a membership strips the user's access in this
    // org; bump tokenVersion so outstanding access tokens are rejected on the
    // next request. Only meaningful when the membership was still active.
    await this.userRepo.manager.transaction((em) =>
      keepAnAdministrator(em, m.userId, organizationId, async () => {
        await this.assertMayChangeMembership(em, organizationId, actorUserId, actingUserId, roleMembershipId, 'delete');
        await em.update(RoleMembership, { roleMembershipId, organizationId }, { isActive: false, deactivatedAt: new Date() });
        if (m.isActive) {
          await em.increment(User, { userId: m.userId }, 'tokenVersion', 1);
          await em.update(OAuthConsentGrant, { userId: m.userId, organizationId, revokedAt: IsNull() }, { revokedAt: () => 'now()' });
          await em.delete(OAuthRefreshToken, { userId: m.userId, organizationId });
          await em.delete(OAuthAuthorizationCode, { userId: m.userId, organizationId });
        }
      }),
    );
    // PATTERN-EVENT
    await this.events.sendMessage('membership.deleted', {
      roleMembershipId: m.roleMembershipId,
      userId: m.userId,
      organizationId,
      roleId: m.roleId,
      actorUserId,
    });
  }

  /**
   * Returns true if the user has an active membership in the given org.
   * Used by McpToolDispatcher to confirm org membership before serving MCP tool results.
   */
  async isMember(userId: string, organizationId: string): Promise<boolean> {
    // Read from the primary (writer) connection so membership revocations apply immediately.
    const m = await this.membershipRepo.findOne({
      where: { userId, organizationId, isActive: true },
    });
    return m !== null;
  }
}
