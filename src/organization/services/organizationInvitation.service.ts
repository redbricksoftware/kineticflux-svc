import { BadRequestException, ConflictException, ForbiddenException, HttpException, HttpStatus, Inject, Injectable, Logger, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { type LoginResponseDTO, Organization, Role, RoleENUM, RoleMembership, User } from '@kineticflux/shared-dto';
import * as bcrypt from 'bcrypt';
import { createHash, randomBytes } from 'node:crypto';
import { EntityManager, In, IsNull, QueryFailedError, Repository, DataSource } from 'typeorm';
import { WEB_BASE_URL_INJECT, AuthService, type BuiltSession } from '../../auth/services/auth.service.js';
import { assertPasswordStrength } from '../../auth/utils/passwordStrength.util.js';
import { MailService } from '../../mail/mail.service.js';
import { nameInMail } from '../../mail/safe-mail-text.helper.js';
import { getImpersonationContext } from '../../platform/helpers/impersonationContext.als.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { keyCountedLocallyWithoutRedis, ThrottlerRedisStorage } from '../../shared/throttlerRedisStorage.js';
import { type AcceptInvitationDTO, type AcceptNewInvitationDTO, type CreateOrganizationInvitationDTO } from '../dto/organizationInvitation.dto.js';
import { OrganizationInvitation } from '../entities/organizationInvitation.entity.js';
import { PLATFORM_ROLES, confersVaultAuthority, evaluateRoleGrant, grantableOrgRoles, isPlatformStaff } from '../helpers/roleGrantPolicy.js';

export const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const INVITATION_RATE_WINDOW_MS = 60 * 60 * 1000; // 1 hour
const INVITATIONS_PER_ORG_PER_HOUR = 50;
const INVITATIONS_PER_EMAIL_PER_HOUR = 5;
const PASSWORD_BCRYPT_ROUNDS = 12;

export type InvitationListStatus = 'pending' | 'expired' | 'invalid';

export interface OrganizationInvitationItemDTO {
  invitationId: string;
  email: string;
  roleENUM: RoleENUM;
  invitedByUserId: string;
  invitedByName: string;
  expiresAt: Date;
  createdAt: Date;
  status: InvitationListStatus;
}

export interface OrganizationInvitationListResponseDTO {
  items: OrganizationInvitationItemDTO[];
  mailSetUp: boolean;
  /** With MAILER_PROVIDER=none whoever invites gets the link, to pass it on. */
  linksByHand: boolean;
  grantableRoles: RoleENUM[];
}

export interface OrganizationInvitationMutationResponseDTO extends OrganizationInvitationItemDTO {
  mailSetUp: boolean;
  invitationSent: boolean;
  /** Only with MAILER_PROVIDER=none: the link to pass on. */
  inviteLink?: string;
}

export type InvitationPreviewResponseDTO =
  | { status: 'invalid' | 'used' | 'expired' }
  | {
      status: 'valid';
      organizationName: string;
      roleENUM: RoleENUM;
      email: string;
      expiresAt: Date;
      hasAccount: boolean;
    };

export interface AcceptedInvitationDTO {
  organizationId: string;
  roleENUM: RoleENUM;
  roleMembershipId: string;
}

export interface AcceptedNewInvitationResult {
  session: BuiltSession;
  body: LoginResponseDTO & AcceptedInvitationDTO;
}

interface MailCopy {
  subject: string;
  heading: string;
  intro: string;
  inviterLabel: string;
  ctaLabel: string;
  expiryLine: string;
  ignoreLine: string;
  plainText: (orgName: string, roleName: string, inviterName: string, acceptUrl: string) => string;
}

const INVITE_MAIL_COPY: Record<'en' | 'es' | 'fr', MailCopy> = {
  en: {
    subject: "You've been invited to join Kinetic Flux",
    heading: "You're invited to Kinetic Flux",
    intro: 'Accept this invitation to join the organization.',
    inviterLabel: 'Invited by:',
    ctaLabel: 'Review invitation',
    expiryLine: 'This link works once and expires in 7 days.',
    ignoreLine: "If you didn't expect this invitation, you can safely ignore this email.",
    plainText: (orgName, roleName, inviterName, acceptUrl) =>
      `You've been invited to join ${orgName} as ${roleName} by ${inviterName}.\n\nReview and accept your invitation: ${acceptUrl}\n\nThis link works once and expires in 7 days. If you didn't expect this invitation, ignore this email.`,
  },
  es: {
    subject: 'Has recibido una invitación a Kinetic Flux',
    heading: 'Te han invitado a Kinetic Flux',
    intro: 'Acepta esta invitación para unirte a la organización.',
    inviterLabel: 'Invitación de:',
    ctaLabel: 'Ver invitación',
    expiryLine: 'Este enlace funciona una sola vez y caduca en 7 días.',
    ignoreLine: 'Si no esperabas esta invitación, puedes ignorar este correo.',
    plainText: (orgName, roleName, inviterName, acceptUrl) =>
      `Has recibido una invitación para unirte a ${orgName} como ${roleName} de parte de ${inviterName}.\n\nRevisa y acepta tu invitación: ${acceptUrl}\n\nEste enlace funciona una sola vez y caduca en 7 días. Si no esperabas esta invitación, ignora este correo.`,
  },
  fr: {
    subject: 'Vous avez été invité à rejoindre Kinetic Flux',
    heading: 'Vous êtes invité sur Kinetic Flux',
    intro: "Acceptez cette invitation pour rejoindre l'organisation.",
    inviterLabel: 'Invité par :',
    ctaLabel: "Voir l'invitation",
    expiryLine: 'Ce lien fonctionne une seule fois et expire dans 7 jours.',
    ignoreLine: "Si vous n'attendiez pas cette invitation, vous pouvez ignorer cet e-mail.",
    plainText: (orgName, roleName, inviterName, acceptUrl) =>
      `Vous avez été invité à rejoindre ${orgName} en tant que ${roleName} par ${inviterName}.\n\nConsultez et acceptez votre invitation : ${acceptUrl}\n\nCe lien fonctionne une seule fois et expire dans 7 jours. Si vous n'attendiez pas cette invitation, ignorez cet e-mail.`,
  },
};

function mailLocale(preferredLanguage: string | null | undefined): 'en' | 'es' | 'fr' {
  const short = preferredLanguage?.slice(0, 2).toLowerCase();
  return short === 'es' || short === 'fr' ? short : 'en';
}

function hashToken(plaintext: string): string {
  return createHash('sha256').update(plaintext).digest('hex');
}

function newInvitationToken(): { plaintext: string; tokenHash: string } {
  const plaintext = randomBytes(32).toString('base64url');
  return { plaintext, tokenHash: hashToken(plaintext) };
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function rethrowInvitationDuplicate(err: unknown): never {
  const pg = err as { code?: string; constraint?: string };
  if (err instanceof QueryFailedError && pg.code === '23505' && pg.constraint === 'UQ_org_invitations_open_org_email') {
    throw new ConflictException({
      code: 'INVITATION_ALREADY_EXISTS',
      message: 'An open invitation already exists for this email address. Use Resend instead.',
    });
  }
  throw err;
}

function isEmailUniqueViolation(err: unknown): boolean {
  const pg = err as { code?: string };
  return err instanceof QueryFailedError && pg.code === '23505';
}

function isInvalidMembershipDuplicate(err: unknown): never {
  const pg = err as { code?: string; constraint?: string };
  if (err instanceof QueryFailedError && pg.code === '23505' && pg.constraint === 'UQ_role_memberships_active_user_role_org') {
    throw new ConflictException({
      code: 'ALREADY_MEMBER',
      message: 'You are already a member of this organization.',
    });
  }
  throw err;
}

@Injectable()
export class OrganizationInvitationService {
  private readonly logger = new Logger(OrganizationInvitationService.name);

  constructor(
    @InjectDataSource()
    private readonly dataSource: DataSource,
    @InjectRepository(OrganizationInvitation)
    private readonly invitationRepo: Repository<OrganizationInvitation>,
    @InjectRepository(Organization)
    private readonly orgRepo: Repository<Organization>,
    @InjectRepository(Role)
    private readonly roleRepo: Repository<Role>,
    @InjectRepository(RoleMembership)
    private readonly membershipRepo: Repository<RoleMembership>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    private readonly auth: AuthService,
    private readonly mailer: MailService,
    private readonly counts: ThrottlerRedisStorage,
    private readonly events: KFEventEmitterV2,
    @Inject(WEB_BASE_URL_INJECT) private readonly webBaseUrl: string,
  ) {}

  private assertNotImpersonating(actorUserId: string, actingUserId: string): void {
    if (getImpersonationContext() || actingUserId !== actorUserId) {
      throw new ForbiddenException({
        code: 'IMPERSONATION_NOT_ALLOWED',
        message: 'Organization invitations cannot be managed or accepted while acting as another user.',
      });
    }
  }

  private assertMailConfigured(): void {
    if (!this.mailer.delivers && !this.mailer.handsOutLinks) {
      throw new UnprocessableEntityException({
        code: 'MAIL_NOT_SET_UP',
        message: 'Email delivery is not configured on this server, so invitations cannot be sent.',
      });
    }
  }

  private async reserveInviteQuota(organizationId: string, email: string): Promise<{ orgKey: string; emailKey: string }> {
    const orgKey = keyCountedLocallyWithoutRedis(`org-invite-org:${organizationId}`);
    const orgLimit = await this.counts.increment(orgKey, INVITATION_RATE_WINDOW_MS, INVITATIONS_PER_ORG_PER_HOUR, 0, 'org-invite-org');
    if (orgLimit.isBlocked) {
      await this.counts.takeBack(orgKey, 'org-invite-org');
      throw new HttpException({ code: 'INVITATION_RATE_LIMITED', message: 'Too many invitations sent for this organization. Try again later.' }, HttpStatus.TOO_MANY_REQUESTS);
    }
    const emailKey = keyCountedLocallyWithoutRedis(`org-invite-email:${normalizeEmail(email)}`);
    const emailLimit = await this.counts.increment(emailKey, INVITATION_RATE_WINDOW_MS, INVITATIONS_PER_EMAIL_PER_HOUR, 0, 'org-invite-email');
    if (emailLimit.isBlocked) {
      await this.counts.takeBack(emailKey, 'org-invite-email');
      await this.counts.takeBack(orgKey, 'org-invite-org');
      throw new HttpException({ code: 'INVITATION_RATE_LIMITED', message: 'Too many invitations sent to this email address. Try again later.' }, HttpStatus.TOO_MANY_REQUESTS);
    }
    return { orgKey, emailKey };
  }

  private async releaseInviteQuota(keys: { orgKey: string; emailKey: string }): Promise<void> {
    await this.counts.takeBack(keys.emailKey, 'org-invite-email');
    await this.counts.takeBack(keys.orgKey, 'org-invite-org');
  }

  private acceptUrl(plaintext: string): string {
    return `${this.webBaseUrl.replace(/\/+$/, '')}/invite#token=${plaintext}`;
  }

  /** Without mail the one who invites passes the link on. */
  private delivery(plaintext: string, invitationSent: boolean): Pick<OrganizationInvitationMutationResponseDTO, 'mailSetUp' | 'invitationSent' | 'inviteLink'> {
    return this.mailer.handsOutLinks ? { mailSetUp: false, invitationSent: false, inviteLink: this.acceptUrl(plaintext) } : { mailSetUp: true, invitationSent };
  }

  private async sendInvitationEmail(params: { to: string; orgName: string; inviterName: string; roleENUM: RoleENUM; plaintext: string; preferredLanguage: string | null | undefined; invitationId: string; organizationId: string }): Promise<boolean> {
    const copy = INVITE_MAIL_COPY[mailLocale(params.preferredLanguage)];
    const orgName = nameInMail(params.orgName);
    const inviterName = nameInMail(params.inviterName);
    const acceptUrl = this.acceptUrl(params.plaintext);
    try {
      await this.mailer.sendTemplate(params.to, copy.subject, 'organization-invitation', {
        heading: copy.heading,
        intro: copy.intro,
        inviterLabel: copy.inviterLabel,
        ctaLabel: copy.ctaLabel,
        expiryLine: copy.expiryLine,
        ignoreLine: copy.ignoreLine,
        orgName,
        inviterName,
        roleName: params.roleENUM,
        acceptUrl,
        plainText: copy.plainText(orgName, params.roleENUM, inviterName, acceptUrl),
      });
      return true;
    } catch (err) {
      this.logger.warn(`invitation email failed for invitationId=${params.invitationId} organizationId=${params.organizationId}: ${err instanceof Error ? err.message : 'unknown error'}`);
      return false;
    }
  }

  private async loadOrgRoles(em: EntityManager): Promise<Role[]> {
    return em.find(Role, {
      where: { roleENUM: In([RoleENUM.OWNER, RoleENUM.ADMIN, RoleENUM.OPERATOR, RoleENUM.MEMBER, RoleENUM.VIEWER]) },
      relations: { rolePermissions: { permission: true } },
    });
  }

  private async findRoleWithPermissions(em: EntityManager, roleENUM: RoleENUM): Promise<Role> {
    if (PLATFORM_ROLES.has(roleENUM)) {
      throw new BadRequestException(`Role ${roleENUM} is platform-scoped.`);
    }
    const role = await em.findOne(Role, {
      where: { roleENUM },
      relations: { rolePermissions: { permission: true } },
    });
    if (!role) throw new NotFoundException(`Role ${roleENUM} not seeded.`);
    return role;
  }

  async list(organizationId: string, actingUserId: string): Promise<OrganizationInvitationListResponseDTO> {
    const em = this.dataSource.manager;
    const [rows, roles] = await Promise.all([
      this.invitationRepo.find({
        where: { organizationId, acceptedAt: IsNull(), revokedAt: IsNull() },
        relations: { role: { rolePermissions: { permission: true } }, invitedBy: true },
        order: { createdDate: 'DESC' },
      }),
      this.loadOrgRoles(em),
    ]);

    const grantableRoles = await grantableOrgRoles(em, actingUserId, organizationId, roles);
    const now = Date.now();
    const items: OrganizationInvitationItemDTO[] = [];
    for (const row of rows) {
      const roleENUM = row.role?.roleENUM ?? RoleENUM.MEMBER;
      let status: InvitationListStatus;
      if (row.expiresAt.getTime() <= now) {
        status = 'expired';
      } else if (!row.role) {
        status = 'invalid';
      } else {
        const decision = await evaluateRoleGrant({
          em,
          organizationId,
          actorUserId: row.invitedByUserId,
          actingUserId: row.invitedByUserId,
          role: row.role,
          targetUserId: null,
          requireLiveGrantor: true,
        });
        status = decision.allowed ? 'pending' : 'invalid';
      }
      items.push({
        invitationId: row.invitationId,
        email: row.email,
        roleENUM,
        invitedByUserId: row.invitedByUserId,
        invitedByName: row.invitedBy?.name ?? '',
        expiresAt: row.expiresAt,
        createdAt: row.createdDate,
        status,
      });
    }

    return { items, mailSetUp: this.mailer.delivers, linksByHand: this.mailer.handsOutLinks === true, grantableRoles };
  }

  async create(organizationId: string, dto: CreateOrganizationInvitationDTO, actorUserId: string, actingUserId: string): Promise<OrganizationInvitationMutationResponseDTO> {
    this.assertNotImpersonating(actorUserId, actingUserId);
    this.assertMailConfigured();

    const email = normalizeEmail(dto.email);
    const em = this.dataSource.manager;
    const org = await this.orgRepo.findOne({ where: { organizationId } });
    if (!org) throw new NotFoundException(`Organization not found: ${organizationId}`);

    const role = await this.findRoleWithPermissions(em, dto.roleENUM);
    const decision = await evaluateRoleGrant({
      em,
      organizationId,
      actorUserId,
      actingUserId,
      role,
      targetUserId: null,
    });
    if (!decision.allowed) {
      await this.events.sendMessage('membership.grant_blocked', {
        organizationId,
        actorUserId,
        targetUserId: null,
        attemptedRoleENUM: role.roleENUM ?? null,
        operation: 'create',
        blockedPermissions: decision.blockedPermissions,
        roleMembershipId: null,
        reason: decision.reason,
      });
      throw new ForbiddenException(decision.message);
    }

    const existingMember = await this.membershipRepo
      .createQueryBuilder('m')
      .innerJoin('m.user', 'u')
      .where('m.organizationId = :organizationId', { organizationId })
      .andWhere('m.isActive = true')
      .andWhere('LOWER(u.emailOrUserName) = :email', { email })
      .getOne();
    if (existingMember) {
      throw new ConflictException({
        code: 'ALREADY_MEMBER',
        message: 'This person is already an active member of this organization.',
      });
    }

    const quotaKeys = await this.reserveInviteQuota(organizationId, email);
    const inviter = await this.userRepo.findOne({ where: { userId: actorUserId } });
    const { plaintext, tokenHash } = newInvitationToken();
    const expiresAt = new Date(Date.now() + INVITATION_TTL_MS);

    let saved: OrganizationInvitation;
    try {
      saved = await this.dataSource.transaction(async (tx) => {
        const existingOpen = await tx
          .createQueryBuilder(OrganizationInvitation, 'i')
          .setLock('pessimistic_write')
          .where('i.organizationId = :organizationId', { organizationId })
          .andWhere('LOWER(i.email) = :email', { email })
          .andWhere('i.acceptedAt IS NULL')
          .andWhere('i.revokedAt IS NULL')
          .getOne();

        if (existingOpen) {
          if (existingOpen.expiresAt.getTime() > Date.now()) {
            throw new ConflictException({
              code: 'INVITATION_ALREADY_EXISTS',
              message: 'An open invitation already exists for this email address. Use Resend instead.',
            });
          }
          await tx.update(OrganizationInvitation, { invitationId: existingOpen.invitationId, organizationId }, { revokedAt: new Date(), revokedByUserId: actorUserId });
        }

        const created = tx.create(OrganizationInvitation, {
          organizationId,
          email,
          roleId: role.roleId,
          invitedByUserId: actorUserId,
          tokenHash,
          expiresAt,
        });
        return tx.save(OrganizationInvitation, created).catch(rethrowInvitationDuplicate);
      });
    } catch (err) {
      await this.releaseInviteQuota(quotaKeys);
      throw err;
    }

    const invitationSent = await this.sendInvitationEmail({
      to: email,
      orgName: org.name,
      inviterName: inviter?.name ?? 'A teammate',
      roleENUM: dto.roleENUM,
      plaintext,
      preferredLanguage: inviter?.preferredLanguage,
      invitationId: saved.invitationId,
      organizationId,
    });
    if (!invitationSent) {
      await this.releaseInviteQuota(quotaKeys);
    }

    await this.events.sendMessage('invitation.created', {
      organizationId,
      invitationId: saved.invitationId,
      roleENUM: dto.roleENUM,
      email,
      actorUserId,
      invitationSent,
    });

    return {
      invitationId: saved.invitationId,
      email: saved.email,
      roleENUM: dto.roleENUM,
      invitedByUserId: actorUserId,
      invitedByName: inviter?.name ?? '',
      expiresAt: saved.expiresAt,
      createdAt: saved.createdDate,
      status: 'pending',
      ...this.delivery(plaintext, invitationSent),
    };
  }

  async resend(organizationId: string, invitationId: string, actorUserId: string, actingUserId: string): Promise<OrganizationInvitationMutationResponseDTO> {
    this.assertNotImpersonating(actorUserId, actingUserId);
    this.assertMailConfigured();

    const em = this.dataSource.manager;
    const inv = await this.invitationRepo.findOne({
      where: { invitationId, organizationId, acceptedAt: IsNull(), revokedAt: IsNull() },
      relations: { role: { rolePermissions: { permission: true } }, organization: true },
    });
    if (!inv || !inv.organization) {
      throw new NotFoundException(`Invitation not found: ${invitationId}`);
    }

    const role = inv.role ?? (await this.roleRepo.findOne({ where: { roleId: inv.roleId }, relations: { rolePermissions: { permission: true } } }));
    if (!role || !role.roleENUM) throw new NotFoundException(`Role not found for invitation: ${invitationId}`);

    const decision = await evaluateRoleGrant({
      em,
      organizationId,
      actorUserId,
      actingUserId,
      role,
      targetUserId: null,
    });
    if (!decision.allowed) {
      await this.events.sendMessage('membership.grant_blocked', {
        organizationId,
        actorUserId,
        targetUserId: null,
        attemptedRoleENUM: role.roleENUM,
        operation: 'create',
        blockedPermissions: decision.blockedPermissions,
        roleMembershipId: null,
        reason: decision.reason,
      });
      throw new ForbiddenException(decision.message);
    }

    const quotaKeys = await this.reserveInviteQuota(organizationId, inv.email);
    const resender = await this.userRepo.findOne({ where: { userId: actorUserId } });
    const { plaintext, tokenHash } = newInvitationToken();
    const expiresAt = new Date(Date.now() + INVITATION_TTL_MS);

    try {
      const updated = await this.invitationRepo.update(
        { invitationId, organizationId, acceptedAt: IsNull(), revokedAt: IsNull() },
        {
          invitedByUserId: actorUserId,
          tokenHash,
          expiresAt,
        },
      );
      if (!updated.affected) {
        throw new NotFoundException(`Invitation not found: ${invitationId}`);
      }
    } catch (err) {
      await this.releaseInviteQuota(quotaKeys);
      throw err;
    }

    const invitationSent = await this.sendInvitationEmail({
      to: inv.email,
      orgName: inv.organization.name,
      inviterName: resender?.name ?? 'A teammate',
      roleENUM: role.roleENUM,
      plaintext,
      preferredLanguage: resender?.preferredLanguage,
      invitationId: inv.invitationId,
      organizationId,
    });
    if (!invitationSent) {
      await this.releaseInviteQuota(quotaKeys);
    }

    await this.events.sendMessage('invitation.resent', {
      organizationId,
      invitationId: inv.invitationId,
      roleENUM: role.roleENUM,
      email: inv.email,
      actorUserId,
      invitationSent,
    });

    return {
      invitationId: inv.invitationId,
      email: inv.email,
      roleENUM: role.roleENUM,
      invitedByUserId: actorUserId,
      invitedByName: resender?.name ?? '',
      expiresAt,
      createdAt: inv.createdDate,
      status: 'pending',
      ...this.delivery(plaintext, invitationSent),
    };
  }

  async withdraw(organizationId: string, invitationId: string, actorUserId: string, actingUserId: string): Promise<void> {
    this.assertNotImpersonating(actorUserId, actingUserId);

    const inv = await this.invitationRepo.findOne({
      where: { invitationId, organizationId, acceptedAt: IsNull(), revokedAt: IsNull() },
      relations: { role: true },
    });
    if (!inv) throw new NotFoundException(`Invitation not found: ${invitationId}`);

    const result = await this.invitationRepo.update({ invitationId, organizationId, acceptedAt: IsNull(), revokedAt: IsNull() }, { revokedAt: new Date(), revokedByUserId: actorUserId });
    if (!result.affected) throw new NotFoundException(`Invitation not found: ${invitationId}`);

    await this.events.sendMessage('invitation.revoked', {
      organizationId,
      invitationId: inv.invitationId,
      roleENUM: inv.role?.roleENUM ?? null,
      actorUserId,
    });
  }

  async preview(token: string): Promise<InvitationPreviewResponseDTO> {
    const tokenHash = hashToken(token.trim());
    const em = this.dataSource.manager;
    const inv = await this.invitationRepo.findOne({
      where: { tokenHash },
      relations: { organization: true, role: { rolePermissions: { permission: true } } },
    });

    if (!inv || inv.revokedAt !== null || !inv.organization) {
      return { status: 'invalid' };
    }
    if (inv.acceptedAt !== null) {
      return { status: 'used' };
    }
    if (inv.expiresAt.getTime() <= Date.now()) {
      return { status: 'expired' };
    }
    if (!inv.role?.roleENUM) {
      return { status: 'invalid' };
    }

    const decision = await evaluateRoleGrant({
      em,
      organizationId: inv.organizationId,
      actorUserId: inv.invitedByUserId,
      actingUserId: inv.invitedByUserId,
      role: inv.role,
      targetUserId: null,
      requireLiveGrantor: true,
    });
    if (!decision.allowed) {
      return { status: 'invalid' };
    }

    const existing = await em
      .createQueryBuilder(User, 'u')
      .select('u.userId')
      .where('LOWER(u.emailOrUserName) = :email', { email: normalizeEmail(inv.email) })
      .getOne();

    return {
      status: 'valid',
      organizationName: inv.organization.name,
      roleENUM: inv.role.roleENUM,
      email: inv.email,
      expiresAt: inv.expiresAt,
      hasAccount: existing !== null,
    };
  }

  private async lockUsersInOrder(em: EntityManager, userIds: string[]): Promise<void> {
    const unique = [...new Set(userIds)].sort();
    if (unique.length === 0) return;
    await em.query(`SELECT "userId" FROM "users" WHERE "userId" = ANY($1::uuid[]) ORDER BY "userId" FOR UPDATE`, [unique]);
  }

  private async verifyLockedInvitation(em: EntityManager, tokenHash: string, actorUserIdForAudit: string): Promise<{ inv: OrganizationInvitation; role: Role }> {
    const inv = await em.findOne(OrganizationInvitation, {
      where: { tokenHash },
      lock: { mode: 'pessimistic_write' },
    });
    if (!inv || inv.revokedAt !== null) {
      throw new ForbiddenException({
        code: 'INVITATION_INVALID',
        message: 'This invitation is no longer valid. Ask for a new one.',
      });
    }
    if (inv.acceptedAt !== null) {
      throw new ConflictException({
        code: 'INVITATION_USED',
        message: 'This invitation has already been used.',
      });
    }
    if (inv.expiresAt.getTime() <= Date.now()) {
      throw new ForbiddenException({
        code: 'INVITATION_EXPIRED',
        message: 'This invitation has expired. Ask for a new one.',
      });
    }

    const org = await em.findOne(Organization, { where: { organizationId: inv.organizationId } });
    if (!org) {
      throw new ForbiddenException({
        code: 'INVITATION_INVALID',
        message: 'This invitation is no longer valid. Ask for a new one.',
      });
    }

    const role = await em.findOne(Role, {
      where: { roleId: inv.roleId },
      relations: { rolePermissions: { permission: true } },
    });
    if (!role || !role.roleENUM) {
      throw new ForbiddenException({
        code: 'INVITATION_INVALID',
        message: 'This invitation is no longer valid. Ask for a new one.',
      });
    }

    const decision = await evaluateRoleGrant({
      em,
      organizationId: inv.organizationId,
      actorUserId: inv.invitedByUserId,
      actingUserId: inv.invitedByUserId,
      role,
      targetUserId: null,
      requireLiveGrantor: true,
    });
    if (!decision.allowed) {
      await this.events.sendMessage('invitation.accept_blocked', {
        organizationId: inv.organizationId,
        invitationId: inv.invitationId,
        roleENUM: role.roleENUM,
        reason: decision.reason,
        blockedPermissions: decision.blockedPermissions,
        actorUserId: actorUserIdForAudit,
      });
      throw new ForbiddenException({
        code: 'INVITATION_INVALID',
        message: 'This invitation is no longer valid. Ask for a new one.',
      });
    }

    return { inv, role };
  }

  async accept(dto: AcceptInvitationDTO, actorUserId: string, actingUserId: string): Promise<AcceptedInvitationDTO> {
    this.assertNotImpersonating(actorUserId, actingUserId);
    const tokenHash = hashToken(dto.token.trim());

    // Unlocked lookup to discover lock targets in keepAnAdministrator's exact order:
    // users (ascending userId, FOR UPDATE) → organizations (FOR NO KEY UPDATE) → invitation (FOR UPDATE).
    const candidate = await this.invitationRepo.findOne({ where: { tokenHash } });
    if (!candidate) {
      throw new ForbiddenException({
        code: 'INVITATION_INVALID',
        message: 'This invitation is no longer valid. Ask for a new one.',
      });
    }

    const result = await this.dataSource.transaction(async (em) => {
      await this.lockUsersInOrder(em, [candidate.invitedByUserId, actorUserId]);
      await em.query(`SELECT "organizationId" FROM "organizations" WHERE "organizationId" = $1 AND "deletedDate" IS NULL FOR NO KEY UPDATE`, [candidate.organizationId]);
      const { inv, role } = await this.verifyLockedInvitation(em, tokenHash, actorUserId);

      const acceptor = await em.findOne(User, { where: { userId: actorUserId } });
      if (!acceptor || !acceptor.isAccountActive) {
        throw new ForbiddenException({
          code: 'ACCOUNT_CLOSED',
          message: 'This account is closed. Contact your administrator to reopen it.',
        });
      }
      if (normalizeEmail(acceptor.emailOrUserName) !== normalizeEmail(inv.email)) {
        throw new ForbiddenException({
          code: 'INVITATION_EMAIL_MISMATCH',
          message: 'This invitation is for a different email address. Sign in with the invited address to accept it.',
        });
      }

      if (confersVaultAuthority(role)) {
        if (acceptor.mustChangePassword) {
          throw new UnprocessableEntityException({
            code: 'FIRST_OWNER_HAS_STAFF_PASSWORD',
            organizationId: inv.organizationId,
            message: 'This account still has a password that platform staff chose. Set your own password before accepting this role.',
          });
        }
        if (await isPlatformStaff(em, acceptor.userId)) {
          await this.events.sendMessage('invitation.accept_blocked', {
            organizationId: inv.organizationId,
            invitationId: inv.invitationId,
            roleENUM: role.roleENUM,
            reason: 'platform_staff_vault_role',
            blockedPermissions: [],
            actorUserId,
          });
          throw new ForbiddenException({
            code: 'INVITATION_INVALID',
            message: 'Platform staff cannot accept a role with organization vault authority.',
          });
        }
      }

      const existing = await em.findOne(RoleMembership, {
        where: { userId: acceptor.userId, organizationId: inv.organizationId, isActive: true },
      });
      if (existing) {
        throw new ConflictException({
          code: 'ALREADY_MEMBER',
          message: 'You are already a member of this organization.',
        });
      }

      const membership = await em
        .save(
          RoleMembership,
          em.create(RoleMembership, {
            userId: acceptor.userId,
            organizationId: inv.organizationId,
            roleId: role.roleId,
            isActive: true,
          }),
        )
        .catch(isInvalidMembershipDuplicate);

      await em.increment(User, { userId: acceptor.userId }, 'tokenVersion', 1);
      await em.update(OrganizationInvitation, { invitationId: inv.invitationId }, { acceptedAt: new Date(), acceptedByUserId: acceptor.userId });

      return {
        invitationId: inv.invitationId,
        invitedByUserId: inv.invitedByUserId,
        organizationId: inv.organizationId,
        roleId: role.roleId,
        roleENUM: role.roleENUM!,
        roleMembershipId: membership.roleMembershipId,
        userId: acceptor.userId,
      };
    });

    await this.events.sendMessage('membership.created', {
      roleMembershipId: result.roleMembershipId,
      userId: result.userId,
      organizationId: result.organizationId,
      roleId: result.roleId,
      actorUserId: result.invitedByUserId,
    });
    await this.events.sendMessage('invitation.accepted', {
      organizationId: result.organizationId,
      invitationId: result.invitationId,
      roleENUM: result.roleENUM,
      acceptedByUserId: result.userId,
      roleMembershipId: result.roleMembershipId,
      actorUserId: result.userId,
    });

    return {
      organizationId: result.organizationId,
      roleENUM: result.roleENUM,
      roleMembershipId: result.roleMembershipId,
    };
  }

  async acceptNew(dto: AcceptNewInvitationDTO, replacedToken?: string | null): Promise<AcceptedNewInvitationResult> {
    if (getImpersonationContext()) {
      throw new ForbiddenException({
        code: 'IMPERSONATION_NOT_ALLOWED',
        message: 'Organization invitations cannot be accepted while acting as another user.',
      });
    }
    const tokenHash = hashToken(dto.token.trim());
    const name = dto.name.trim();
    if (!name) {
      throw new BadRequestException('Name is required.');
    }

    const candidate = await this.invitationRepo.findOne({ where: { tokenHash } });
    if (!candidate) {
      throw new ForbiddenException({
        code: 'INVITATION_INVALID',
        message: 'This invitation is no longer valid. Ask for a new one.',
      });
    }

    const normalizedEmail = normalizeEmail(candidate.email);
    assertPasswordStrength(dto.password, [normalizedEmail, name]);
    const hashedPassword = await bcrypt.hash(dto.password, PASSWORD_BCRYPT_ROUNDS);

    const existingCandidate = await this.userRepo.createQueryBuilder('u').select('u.userId').where('LOWER(u.emailOrUserName) = :email', { email: normalizedEmail }).getOne();

    const result = await this.dataSource.transaction(async (em) => {
      const lockIds = [candidate.invitedByUserId];
      if (existingCandidate) lockIds.push(existingCandidate.userId);
      await this.lockUsersInOrder(em, lockIds);
      await em.query(`SELECT "organizationId" FROM "organizations" WHERE "organizationId" = $1 AND "deletedDate" IS NULL FOR NO KEY UPDATE`, [candidate.organizationId]);
      const { inv, role } = await this.verifyLockedInvitation(em, tokenHash, candidate.invitedByUserId);

      const email = normalizeEmail(inv.email);
      const existing = await em.createQueryBuilder(User, 'u').where('LOWER(u.emailOrUserName) = :email', { email }).getOne();
      if (existing) {
        throw new ConflictException({
          code: 'ACCOUNT_EXISTS',
          message: 'An account with this email already exists. Sign in to accept this invitation.',
        });
      }

      const newUser = await em
        .save(
          User,
          em.create(User, {
            emailOrUserName: email,
            name,
            hashedPassword,
            userVerified: true,
            isAccountActive: true,
            mustChangePassword: false,
            tokenVersion: 0,
          }),
        )
        .catch((err: unknown) => {
          if (isEmailUniqueViolation(err)) {
            throw new ConflictException({
              code: 'ACCOUNT_EXISTS',
              message: 'An account with this email already exists. Sign in to accept this invitation.',
            });
          }
          throw err;
        });

      const membership = await em.save(
        RoleMembership,
        em.create(RoleMembership, {
          userId: newUser.userId,
          organizationId: inv.organizationId,
          roleId: role.roleId,
          isActive: true,
        }),
      );

      await em.update(OrganizationInvitation, { invitationId: inv.invitationId }, { acceptedAt: new Date(), acceptedByUserId: newUser.userId });

      return {
        invitationId: inv.invitationId,
        invitedByUserId: inv.invitedByUserId,
        organizationId: inv.organizationId,
        roleId: role.roleId,
        roleENUM: role.roleENUM!,
        roleMembershipId: membership.roleMembershipId,
        userId: newUser.userId,
        email,
      };
    });

    this.events.emit('user.created', {
      userId: result.userId,
      emailOrUserName: result.email,
      mustChangePassword: false,
      actorUserId: result.userId,
    });
    await this.events.sendMessage('membership.created', {
      roleMembershipId: result.roleMembershipId,
      userId: result.userId,
      organizationId: result.organizationId,
      roleId: result.roleId,
      actorUserId: result.invitedByUserId,
    });
    await this.events.sendMessage('invitation.accepted', {
      organizationId: result.organizationId,
      invitationId: result.invitationId,
      roleENUM: result.roleENUM,
      acceptedByUserId: result.userId,
      roleMembershipId: result.roleMembershipId,
      actorUserId: result.userId,
    });

    const session = await this.auth.openSessionForUser(result.userId, replacedToken);
    return {
      session,
      body: {
        ...session.response,
        organizationId: result.organizationId,
        roleENUM: result.roleENUM,
        roleMembershipId: result.roleMembershipId,
      },
    };
  }
}
