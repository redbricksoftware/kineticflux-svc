import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { AdminUserMembershipDTO, AdminUserSummaryDTO, ListUsersQueryDTO, ListUsersResponseDTO, RefreshTokenSession, Role, RoleENUM, RoleMembership, UpdateUserDTO, User, UserSummaryDTO } from '@kineticflux/shared-dto';
import { DataSource, IsNull, Repository } from 'typeorm';
import { rejectNulls } from '../../shared/rejectNulls.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { newPasswordLinkCode, type PasswordLinkCode, passwordLinkUrl } from '../utils/passwordLink.util.js';
import { MailService } from '../../mail/mail.service.js';
import type { AccountDetailDTO, CreateAccountDTO, CreatedAccountDTO, SetPasswordLinkResultDTO } from '../dto/createAccount.dto.js';
import { WEB_BASE_URL_INJECT } from './auth.service.js';
import { StringUtil } from '../../utils/string.util.js';
import { assertAnotherSuperAdmin, assertMayClosePlatformAccount, assertMayReopenPlatformAccount, closeAccount } from '../helpers/closePlatformAccount.js';
import { endPendingLinks } from '../helpers/pendingPasswordLinks.js';
import { keepAnAdministrator } from '../helpers/keepAnAdministrator.js';
import { auditActorFields, type AuditActor } from '../helpers/auditActor.js';

/** Narrow an unknown thrown value to a Postgres unique-violation (SQLSTATE 23505). */
function isPgUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === '23505';
}

const PLATFORM_ROLES: ReadonlySet<RoleENUM> = new Set([RoleENUM.PLATFORM_ADMIN, RoleENUM.SUPER_ADMIN]);
/** Long enough for a weekend. A person who comes later asks for a reset, which works without a password. */
const SET_PASSWORD_LINK_TTL_MS = 72 * 60 * 60 * 1000;
const DEFAULT_PAGE_SIZE = 20;
const PLATFORM_ROLE_VALUES = [RoleENUM.PLATFORM_ADMIN, RoleENUM.SUPER_ADMIN] as const;

/**
 * Reduce a user's memberships down to the highest-tier platform role grant.
 * SUPER_ADMIN wins over PLATFORM_ADMIN when both are held; org-scoped and
 * inactive memberships are ignored.
 */
function pickPlatformRole(memberships: AdminUserMembershipDTO[]): RoleENUM | null {
  let out: RoleENUM | null = null;
  for (const m of memberships) {
    if (m.organizationId !== null || !m.isActive) continue;
    if (m.roleENUM === RoleENUM.SUPER_ADMIN) return RoleENUM.SUPER_ADMIN;
    if (m.roleENUM === RoleENUM.PLATFORM_ADMIN) out = RoleENUM.PLATFORM_ADMIN;
  }
  return out;
}

/** Not one that staff chose, as was usual before D35. */
function hasOwnPassword(u: User): boolean {
  return Boolean(u.hashedPassword) && !u.mustChangePassword;
}

function toAdminSummary(u: User, platformRole: RoleENUM | null): AdminUserSummaryDTO {
  return {
    userId: u.userId,
    emailOrUserName: u.emailOrUserName,
    name: u.name,
    isAccountActive: u.isAccountActive,
    preferredLanguage: u.preferredLanguage ?? undefined,
    preferredTheme: u.preferredTheme ?? undefined,
    createdAt: (u.standardFields?.createdDate ?? new Date(0)).toISOString(),
    platformRole,
  };
}

/**
 * Map a User entity to its safe summary projection. Drops `hashedPassword`,
 * `verificationCode`, `tokenVersion`, OAuth provider IDs, and other
 * internal/sensitive fields. Use whenever a User leaves the controller layer.
 */
function toUserSummary(u: User): UserSummaryDTO {
  return {
    userId: u.userId,
    emailOrUserName: u.emailOrUserName,
    name: u.name,
    preferredLanguage: u.preferredLanguage ?? undefined,
    preferredTheme: u.preferredTheme ?? undefined,
    isAccountActive: u.isAccountActive,
    mustChangePassword: u.mustChangePassword,
  };
}

@Injectable()
export class AdminUserService {
  private readonly logger = new Logger(AdminUserService.name);

  constructor(
    @InjectRepository(User) private readonly userRepo: Repository<User>,
    @InjectRepository(User, 'read')
    private readonly userReadRepo: Repository<User>,
    @InjectRepository(Role, 'read')
    private readonly roleReadRepo: Repository<Role>,
    @InjectRepository(RoleMembership)
    private readonly membershipRepo: Repository<RoleMembership>,
    @InjectRepository(RoleMembership, 'read')
    private readonly membershipReadRepo: Repository<RoleMembership>,
    @InjectDataSource()
    private readonly dataSource: DataSource,
    private readonly events: KFEventEmitterV2,
    private readonly mailer: MailService,
    @Inject(WEB_BASE_URL_INJECT) private readonly webBaseUrl: string,
  ) {}

  async list(query: ListUsersQueryDTO = {}): Promise<ListUsersResponseDTO> {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? DEFAULT_PAGE_SIZE;

    const qb = this.userReadRepo.createQueryBuilder('u');

    if (query.search) {
      // svc-08-F2: escape LIKE wildcards (%/_/\) so user-supplied characters
      // are treated as literals, not metacharacters. ESCAPE '\' is required.
      const escaped = StringUtil.escapeLikeWildcards(query.search.toLowerCase());
      qb.andWhere("(LOWER(u.name) LIKE :q ESCAPE '\\' OR LOWER(u.emailOrUserName) LIKE :q ESCAPE '\\')", {
        q: `%${escaped}%`,
      });
    }

    if (query.status === 'active') qb.andWhere('u.isAccountActive = true');
    if (query.status === 'inactive') qb.andWhere('u.isAccountActive = false');

    if (query.platformRole) {
      // Subquery: userIds that have an active platform-level membership for the
      // given role (or any platform role, when filter is NONE).
      const subAlias = 'rm';
      const platformSub = this.membershipReadRepo.createQueryBuilder(subAlias).select(`${subAlias}.userId`).innerJoin(Role, 'r', `r.roleId = ${subAlias}.roleId`).where(`${subAlias}.organizationId IS NULL`).andWhere(`${subAlias}.isActive = true`);

      if (query.platformRole === 'NONE') {
        platformSub.andWhere('r.roleENUM IN (:...platformRoles)', { platformRoles: PLATFORM_ROLE_VALUES });
        qb.andWhere(`u.userId NOT IN (${platformSub.getQuery()})`).setParameters(platformSub.getParameters());
      } else {
        platformSub.andWhere('r.roleENUM = :platformRole', { platformRole: query.platformRole });
        qb.andWhere(`u.userId IN (${platformSub.getQuery()})`).setParameters(platformSub.getParameters());
      }
    }

    qb.orderBy('u.standardFields.createdDate', 'DESC').addOrderBy('u.userId', 'ASC');
    qb.skip((page - 1) * pageSize).take(pageSize);

    const [rows, total] = await qb.getManyAndCount();
    const platformRoles = await this.fetchPlatformRoles(rows.map((r) => r.userId));

    return {
      items: rows.map((u) => toAdminSummary(u, platformRoles.get(u.userId) ?? null)),
      total,
      page,
      pageSize,
    };
  }

  /**
   * Fetch active platform-level role grants for a set of users. SUPER_ADMIN
   * wins over PLATFORM_ADMIN when a user holds both, since SUPER_ADMIN is the
   * higher tier.
   */
  private async fetchPlatformRoles(userIds: string[]): Promise<Map<string, RoleENUM>> {
    if (userIds.length === 0) return new Map();
    const rows = await this.membershipReadRepo
      .createQueryBuilder('rm')
      .innerJoin(Role, 'r', 'r.roleId = rm.roleId')
      .select('rm.userId', 'userId')
      .addSelect('r.roleENUM', 'roleENUM')
      .where('rm.userId IN (:...userIds)', { userIds })
      .andWhere('rm.organizationId IS NULL')
      .andWhere('rm.isActive = true')
      .andWhere('r.roleENUM IN (:...platformRoles)', { platformRoles: PLATFORM_ROLE_VALUES })
      .getRawMany<{ userId: string; roleENUM: RoleENUM }>();

    const out = new Map<string, RoleENUM>();
    for (const r of rows) {
      const existing = out.get(r.userId);
      if (!existing || r.roleENUM === RoleENUM.SUPER_ADMIN) out.set(r.userId, r.roleENUM);
    }
    return out;
  }

  async get(userId: string): Promise<AccountDetailDTO> {
    const row = await this.userReadRepo.findOne({ where: { userId } });
    if (!row) throw new NotFoundException(`User not found: ${userId}`);
    const memberships = await this.fetchUserMemberships(userId);
    const platformRole = pickPlatformRole(memberships);
    return {
      ...toAdminSummary(row, platformRole),
      memberships,
      hasOwnPassword: hasOwnPassword(row),
    };
  }

  /**
   * Cross-org by design: admin user detail surfaces every membership the user
   * holds across every org plus platform-level grants. The `@cross-org:`
   * marker opts this query out of the MissingOrgFilter guard.
   */
  private async fetchUserMemberships(userId: string): Promise<AdminUserMembershipDTO[]> {
    const rows = await this.membershipReadRepo
      .createQueryBuilder('rm')
      .innerJoin(Role, 'r', 'r.roleId = rm.roleId')
      .select('rm.roleMembershipId', 'roleMembershipId')
      .addSelect('r.roleENUM', 'roleENUM')
      .addSelect('rm.organizationId', 'organizationId')
      .addSelect('rm.isActive', 'isActive')
      .addSelect('rm.createdDate', 'createdDate')
      .where('rm.userId = :userId', { userId })
      .comment('@cross-org: admin user detail membership list across all orgs')
      .getRawMany<{ roleMembershipId: string; roleENUM: RoleENUM; organizationId: string | null; isActive: boolean; createdDate: Date | null }>();

    return rows.map((r) => ({
      roleMembershipId: r.roleMembershipId,
      roleENUM: r.roleENUM,
      organizationId: r.organizationId ?? null,
      isActive: r.isActive,
      createdAt: (r.createdDate ?? new Date(0)).toISOString(),
    }));
  }

  async create(dto: CreateAccountDTO, actor?: AuditActor): Promise<CreatedAccountDTO> {
    // Case-insensitive duplicate check (H3): catch Jane@acme.com vs jane@acme.com
    // at the precheck (friendly 409) rather than only at the functional unique
    // index on INSERT. Matches LOWER(emailOrUserName) → uses UQ_users_emailOrUserName.
    const existing = await this.userReadRepo.createQueryBuilder('u').where('LOWER(u.emailOrUserName) = LOWER(:email)', { email: dto.emailOrUserName }).getOne();
    if (existing) throw new ConflictException(`User with email ${dto.emailOrUserName} already exists.`);

    const code = await newPasswordLinkCode(SET_PASSWORD_LINK_TTL_MS);
    const saved = await this.userRepo.save(this.userRepo.create({ emailOrUserName: dto.emailOrUserName, name: dto.name, userVerified: false, isAccountActive: true, tokenVersion: 0, mustChangePassword: false, ...code.stored })).catch((err: unknown) => {
      // A second request at the same moment, or a replica that did not have the row yet.
      throw isPgUniqueViolation(err) ? new ConflictException(`User with email ${dto.emailOrUserName} already exists.`) : err;
    });
    // SECURITY/AUDIT (audit M4): admin user mutations must emit domain events so
    // the platform audit log and downstream consumers see who/what changed.
    this.events.emit('user.created', { userId: saved.userId, emailOrUserName: saved.emailOrUserName, mustChangePassword: false, ...auditActorFields(actor) });
    return { ...toUserSummary(saved), ...(await this.mailSetPasswordLink(saved, code)) };
  }

  /**
   * Send the link again, for a person who has no password of their own yet. The
   * earlier link stops working, and so does a password from before D35, which
   * staff chose and may still know, with every session that it opened.
   */
  async sendSetPasswordLink(userId: string, actor?: AuditActor): Promise<SetPasswordLinkResultDTO> {
    const code = await newPasswordLinkCode(SET_PASSWORD_LINK_TTL_MS);
    const user = await this.dataSource.transaction(async (em) => {
      // Locked, so that a password the person sets at this moment is not wiped.
      const row = await em.findOne(User, { where: { userId }, lock: { mode: 'pessimistic_write' } });
      if (!row) throw new NotFoundException(`User not found: ${userId}`);
      if (!row.isAccountActive) {
        throw new ConflictException({ code: 'ACCOUNT_CLOSED', message: 'This account is closed, so the link would not work. Reactivate the account first.' });
      }
      if (hasOwnPassword(row)) {
        throw new ConflictException({ code: 'PASSWORD_ALREADY_SET', message: 'This person has set a password. They can choose a new one with "Forgot password" on the sign-in page.' });
      }
      // Who holds the link becomes this person, with the platform roles that the account has.
      await (row.hashedPassword ? assertMayClosePlatformAccount : assertMayReopenPlatformAccount)(em, userId, actor);
      await em.update(User, { userId }, { ...code.stored, hashedPassword: () => 'NULL', mustChangePassword: false, tokenVersion: () => '"tokenVersion" + 1' });
      await endPendingLinks(em, userId);
      await em.delete(RefreshTokenSession, { user: { userId } });
      return row;
    });
    const result = await this.mailSetPasswordLink(user, code);
    this.events.emit('user.set_password_link.sent', { userId, setPasswordLinkSent: result.setPasswordLinkSent, ...auditActorFields(actor) });
    return result;
  }

  /** The link goes to the person only, never into a log or an event. Only an installation that says it has no mail gives it to the administrator, to pass on. */
  private async mailSetPasswordLink(user: User, code: PasswordLinkCode): Promise<SetPasswordLinkResultDTO> {
    if (this.mailer.handsOutLinks) return { setPasswordLinkSent: false, mailSetUp: false, setPasswordLink: passwordLinkUrl(this.webBaseUrl, user.userId, code) };
    const mailSetUp = this.mailer.delivers;
    try {
      await this.mailer.send({
        to: user.emailOrUserName,
        subject: 'Set your Kinetic Flux password',
        body:
          `An account was created for you. Choose your password here: ${passwordLinkUrl(this.webBaseUrl, user.userId, code)}\n\n` +
          `The link works once and expires in 3 days. After that, use "Forgot password" on the sign-in page to get a new one. If you didn't expect this, ignore this email.`,
      });
      return { setPasswordLinkSent: mailSetUp, mailSetUp };
    } catch (err) {
      this.logger.warn(`set-password link not sent for userId=${user.userId}: ${err instanceof Error ? err.message : 'unknown error'}`);
      return { setPasswordLinkSent: false, mailSetUp };
    }
  }

  async update(userId: string, dto: UpdateUserDTO, actor?: AuditActor): Promise<UserSummaryDTO> {
    rejectNulls(dto, ['name', 'isAccountActive']);
    await this.requireUser(userId); // 404 guard
    const patch: { name?: string; isAccountActive?: boolean } = {};
    if (dto.name !== undefined) patch.name = dto.name;
    if (dto.isAccountActive !== undefined) patch.isAccountActive = dto.isAccountActive;
    // Deactivating an account must invalidate its outstanding access tokens —
    // findActiveById already filters inactive users, but bumping tokenVersion
    // makes the cutover explicit and forces a refresh round-trip for every
    // device immediately (H1).
    if (dto.isAccountActive === false) {
      await this.dataSource.transaction((em) =>
        keepAnAdministrator(em, userId, null, async () => {
          await closeAccount(em, userId, actor, patch);
        }),
      );
    } else if (dto.isAccountActive) {
      await this.dataSource.transaction(async (em) => {
        const row = await em.findOne(User, { where: { userId }, lock: { mode: 'pessimistic_write' } });
        if (row && !row.isAccountActive) await assertMayReopenPlatformAccount(em, userId, actor);
        await em.update(User, { userId }, patch);
      });
    } else {
      await this.userRepo.update({ userId }, patch);
    }
    // SVC-BUG-006: reload from the WRITER repo, not the read replica — under
    // replica lag a read-your-write here would return pre-update state, so
    // both the returned DTO and the emitted event's isAccountActive could
    // report stale data right after an admin deactivates an account. Mirrors
    // the read-your-write fix already applied to setRolePermissions (svc-08-F5).
    const refreshed = await this.userRepo.findOne({ where: { userId } });
    if (!refreshed) throw new NotFoundException(`User not found: ${userId}`);
    this.events.emit('user.updated', { userId, isAccountActive: refreshed.isAccountActive, ...auditActorFields(actor) });
    return toUserSummary(refreshed);
  }

  /** Internal 404 guard — reads the raw row but does not return it. */
  private async requireUser(userId: string): Promise<void> {
    const row = await this.userReadRepo.findOne({ where: { userId } });
    if (!row) throw new NotFoundException(`User not found: ${userId}`);
  }

  async grantPlatformRole(userId: string, roleENUM: RoleENUM, actor?: AuditActor): Promise<RoleMembership> {
    if (!PLATFORM_ROLES.has(roleENUM)) {
      throw new BadRequestException(`Role ${roleENUM} is org-scoped — use POST /organizations/:orgId/memberships.`);
    }
    const user = await this.userRepo.findOne({ where: { userId } });
    if (!user) throw new NotFoundException(`User not found: ${userId}`);
    // Somebody else may still hold the link that sets it.
    if (!hasOwnPassword(user)) throw new ConflictException({ code: 'PASSWORD_NOT_SET', message: 'This person has not set a password yet. Give them the role after that.' });
    const role = await this.roleReadRepo.findOne({ where: { roleENUM } });
    if (!role) throw new NotFoundException(`Role ${roleENUM} not found (seed missing?)`);

    // SECURITY (W10 race): two concurrent grants both passed a read-replica
    // existence check and both INSERTed, creating duplicate active platform
    // grants — the read-then-write was not atomic. Now the re-check + insert run
    // inside one transaction, and the partial UNIQUE index
    // `UQ_role_memberships_active_user_role_platform (userId, roleId) WHERE
    // organizationId IS NULL AND isActive` is the hard backstop. Revoked grants
    // are outside it, so a role can be granted again after a revoke. A grant that
    // the in-txn re-check already sees is a genuine duplicate → 409
    // ConflictException (preserves the existing contract).
    const activeGrant = { userId, roleId: role.roleId, organizationId: IsNull(), isActive: true };
    let savedMembership: RoleMembership;
    try {
      savedMembership = await this.dataSource.transaction(async (em): Promise<RoleMembership> => {
        const existing = await em.findOne(RoleMembership, { where: activeGrant });
        if (existing) throw new ConflictException(`User ${userId} already has active platform role ${roleENUM}.`);
        return em.save(RoleMembership, em.create(RoleMembership, { userId, roleId: role.roleId, organizationId: null, isActive: true }));
      });
    } catch (err) {
      // A concurrent grant won the race and the index rejected our INSERT (23505).
      // Return the winner's row — idempotent, not a 500 — without emitting: the
      // winner already did. The read must run after the transaction, which Postgres
      // aborted, and on the writer, because a replica may not have the row yet.
      const winner = isPgUniqueViolation(err) ? await this.membershipRepo.findOne({ where: activeGrant }) : null;
      if (!winner) throw err;
      return winner;
    }

    this.events.emit('user.platform_role.granted', { userId, roleENUM, roleMembershipId: savedMembership.roleMembershipId, ...auditActorFields(actor) });
    return savedMembership;
  }

  async revokePlatformRole(userId: string, roleMembershipId: string, actor?: AuditActor): Promise<void> {
    // Filter on (userId, organizationId IS NULL) directly so the WHERE clause
    // satisfies the MissingOrgFilter guard's tenant-scope check without
    // needing the @cross-org marker — this lookup is platform-only by design.
    const m = await this.membershipReadRepo.findOne({
      where: { roleMembershipId, userId, organizationId: IsNull() },
    });
    if (!m) {
      throw new NotFoundException(`Platform role membership not found: ${roleMembershipId}`);
    }
    await this.dataSource.transaction(async (em) => {
      // First, as `update` does it, or the two wait for each other. (svc-962-02)
      await em.query(`SELECT 1 FROM "users" WHERE "userId" = $1 FOR NO KEY UPDATE`, [userId]);
      const superAdmin: unknown[] = await em.query(`SELECT 1 FROM "role_memberships" m JOIN "roles" r USING ("roleId") WHERE m."roleMembershipId" = $1 AND m."organizationId" IS NULL AND m."isActive" AND r."roleENUM" = 'SUPER_ADMIN'`, [roleMembershipId]);
      if (superAdmin.length > 0) await assertAnotherSuperAdmin(em, userId);
      await em.update(RoleMembership, { roleMembershipId, userId, organizationId: IsNull() }, { isActive: false, deactivatedAt: new Date() });
      // Revoking a platform role must take effect on the user's NEXT request, not
      // when their current access token happens to expire. Bumping tokenVersion
      // forces a refresh (which re-derives permissions without the revoked role).
      // Refresh tokens carry a per-user tokenVersion check too, so the user is not
      // logged out — they just lose the privileged claims (H1).
      await em.increment(User, { userId }, 'tokenVersion', 1);
    });
    this.events.emit('user.platform_role.revoked', { userId, roleMembershipId, roleId: m.roleId, ...auditActorFields(actor) });
  }
}
