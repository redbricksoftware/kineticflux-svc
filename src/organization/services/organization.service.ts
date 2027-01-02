import { getImpersonationContext } from '../../platform/helpers/impersonationContext.als.js';
import { ConflictException, ForbiddenException, Injectable, InternalServerErrorException, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ListOrgsQueryDTO, ListOrgsResponseDTO, Organization, OrganizationSummaryDTO, PermissionENUM, RoleMembership, UpdateOrganizationDTO } from '@kineticflux/shared-dto';
import { DataSource, type EntityManager, QueryFailedError, Repository } from 'typeorm';
import { InjectDataSource } from '@nestjs/typeorm';
import type { ActingPerson, RequestUser } from '../../auth/decorators/user.decorator.js';
import { TokenSvcProvisioningService } from '../../token-svc/services/token-svc-provisioning.service.js';
import { PlatformAuditLogService } from '../../platform/services/platformAuditLog.service.js';
import { rejectNulls } from '../../shared/rejectNulls.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { auditActorFields, type AuditActor } from '../../auth/helpers/auditActor.js';
import type { CreateOrganizationWithOwnerDTO } from '../dto/firstOwner.dto.js';
import { type FirstOwner, FirstOwnerService } from './firstOwner.service.js';
import { OrganizationLimitService } from './organizationLimit.service.js';

const PLATFORM_VIEW_PERMS: ReadonlySet<PermissionENUM> = new Set([PermissionENUM.PLATFORM_ADMIN, PermissionENUM.SUPER_ADMIN_SUPER_ADMIN]);
const DEFAULT_ORG_PAGE_SIZE = 20;

function toOrgSummary(o: Organization, memberCount: number): OrganizationSummaryDTO {
  return {
    organizationId: o.organizationId,
    name: o.name,
    slug: o.slug,
    isActive: o.isActive,
    memberCount,
    createdAt: (o.standardFields?.createdDate ?? new Date(0)).toISOString(),
  };
}

function deriveSlug(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

/** svc-23-F3: translate a Postgres unique-violation (23505) into a 409 ConflictException. */
function rethrowSlugConflict(err: unknown, slug: string): never {
  if (err instanceof QueryFailedError && (err as QueryFailedError & { code?: string }).code === '23505') {
    throw new ConflictException(`Organization slug already taken: ${slug}`);
  }
  throw err;
}

function deriveActorPlatformRole(actor: RequestUser): 'PLATFORM_ADMIN' | 'SUPER_ADMIN' | undefined {
  const platformEntry = (actor.userPermissions ?? []).find((e) => e.organizationId === null);
  if (!platformEntry) return undefined;
  if (platformEntry.permissions.includes(PermissionENUM.SUPER_ADMIN_SUPER_ADMIN)) return 'SUPER_ADMIN';
  if (platformEntry.permissions.includes(PermissionENUM.PLATFORM_ADMIN)) return 'PLATFORM_ADMIN';
  return undefined;
}

@Injectable()
export class OrganizationService {
  private readonly logger = new Logger(OrganizationService.name);

  constructor(
    @InjectRepository(Organization)
    private readonly orgRepo: Repository<Organization>,
    @InjectRepository(Organization, 'read')
    private readonly orgReadRepo: Repository<Organization>,
    @InjectRepository(RoleMembership, 'read')
    private readonly membershipReadRepo: Repository<RoleMembership>,
    private readonly tokenSvcProvisioning: TokenSvcProvisioningService,
    @InjectDataSource()
    private readonly dataSource: DataSource,
    private readonly platformAuditLog: PlatformAuditLogService,
    private readonly events: KFEventEmitterV2,
    private readonly firstOwner: FirstOwnerService,
    private readonly limit: OrganizationLimitService,
  ) {}

  /** During an impersonation `user` is the target, and only the organization of the session is listed, as for every other request (svc-085-01, svc-1008-03). */
  async list(user: ActingPerson, query: ListOrgsQueryDTO = {}): Promise<ListOrgsResponseDTO> {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? DEFAULT_ORG_PAGE_SIZE;

    const isPlatform = (user.userPermissions ?? []).some((e) => e.organizationId === null && e.permissions.some((p) => PLATFORM_VIEW_PERMS.has(p)));

    let visibleOrgIds: string[] | null = null; // null = unrestricted (platform admin)
    if (!isPlatform) {
      // Identity-layer roll-up: "which orgs is THIS user a member of?" is
      // inherently cross-org — a single user can belong to many orgs and the
      // whole point of the lookup is to enumerate them. Use the @cross-org
      // marker so the dev-only installMissingOrgFilterGuard doesn't reject
      // this PK-on-userId SELECT against the tenant-scoped role_memberships
      // table. See meta task on org-filter-guard PK-lookup pattern (4th
      // instance in this audit; same fix shape as RunEventsConsumer).
      const memberships = await this.membershipReadRepo
        .createQueryBuilder('rm')
        .comment('@cross-org: user-scoped membership roll-up; identity layer enumerates orgs the user belongs to.')
        .where('rm.userId = :userId AND rm.isActive = :isActive', { userId: user.sub, isActive: true })
        .getMany();
      const session = getImpersonationContext();
      visibleOrgIds = Array.from(new Set(memberships.map((m) => m.organizationId).filter((id): id is string => typeof id === 'string' && (!session || id === session.effectiveOrgId))));
      if (visibleOrgIds.length === 0) {
        return { items: [], total: 0, page, pageSize };
      }
    }

    // Defensive backstop (svc-auth-rbac-3): GET /organizations is @NoPermissionCheck()
    // (not :orgId-scoped) so PermissionsRESTGuard can't gate it — the ONLY tenant
    // isolation boundary is `visibleOrgIds`. A regression that left `visibleOrgIds`
    // null for a non-platform user (e.g. an early return that skipped the membership
    // roll-up) would run the unfiltered query and leak every org. Fail loudly rather
    // than leak. The happy path already sets visibleOrgIds to a (possibly empty)
    // array and empty short-circuits above, so this branch is unreachable today.
    if (!isPlatform && visibleOrgIds === null) {
      throw new InternalServerErrorException('Organization visibility invariant violated');
    }

    const qb = this.orgReadRepo.createQueryBuilder('o');

    if (visibleOrgIds !== null) {
      qb.andWhere('o.organizationId IN (:...visibleOrgIds)', { visibleOrgIds });
    }

    if (query.search) {
      // SECURITY (audit svc-M6): escape LIKE metacharacters so a `%` or `_`
      // in user input can't broaden the match. Use `~` as the ESCAPE
      // character to avoid backslash-quoting subtleties between JS and SQL.
      const escaped = query.search.toLowerCase().replace(/[~%_]/g, '~$&');
      qb.andWhere("(LOWER(o.name) LIKE :q ESCAPE '~' OR LOWER(o.slug) LIKE :q ESCAPE '~')", { q: `%${escaped}%` });
    }

    if (query.isActive === 'true') qb.andWhere('o.isActive = true');
    if (query.isActive === 'false') qb.andWhere('o.isActive = false');

    qb.orderBy('o.name', 'ASC').addOrderBy('o.organizationId', 'ASC');
    qb.skip((page - 1) * pageSize).take(pageSize);

    const [rows, total] = await qb.getManyAndCount();
    const counts = await this.fetchMemberCounts(rows.map((r) => r.organizationId));

    return {
      items: rows.map((o) => toOrgSummary(o, counts.get(o.organizationId) ?? 0)),
      total,
      page,
      pageSize,
    };
  }

  /** Active membership count per org, for the supplied org IDs. */
  private async fetchMemberCounts(orgIds: string[]): Promise<Map<string, number>> {
    if (orgIds.length === 0) return new Map();
    const rows = await this.membershipReadRepo
      .createQueryBuilder('rm')
      .select('rm.organizationId', 'organizationId')
      .addSelect('COUNT(DISTINCT rm.userId)', 'memberCount')
      .where('rm.organizationId IN (:...orgIds)', { orgIds })
      .andWhere('rm.isActive = true')
      .groupBy('rm.organizationId')
      .getRawMany<{ organizationId: string; memberCount: string }>();
    const out = new Map<string, number>();
    for (const r of rows) out.set(r.organizationId, Number(r.memberCount));
    return out;
  }

  async get(organizationId: string): Promise<Organization> {
    const row = await this.orgReadRepo.findOne({ where: { organizationId } });
    if (!row) throw new NotFoundException(`Organization not found: ${organizationId}`);
    return row;
  }

  async create(dto: CreateOrganizationWithOwnerDTO, actor: AuditActor): Promise<Organization> {
    const slug = dto.slug ?? deriveSlug(dto.name);
    // svc-23-F3: the read-replica check of the slug is best-effort; a concurrent create
    // with the same slug can still race past it and hit the unique index.  Catch
    // the Postgres 23505 unique-violation and surface it as a clean 409 instead
    // of an opaque 500.
    const { org, owner } = await this.dataSource
      .transaction(async (em): Promise<{ org: Organization; owner?: FirstOwner }> => {
        // Before the slug: another slug would not help who may not create an organization.
        await this.limit.assertRoomForOne(em);
        const collision = await this.orgReadRepo.findOne({ where: { slug } });
        if (collision) throw new ConflictException(`Organization slug already taken: ${slug}`);
        const created = await em.save(Organization, em.create(Organization, { name: dto.name, slug, isActive: true }));
        // In the same transaction: an owner who cannot be named leaves no organization behind.
        return { org: created, owner: dto.firstOwnerEmail ? await this.firstOwner.nameIn(em, created.organizationId, dto.firstOwnerEmail, actor) : undefined };
      })
      .catch((err: unknown) => rethrowSlugConflict(err, slug));
    this.announceCreated(org, actor);
    if (owner) await this.firstOwner.announce(owner, actor);
    return org;
  }

  /** The organization of a new installation, owned by its first account. Inside the caller's transaction; call `announceCreated` once that has committed. */
  async createFor(em: EntityManager, name: string, ownerUserId: string): Promise<Organization> {
    await this.limit.assertRoomForOne(em);
    // A name can have no letter that fits into an address.
    const org = await em.save(Organization, em.create(Organization, { name, slug: deriveSlug(name) || 'organization', isActive: true }));
    await this.firstOwner.ownNewInstallation(em, org.organizationId, ownerUserId);
    return org;
  }

  announceCreated(org: Organization, actor: AuditActor): void {
    // Fire-and-forget — provisioning failure is logged but must not fail org creation.
    void this.tokenSvcProvisioning.provisionOrg(org);
    // SECURITY (audit svc-platform-proxies HIGH-3): emit creation event so downstream
    // listeners (billing, run-dispatch gate, SSE) see the org lifecycle.
    this.events.emit('organization.created', {
      organizationId: org.organizationId,
      name: org.name,
      slug: org.slug,
      ...auditActorFields(actor),
    });
  }

  async update(actor: RequestUser, organizationId: string, dto: UpdateOrganizationDTO): Promise<Organization> {
    rejectNulls(dto, ['name', 'slug', 'isActive', 'flowFailureContacts']);
    const currentOrg = await this.get(organizationId);

    // Guard: externalOrgId can only be set/cleared by platform admins.
    let actorPlatformRole: 'PLATFORM_ADMIN' | 'SUPER_ADMIN' | undefined;
    if (dto.externalOrgId !== undefined) {
      actorPlatformRole = deriveActorPlatformRole(actor);
      if (actorPlatformRole === undefined) {
        throw new ForbiddenException('externalOrgId can only be set by platform admins.');
      }
    }

    if (dto.slug) {
      const collision = await this.orgReadRepo.findOne({
        where: { slug: dto.slug },
      });
      if (collision && collision.organizationId !== organizationId) {
        throw new ConflictException(`Organization slug already taken: ${dto.slug}`);
      }
    }

    const patch: { name?: string; slug?: string; isActive?: boolean; flowFailureContacts?: string[]; externalOrgId?: string | null } = {};
    if (dto.name !== undefined) patch.name = dto.name;
    if (dto.slug !== undefined) patch.slug = dto.slug;
    if (dto.isActive !== undefined) patch.isActive = dto.isActive;
    if (dto.flowFailureContacts !== undefined) patch.flowFailureContacts = dto.flowFailureContacts;
    if (dto.externalOrgId !== undefined) patch.externalOrgId = dto.externalOrgId;

    const previousExternalOrgId = currentOrg.externalOrgId ?? null;
    const externalOrgIdChanged = dto.externalOrgId !== undefined && previousExternalOrgId !== (dto.externalOrgId ?? null);

    if (!actorPlatformRole) {
      actorPlatformRole = deriveActorPlatformRole(actor);
    }
    const auditRole = actorPlatformRole ?? 'ORG_ADMIN';

    const changedFields = Object.keys(patch);

    // svc-23-F3: wrap the UPDATE inside a catch so a concurrent slug rename that
    // races past the replica-lag read above surfaces as a 409, not a 500.
    await this.dataSource
      .transaction(async (mgr) => {
        if (dto.isActive !== undefined) await this.applySuspension(mgr, organizationId, dto.isActive, actorPlatformRole !== undefined);
        await mgr.update(Organization, { organizationId }, patch);

        await this.platformAuditLog.auditPlatformAction(
          {
            actorUserId: actor.sub,
            actorRole: auditRole,
            action: 'organization.updated',
            targetOrgId: organizationId,
            targetResourceType: 'organization',
            targetResourceId: organizationId,
            metadata: { fields: changedFields, organizationId },
          },
          mgr,
        );

        if (externalOrgIdChanged) {
          await this.platformAuditLog.auditPlatformAction(
            {
              actorUserId: actor.sub,
              actorRole: actorPlatformRole!,
              action: 'platform.externalOrgId.updated',
              targetOrgId: organizationId,
              targetResourceType: 'organization',
              targetResourceId: organizationId,
              metadata: { from: previousExternalOrgId, to: dto.externalOrgId ?? null },
            },
            mgr,
          );
        }
      })
      .catch((err: unknown) => {
        if (dto.slug) rethrowSlugConflict(err, dto.slug);
        throw err;
      });

    this.events.emit('organization.updated', {
      organizationId,
      fields: changedFields,
      actorUserId: actor.sub,
    });

    return this.get(organizationId);
  }

  /**
   * An organization may suspend itself and lift that again, but a suspension made
   * by platform staff is lifted by staff only (ruling D33, svc-903-02). Staff who
   * suspend an organization that had suspended itself take the suspension over.
   * Both statements lock the row, so the later of two requests sees the earlier.
   */
  private async applySuspension(mgr: EntityManager, organizationId: string, isActive: boolean, byStaff: boolean): Promise<void> {
    if (byStaff) {
      await mgr.query(`UPDATE "organizations" SET "staffSuspendedAt" = CASE WHEN $2 THEN NULL ELSE COALESCE("staffSuspendedAt", now()) END WHERE "organizationId" = $1`, [organizationId, isActive]);
      return;
    }
    if (!isActive) return;
    const [row]: Array<{ byStaff: boolean } | undefined> = await mgr.query(`SELECT "staffSuspendedAt" IS NOT NULL AS "byStaff" FROM "organizations" WHERE "organizationId" = $1 FOR NO KEY UPDATE`, [organizationId]);
    if (row?.byStaff) {
      throw new ForbiddenException({ code: 'SUSPENDED_BY_STAFF', message: 'This organization was suspended by the platform. Contact support to have it reactivated.' });
    }
  }

  // SECURITY (audit svc-platform-proxies HIGH-3 + LOW): added `actorUserId` param so
  // the audit log has a traceable identity for this irreversible operation.
  async softDelete(organizationId: string, actorUserId: string): Promise<void> {
    // Guard: load org first so we throw 404 before writing any audit entry.
    await this.get(organizationId);

    // svc-23-F4: perform the soft-delete FIRST, then write the audit row.
    // The original ordering wrote the audit entry before the delete; if the
    // softDelete call threw, the audit trail would record a deletion that never
    // happened (phantom audit row). "Do the destructive op, then log it" is the
    // correct audit invariant — if the audit write fails the operation still
    // succeeded and is surfaced through the auditPlatformAction error log.
    // The members' tokens go with it: they carry the rights that they had there. (svc-073-02)
    await this.dataSource.transaction(async (mgr) => {
      // The members before the organization and in the order of their ids, as keepAnAdministrator
      // does it, or the two wait for each other. (svc-973-02)
      await mgr.query(`SELECT 1 FROM "users" WHERE "userId" IN (SELECT "userId" FROM "role_memberships" WHERE "organizationId" = $1 AND "isActive") ORDER BY "userId" FOR NO KEY UPDATE`, [organizationId]);
      await mgr.softDelete(Organization, { organizationId });
      await mgr.query(`UPDATE "users" SET "tokenVersion" = "tokenVersion" + 1 WHERE "userId" IN (SELECT "userId" FROM "role_memberships" WHERE "organizationId" = $1 AND "isActive")`, [organizationId]);
    });

    // Audit on success. A failure here is logged but must not resurrect the org.
    try {
      await this.platformAuditLog.auditPlatformAction({
        actorUserId,
        actorRole: 'PLATFORM_ADMIN',
        action: 'organization.deleted',
        targetOrgId: organizationId,
        targetResourceType: 'organization',
        targetResourceId: organizationId,
        metadata: { organizationId },
      });
    } catch (auditErr) {
      // Log the audit failure but swallow it — the org is already deleted.
      // A missing audit row is preferable to a confusing half-success 500.
      this.logger.error('softDelete: audit write failed after successful soft-delete', { organizationId, actorUserId, err: auditErr });
    }

    this.events.emit('organization.deleted', { organizationId, actorUserId });
  }
}
