import { ConflictException, ForbiddenException, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { Organization, Role, RoleENUM, RoleMembership, User } from '@kineticflux/shared-dto';
import { DataSource, EntityManager, IsNull } from 'typeorm';
import type { AuditActor } from '../../auth/helpers/auditActor.js';
import { PlatformAuditLogService } from '../../platform/services/platformAuditLog.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { confersVaultAuthority } from './membership.service.js';

/** A named first owner, and whether the person was a member before. */
export interface FirstOwner {
  membership: RoleMembership;
  wasMember: boolean;
}

/**
 * Names the first owner of an organization (ruling D12, svc-073-05).
 *
 * This is the one exception to SVC-SEC-002, which stops platform staff from
 * granting a role with vault authority: see MembershipService. Without it nobody
 * could ever administer a new organization. It stays narrow:
 *  - It works once, except in place of an administrator whose account a super
 *    admin closes (`appoint`, D43). A claim row per organization, unique and never removed, is
 *    written in the same transaction, so two requests at once cannot both win and
 *    staff cannot remove or demote an owner to name another.
 *  - The person must have an account now. A name kept for later would hand the
 *    organization to whoever gets an account under that address.
 *  - The person may not be platform staff, the one who names them included.
 */
@Injectable()
export class FirstOwnerService {
  constructor(
    @InjectDataSource()
    private readonly dataSource: DataSource,
    private readonly platformAuditLog: PlatformAuditLogService,
    private readonly events: KFEventEmitterV2,
  ) {}

  /** For an organization that exists already. */
  async name(organizationId: string, email: string, actor: AuditActor): Promise<RoleMembership> {
    const named = await this.dataSource.transaction((em) => this.nameIn(em, organizationId, email, actor));
    await this.announce(named, actor);
    return named.membership;
  }

  /** Inside the caller's transaction. Call `announce` once that has committed. */
  async nameIn(em: EntityManager, organizationId: string, email: string, actor: AuditActor): Promise<FirstOwner> {
    if (!(await em.existsBy(Organization, { organizationId }))) throw new NotFoundException(`Organization not found: ${organizationId}`);
    await this.claim(em, organizationId);
    const owner = await this.appoint(em, organizationId, email, actor);
    await this.platformAuditLog.auditPlatformAction(
      {
        actorUserId: actor.userId,
        actorRole: actor.role ?? 'SUPER_ADMIN', // what both routes require
        action: 'organization.first_owner.named',
        targetOrgId: organizationId,
        targetResourceType: 'role_membership',
        targetResourceId: owner.membership.roleMembershipId,
        metadata: { userId: owner.membership.userId },
      },
      em,
    );
    return owner;
  }

  /** For the first account of an installation, which runs it as well: see FirstAccountService. Only there may staff own an organization. */
  async ownNewInstallation(em: EntityManager, organizationId: string, userId: string): Promise<void> {
    await this.claim(em, organizationId);
    const owner = await em.findOneByOrFail(Role, { roleENUM: RoleENUM.OWNER });
    await em.save(RoleMembership, em.create(RoleMembership, { organizationId, userId, roleId: owner.roleId, isActive: true }));
  }

  /** Without the claim and the audit entry: the caller must know why this organization may get an owner from staff, and record it. */
  async appoint(em: EntityManager, organizationId: string, email: string, actor: AuditActor): Promise<FirstOwner> {
    const user = await this.eligible(em, organizationId, email, actor);
    const owner = await em.findOneByOrFail(Role, { roleENUM: RoleENUM.OWNER });

    const current = await em.findOneBy(RoleMembership, { organizationId, userId: user.userId, isActive: true });
    const membership = await em.save(RoleMembership, { ...current, organizationId, userId: user.userId, roleId: owner.roleId, isActive: true });
    // As in MembershipService.update: tokens that carry the old role stop working.
    if (current) await em.increment(User, { userId: user.userId }, 'tokenVersion', 1);
    return { membership, wasMember: current !== null };
  }

  async announce({ membership, wasMember }: FirstOwner, actor: AuditActor): Promise<void> {
    const { roleMembershipId, userId, organizationId, roleId, isActive } = membership;
    if (wasMember) await this.events.sendMessage('membership.updated', { roleMembershipId, userId, organizationId, roleId, isActive, actorUserId: actor.userId });
    else await this.events.sendMessage('membership.created', { roleMembershipId, userId, organizationId, roleId, actorUserId: actor.userId });
  }

  private async claim(em: EntityManager, organizationId: string): Promise<void> {
    // A second request waits here for the first to commit or roll back.
    const claimed: unknown[] = await em.query(`INSERT INTO "organization_first_owner_claims" ("organizationId") VALUES ($1) ON CONFLICT DO NOTHING RETURNING "organizationId"`, [organizationId]);
    // Rows that something other than this service wrote, such as a seed.
    const memberships = await em.find(RoleMembership, { where: { organizationId }, relations: { role: { rolePermissions: { permission: true } } } });
    if (claimed.length === 0 || memberships.some((m) => confersVaultAuthority(m.role))) {
      throw new ConflictException({
        code: 'FIRST_OWNER_ALREADY_NAMED',
        message: 'This organization has, or once had, an owner or admin. Only an owner or admin of the organization can add another.',
      });
    }
  }

  /** A refusal names the organization, because a request can name owners for several. */
  private async eligible(em: EntityManager, organizationId: string, email: string, actor: AuditActor): Promise<User> {
    // Locked, so that the account cannot be closed at the same moment.
    const user = await em.createQueryBuilder(User, 'u').setLock('for_no_key_update').where('LOWER(u.emailOrUserName) = LOWER(:email)', { email }).getOne();
    if (!user?.isAccountActive) {
      throw new UnprocessableEntityException({ code: 'FIRST_OWNER_NO_ACCOUNT', organizationId, message: 'No active account has this email address. Create the account first, then name its holder as the owner.' });
    }
    if (user.mustChangePassword) {
      // From before accounts were created with a link (D35): staff chose this password and may still know it.
      throw new UnprocessableEntityException({ code: 'FIRST_OWNER_HAS_STAFF_PASSWORD', organizationId, message: 'This account still has a password that platform staff chose. Send its holder a link to set their own first.' });
    }
    if (user.userId === actor.userId || (await em.existsBy(RoleMembership, { userId: user.userId, organizationId: IsNull(), isActive: true }))) {
      throw new ForbiddenException({ code: 'FIRST_OWNER_IS_STAFF', organizationId, message: 'Platform staff cannot own an organization, because its owner controls the vault keys (SVC-SEC-002). Name somebody from the organization.' });
    }
    return user;
  }
}
