import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { ImpersonationSession, Organization, RoleENUM, RoleMembership, User } from '@kineticflux/shared-dto';
import { PlatformAuditLogService } from './platformAuditLog.service';

export interface StartImpersonationInput {
  adminUserId: string;
  adminRole: 'PLATFORM_ADMIN' | 'SUPER_ADMIN';
  targetUserId: string;
  targetOrgId: string;
  reason: string;
}

const PLATFORM_ROLES: ReadonlySet<RoleENUM> = new Set([RoleENUM.PLATFORM_ADMIN, RoleENUM.SUPER_ADMIN]);

@Injectable()
export class PlatformImpersonationService {
  constructor(
    @InjectRepository(ImpersonationSession)         private readonly sessionsWriter: Repository<ImpersonationSession>,
    @InjectRepository(ImpersonationSession, 'read') private readonly sessionsReader: Repository<ImpersonationSession>,
    @InjectRepository(User, 'read')                 private readonly users: Repository<User>,
    @InjectRepository(RoleMembership, 'read')       private readonly memberships: Repository<RoleMembership>,
    @InjectRepository(Organization, 'read')         private readonly orgs: Repository<Organization>,
    private readonly audit: PlatformAuditLogService,
  ) {}

  async start(input: StartImpersonationInput): Promise<ImpersonationSession> {
    const target = await this.users.findOne({ where: { userId: input.targetUserId } });
    if (!target) throw new NotFoundException({ code: 'TARGET_USER_NOT_FOUND' });

    // Reject impersonating other platform admins.
    const platformMembership = await this.memberships.findOne({
      where: { userId: input.targetUserId, organizationId: IsNull() },
      relations: ['role'],
    });
    if (platformMembership && platformMembership.role && platformMembership.role.roleENUM !== null
        && PLATFORM_ROLES.has(platformMembership.role.roleENUM)) {
      throw new ForbiddenException({ code: 'TARGET_IS_PLATFORM_ADMIN' });
    }

    // Confirm target has active membership in target org.
    const orgMembership = await this.memberships.findOne({
      where: { userId: input.targetUserId, organizationId: input.targetOrgId, isActive: true },
    });
    if (!orgMembership) {
      throw new BadRequestException({ code: 'TARGET_NOT_IN_ORG' });
    }

    // End any prior active session for this admin (one-at-a-time invariant).
    // The partial unique index also protects this at the DB level.
    await this.sessionsWriter.update(
      { adminUserId: input.adminUserId, endedAt: IsNull() },
      { endedAt: new Date(), endReason: 'revoked' },
    );

    const now = new Date();
    const initialMs = Number(process.env['IMPERSONATION_INITIAL_DURATION_MIN'] ?? 60) * 60_000;

    const session = await this.sessionsWriter.save({
      adminUserId: input.adminUserId,
      targetUserId: input.targetUserId,
      targetOrgId: input.targetOrgId,
      reason: input.reason,
      startedAt: now,
      expiresAt: new Date(now.getTime() + initialMs),
      lastActivityAt: now,
      endedAt: null,
      endReason: null,
    });

    await this.audit.auditPlatformAction({
      actorUserId: input.adminUserId,
      actorRole: input.adminRole,
      action: 'platform.impersonation.started',
      targetOrgId: input.targetOrgId,
      targetResourceType: 'user',
      targetResourceId: input.targetUserId,
      impersonationSessionId: session.id,
      metadata: { reason: input.reason, targetEmail: target.emailOrUserName, targetName: target.name },
    });

    return session;
  }
}
