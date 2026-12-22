import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, IsNull, Repository } from 'typeorm';
import { ImpersonationElevation, ImpersonationSession, Organization, RoleENUM, RoleMembership, User } from '@kineticflux/shared-dto';
import type { ImpersonationCurrentDTO, ImpersonationElevationDTO, ImpersonationEndReason, ImpersonationHistoryListDTO, ImpersonationSessionDetailDTO, ImpersonationSessionDTO } from '@kineticflux/shared-dto';
import { PlatformAuditLogService } from './platformAuditLog.service.js';

export interface StartImpersonationInput {
  adminUserId: string;
  adminRole: 'PLATFORM_ADMIN' | 'SUPER_ADMIN';
  targetUserId: string;
  targetOrgId: string;
  reason: string;
}

export interface EndImpersonationInput {
  adminUserId: string;
  adminRole: 'PLATFORM_ADMIN' | 'SUPER_ADMIN';
  endReason: ImpersonationEndReason;
}

export interface ListHistoryInput {
  cursor?: string | null;
  limit?: number;
  adminUserId?: string;
  targetOrgId?: string;
  since?: string;
  until?: string;
}

const PLATFORM_ROLES: ReadonlySet<RoleENUM> = new Set([RoleENUM.PLATFORM_ADMIN, RoleENUM.SUPER_ADMIN]);

/**
 * Parse a numeric impersonation env var. Throws if the raw value is set but
 * non-numeric (NaN) so a typo in deployment config fails loudly at the first
 * impersonation attempt rather than silently producing Invalid Date expiries.
 */
function parseImpersonationEnvInt(key: string, defaultValue: number): number {
  const raw = process.env[key];
  if (raw === undefined || raw === '') return defaultValue;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Env var ${key} must be a finite number; got: "${raw}"`);
  }
  return parsed;
}

@Injectable()
export class PlatformImpersonationService {
  constructor(
    @InjectRepository(ImpersonationSession) private readonly sessionsWriter: Repository<ImpersonationSession>,
    @InjectRepository(ImpersonationSession, 'read') private readonly sessionsReader: Repository<ImpersonationSession>,
    @InjectRepository(User, 'read') private readonly users: Repository<User>,
    @InjectRepository(RoleMembership, 'read') private readonly memberships: Repository<RoleMembership>,
    @InjectRepository(Organization, 'read') private readonly orgs: Repository<Organization>,
    @InjectRepository(ImpersonationElevation, 'read') private readonly elevations: Repository<ImpersonationElevation>,
    private readonly audit: PlatformAuditLogService,
    private readonly dataSource: DataSource,
  ) {}

  async start(input: StartImpersonationInput): Promise<ImpersonationSession> {
    const target = await this.users.findOne({ where: { userId: input.targetUserId, isAccountActive: true } });
    if (!target) throw new NotFoundException({ code: 'TARGET_USER_NOT_FOUND' });

    // Reject impersonating other platform admins. Only ACTIVE platform memberships
    // count — a deactivated membership row must not affect the decision (G14).
    //
    // svc-28-F1: use count() instead of findOne() to ask the right question:
    // does the target have ANY active platform-level membership whose role is
    // PLATFORM_ADMIN or SUPER_ADMIN?  findOne() returns an arbitrary single row
    // which, in the presence of multiple platform-level memberships for the same
    // user, could return a non-platform role and incorrectly allow impersonation.
    const platformAdminMembershipCount = await this.memberships
      .createQueryBuilder('m')
      .innerJoin('m.role', 'r')
      .where('m.userId = :userId', { userId: input.targetUserId })
      .andWhere('m.organizationId IS NULL')
      .andWhere('m.isActive = true')
      .andWhere('r.roleENUM IN (:...roles)', { roles: [...PLATFORM_ROLES] })
      .getCount();
    if (platformAdminMembershipCount > 0) {
      throw new ForbiddenException({ code: 'TARGET_IS_PLATFORM_ADMIN' });
    }

    // Confirm target has active membership in target org.
    const orgMembership = await this.memberships.findOne({
      where: { userId: input.targetUserId, organizationId: input.targetOrgId, isActive: true },
    });
    if (!orgMembership) {
      throw new BadRequestException({ code: 'TARGET_NOT_IN_ORG' });
    }

    // End any prior active session for this admin and create the new one in a
    // single transaction so the two writes are atomic (one-at-a-time invariant).
    // The partial unique index is a belt-and-suspenders DB-level guard; the
    // transaction ensures no partial state is visible if the second write fails.
    const now = new Date();
    const initialMs = parseImpersonationEnvInt('IMPERSONATION_INITIAL_DURATION_MIN', 60) * 60_000;

    // The audit write joins the same transaction so the forensic record is
    // always present if the session row commits — mirrors the end() pattern.
    const session = await this.dataSource.transaction(async (mgr) => {
      await mgr.update(ImpersonationSession, { adminUserId: input.adminUserId, endedAt: IsNull() }, { endedAt: now, endReason: 'revoked' });
      const saved = await mgr.save(ImpersonationSession, {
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

      await this.audit.auditPlatformAction(
        {
          actorUserId: input.adminUserId,
          actorRole: input.adminRole,
          action: 'platform.impersonation.started',
          targetOrgId: input.targetOrgId,
          targetResourceType: 'user',
          targetResourceId: input.targetUserId,
          impersonationSessionId: saved.id,
          metadata: { reason: input.reason, targetEmail: target.emailOrUserName, targetName: target.name },
        },
        mgr,
      );

      return saved;
    });

    return session;
  }

  async end(input: EndImpersonationInput): Promise<void> {
    const active = await this.sessionsReader.createQueryBuilder('s').where('s.adminUserId = :adminUserId', { adminUserId: input.adminUserId }).andWhere('s.endedAt IS NULL').getOne();
    if (!active) return; // idempotent

    const endedAt = new Date();

    // Wrap the session update + audit write in a transaction so the forensic
    // record is always consistent with the session state.
    await this.dataSource.transaction(async (mgr) => {
      await mgr.update(ImpersonationSession, active.id, {
        endedAt,
        endReason: input.endReason,
      });

      await this.audit.auditPlatformAction(
        {
          actorUserId: input.adminUserId,
          actorRole: input.adminRole,
          action: 'platform.impersonation.ended',
          targetOrgId: active.targetOrgId,
          targetResourceType: 'user',
          targetResourceId: active.targetUserId,
          impersonationSessionId: active.id,
          metadata: { endReason: input.endReason },
        },
        mgr,
      );
    });
  }

  async getCurrent(adminUserId: string): Promise<ImpersonationCurrentDTO | null> {
    // As in ImpersonationContextMiddleware: a session that ran out counts no more, though the sweeper closes it only later.
    const active = await this.sessionsReader.createQueryBuilder('s').where('s.adminUserId = :adminUserId', { adminUserId }).andWhere('s.endedAt IS NULL').andWhere('s.expiresAt > NOW()').getOne();
    if (!active) return null;

    const [target, org] = await Promise.all([this.users.findOne({ where: { userId: active.targetUserId } }), this.orgs.findOne({ where: { organizationId: active.targetOrgId } })]);
    if (!target || !org) return null;

    return {
      session: this.toSessionDTO(active),
      targetUser: { emailOrUserName: target.emailOrUserName, name: target.name },
      targetOrg: { name: org.name, externalOrgId: org.externalOrgId },
    };
  }

  async listHistory(input: ListHistoryInput): Promise<ImpersonationHistoryListDTO> {
    const limit = Math.min(input.limit ?? 50, 200);
    const qb = this.sessionsReader.createQueryBuilder('s');
    if (input.adminUserId) qb.andWhere('s.adminUserId = :a', { a: input.adminUserId });
    if (input.targetOrgId) qb.andWhere('s.targetOrgId = :o', { o: input.targetOrgId });
    if (input.since) qb.andWhere('s.startedAt >= :since', { since: new Date(input.since) });
    if (input.until) qb.andWhere('s.startedAt <= :until', { until: new Date(input.until) });
    if (input.cursor) {
      const c = decodeStartedAtCursor(input.cursor);
      if (c) qb.andWhere('(s.startedAt, s.id) < (:cAt, :cId)', { cAt: c.startedAt, cId: c.id });
    }
    qb.orderBy('s.startedAt', 'DESC')
      .addOrderBy('s.id', 'DESC')
      .limit(limit + 1);

    const rows = await qb.getMany();
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    if (page.length === 0) return { items: [], nextCursor: null };

    const userIds = [...new Set(page.flatMap((r) => [r.adminUserId, r.targetUserId]))];
    const orgIds = [...new Set(page.map((r) => r.targetOrgId))];
    const sessionIds = page.map((r) => r.id);

    const [users, orgs, elevCounts] = await Promise.all([
      this.users.find({ where: { userId: In(userIds) } }),
      this.orgs.find({ where: { organizationId: In(orgIds) } }),
      this.elevations.createQueryBuilder('e').select('e.sessionId', 'sessionId').addSelect('COUNT(*)', 'count').where('e.sessionId IN (:...sessionIds)', { sessionIds }).groupBy('e.sessionId').getRawMany<{ sessionId: string; count: string }>(),
    ]);

    const userMap = new Map(users.map((u) => [u.userId, { emailOrUserName: u.emailOrUserName, name: u.name }]));
    const orgMap = new Map(orgs.map((o) => [o.organizationId, { name: o.name, externalOrgId: o.externalOrgId }]));
    const countMap = new Map(elevCounts.map((c) => [c.sessionId, Number(c.count)]));

    const items = page.map((s) => ({
      session: this.toSessionDTO(s),
      admin: userMap.get(s.adminUserId) ?? { emailOrUserName: '<unknown>', name: '<unknown>' },
      targetUser: userMap.get(s.targetUserId) ?? { emailOrUserName: '<unknown>', name: '<unknown>' },
      targetOrg: orgMap.get(s.targetOrgId) ?? { name: '<unknown>', externalOrgId: null },
      elevationCount: countMap.get(s.id) ?? 0,
    }));

    const last = page[page.length - 1];
    const nextCursor = hasMore && last ? encodeStartedAtCursor(last.startedAt, last.id) : null;
    return { items, nextCursor };
  }

  async getSessionDetail(sessionId: string): Promise<ImpersonationSessionDetailDTO> {
    const session = await this.sessionsReader.createQueryBuilder('s').where('s.id = :id', { id: sessionId }).getOne();
    if (!session) throw new NotFoundException({ code: 'IMPERSONATION_SESSION_NOT_FOUND' });

    const elevations = await this.elevations.find({
      where: { sessionId },
      order: { requestedAt: 'ASC' },
    });

    return {
      session: this.toSessionDTO(session),
      elevations: elevations.map((e): ImpersonationElevationDTO => ({
        id: e.id,
        sessionId: e.sessionId,
        requestedAt: e.requestedAt.toISOString(),
        method: e.method,
        route: e.route,
        routeParams: e.routeParams,
        reason: e.reason,
        outcome: e.outcome,
      })),
    };
  }

  private toSessionDTO(s: ImpersonationSession): ImpersonationSessionDTO {
    return {
      id: s.id,
      adminUserId: s.adminUserId,
      targetUserId: s.targetUserId,
      targetOrgId: s.targetOrgId,
      reason: s.reason,
      startedAt: s.startedAt.toISOString(),
      expiresAt: s.expiresAt.toISOString(),
      lastActivityAt: s.lastActivityAt.toISOString(),
      endedAt: s.endedAt?.toISOString() ?? null,
      endReason: s.endReason,
    };
  }
}

function encodeStartedAtCursor(startedAt: Date, id: string): string {
  return Buffer.from(JSON.stringify({ s: startedAt.toISOString(), i: id })).toString('base64url');
}
function decodeStartedAtCursor(cursor: string): { startedAt: Date; id: string } | null {
  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf8');
    const obj: unknown = JSON.parse(raw);
    if (typeof obj !== 'object' || obj === null) return null;
    const rec = obj as Record<string, unknown>;
    if (typeof rec.s !== 'string' || typeof rec.i !== 'string') return null;
    return { startedAt: new Date(rec.s), id: rec.i };
  } catch {
    return null;
  }
}
