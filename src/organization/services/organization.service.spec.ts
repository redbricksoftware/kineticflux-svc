import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Organization, RoleMembership } from '@kineticflux/shared-dto';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { EntityManager, Repository } from 'typeorm';
import { OrganizationService } from './organization.service.js';
import { TokenSvcProvisioningService } from '../../token-svc/services/token-svc-provisioning.service.js';
import { PlatformAuditLogService } from '../../platform/services/platformAuditLog.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';

function matchWhere(row: any, where: any): boolean {
  return Object.entries(where).every(([k, v]: [string, any]) => {
    if (v && typeof v === 'object' && '_type' in v && v._type === 'in') {
      return Array.isArray(v._value) && v._value.includes(row[k]);
    }
    return row[k] === v;
  });
}

type QbResult<T> = { rows: T[]; total: number; raw?: unknown[] };

interface RecordingQb<T> {
  whereClauses: Array<{ sql: string; params?: Record<string, unknown> }>;
  skipValue?: number;
  takeValue?: number;
  result: QbResult<T>;
  // chainable methods
  andWhere: jest.Mock;
  where: jest.Mock;
  orderBy: jest.Mock;
  addOrderBy: jest.Mock;
  skip: jest.Mock;
  take: jest.Mock;
  select: jest.Mock;
  addSelect: jest.Mock;
  innerJoin: jest.Mock;
  leftJoin: jest.Mock;
  groupBy: jest.Mock;
  setParameters: jest.Mock;
  comment: jest.Mock;
  getQuery: jest.Mock;
  getParameters: jest.Mock;
  getMany: jest.Mock;
  getManyAndCount: jest.Mock;
  getRawMany: jest.Mock;
}

function makeQb<T>(result: QbResult<T>): RecordingQb<T> {
  const self: any = {
    whereClauses: [],
    result,
  };
  const recordWhere = (sql: string, params?: Record<string, unknown>) => {
    self.whereClauses.push({ sql, params });
    return self;
  };
  self.where = jest.fn((sql: string, params?: Record<string, unknown>) => recordWhere(sql, params));
  self.andWhere = jest.fn((sql: string, params?: Record<string, unknown>) => recordWhere(sql, params));
  self.orderBy = jest.fn(() => self);
  self.addOrderBy = jest.fn(() => self);
  self.skip = jest.fn((n: number) => {
    self.skipValue = n;
    return self;
  });
  self.take = jest.fn((n: number) => {
    self.takeValue = n;
    return self;
  });
  self.select = jest.fn(() => self);
  self.addSelect = jest.fn(() => self);
  self.innerJoin = jest.fn(() => self);
  self.leftJoin = jest.fn(() => self);
  self.groupBy = jest.fn(() => self);
  self.setParameters = jest.fn(() => self);
  self.comment = jest.fn(() => self);
  self.getQuery = jest.fn(() => '(SUBQUERY)');
  self.getParameters = jest.fn(() => ({}));
  self.getMany = jest.fn(async () => self.result.rows);
  self.getManyAndCount = jest.fn(async () => [self.result.rows, self.result.total] as const);
  self.getRawMany = jest.fn(async () => self.result.raw ?? []);
  return self;
}

function repoStub<T>(rows: T[], qbResults: Array<QbResult<T>> = []): Repository<T> & { rows: T[]; qbCalls: Array<RecordingQb<T>> } {
  const qbCalls: Array<RecordingQb<T>> = [];
  const out: any = { rows, qbCalls };
  out.find = jest.fn(async (opts?: any) => {
    if (!opts?.where) return rows;
    return rows.filter((r: any) => matchWhere(r, opts.where));
  });
  out.findOne = jest.fn(async (opts: any) => rows.find((r: any) => matchWhere(r, opts.where)) ?? null);
  out.save = jest.fn(async (e: any) => {
    rows.push(e);
    return e;
  });
  out.create = jest.fn((d: any) => ({ ...d }));
  out.update = jest.fn(async () => ({ affected: 1 }));
  out.softDelete = jest.fn(async () => ({ affected: 1 }));
  out.createQueryBuilder = jest.fn((_alias?: string) => {
    const next = qbResults.shift() ?? { rows, total: rows.length };
    const qb = makeQb<T>(next);
    qbCalls.push(qb);
    return qb;
  });
  return out;
}

/** Build a fake DataSource whose transaction() calls the callback with a mock EntityManager */
function makeDataSourceStub() {
  const mgr: Partial<EntityManager> = {
    update: jest.fn().mockResolvedValue({ affected: 1 }),
    save: jest.fn().mockResolvedValue({}),
  };
  const dataSource = {
    transaction: jest.fn(async (cb: (m: EntityManager) => Promise<any>) => cb(mgr as EntityManager)),
  };
  return { dataSource, mgr: mgr as jest.Mocked<Pick<EntityManager, 'update' | 'save'>> & EntityManager };
}

function makePlatformAuditLogStub(): PlatformAuditLogService {
  return { auditPlatformAction: jest.fn().mockResolvedValue(undefined) } as unknown as PlatformAuditLogService;
}

function makeEventsStub(): KFEventEmitterV2 {
  return { emit: jest.fn().mockReturnValue(true), sendMessage: jest.fn().mockResolvedValue(undefined) } as unknown as KFEventEmitterV2;
}

describe('OrganizationService', () => {
  const orgs: Organization[] = [
    {
      organizationId: 'org-A',
      name: 'A',
      slug: 'a',
      isActive: true,
    } as Organization,
    {
      organizationId: 'org-B',
      name: 'B',
      slug: 'b',
      isActive: true,
    } as Organization,
  ];

  function makeProvisioningStub(): TokenSvcProvisioningService {
    return { provisionOrg: jest.fn().mockResolvedValue(undefined) } as unknown as TokenSvcProvisioningService;
  }

  function build(orgsArg = orgs, memberships: RoleMembership[] = [], orgQbResults: Array<QbResult<Organization>> = [], memberQbResults: Array<QbResult<RoleMembership>> = []) {
    const orgRepo = repoStub<Organization>([]);
    const orgReadRepo = repoStub<Organization>(orgsArg, orgQbResults);
    const membershipReadRepo = repoStub<RoleMembership>(memberships, memberQbResults);
    const tokenSvcProvisioning = makeProvisioningStub();
    const { dataSource, mgr } = makeDataSourceStub();
    const platformAuditLog = makePlatformAuditLogStub();
    const events = makeEventsStub();
    const sut = new OrganizationService(orgRepo, orgReadRepo, membershipReadRepo, tokenSvcProvisioning, dataSource as any, platformAuditLog, events);
    return { sut, orgRepo, orgReadRepo, membershipReadRepo, tokenSvcProvisioning, dataSource, mgr, platformAuditLog, events };
  }

  /** A platform admin actor (PLATFORM_ADMIN) */
  const platformAdminActor: RequestUser = {
    sub: 'u-admin',
    username: 'admin@example.com',
    tokenVersion: 0,
    userPermissions: [{ organizationId: null, permissions: [PermissionENUM.PLATFORM_ADMIN] }],
  };

  /** A super-admin actor */
  const superAdminActor: RequestUser = {
    sub: 'u-super',
    username: 'super@example.com',
    tokenVersion: 0,
    userPermissions: [{ organizationId: null, permissions: [PermissionENUM.SUPER_ADMIN_SUPER_ADMIN] }],
  };

  /** A regular org-scoped actor (no platform-level entry) */
  const regularActor: RequestUser = {
    sub: 'u-regular',
    username: 'user@example.com',
    tokenVersion: 0,
    userPermissions: [{ organizationId: 'org-A', permissions: [PermissionENUM.ORGANIZATION_UPDATE] }],
  };

  it('list returns ALL orgs when user has PLATFORM_ADMIN platform-level perm', async () => {
    const { sut, orgReadRepo } = build(orgs, [], [{ rows: orgs, total: 2 }], [{ rows: [], total: 0, raw: [] }]);
    const out = await sut.list({
      sub: 'u1',
      username: 'a@b',
      tokenVersion: 0,
      userPermissions: [{ organizationId: null, permissions: [PermissionENUM.PLATFORM_ADMIN] }],
    });
    expect(out.items.map((o) => o.organizationId)).toEqual(['org-A', 'org-B']);
    expect(out.total).toBe(2);
    expect(out.page).toBe(1);
    expect(out.pageSize).toBe(20);
    // Platform admin path doesn't restrict by visibleOrgIds — only the search/isActive filters can apply.
    const orgListQb = orgReadRepo.qbCalls[0];
    expect(orgListQb.whereClauses.some((w) => w.sql.includes('visibleOrgIds'))).toBe(false);
  });

  it('list returns ONLY orgs the user has active membership in', async () => {
    const memberships: RoleMembership[] = [{ userId: 'u1', organizationId: 'org-B', isActive: true } as RoleMembership];
    // Two membership-repo qb calls: first is the user-membership lookup (getMany),
    // second is the member-count aggregation (getRawMany). Supply both.
    const { sut, orgReadRepo } = build(
      orgs,
      memberships,
      [{ rows: [orgs[1]], total: 1 }],
      [
        { rows: memberships, total: 1 },
        { rows: [], total: 0, raw: [] },
      ],
    );
    const out = await sut.list({
      sub: 'u1',
      username: 'a@b',
      tokenVersion: 0,
      userPermissions: [
        {
          organizationId: 'org-B',
          permissions: [PermissionENUM.ORGANIZATION_READ],
        },
      ],
    });
    expect(out.items.map((o) => o.organizationId)).toEqual(['org-B']);
    const orgListQb = orgReadRepo.qbCalls[0];
    expect(orgListQb.whereClauses.find((w) => w.sql.includes('visibleOrgIds'))?.params).toEqual({ visibleOrgIds: ['org-B'] });
  });

  it('list short-circuits to empty envelope when non-platform user has no memberships', async () => {
    const { sut, orgReadRepo } = build([], []);
    const out = await sut.list({
      sub: 'u-noaccess',
      username: 'x@y',
      tokenVersion: 0,
      userPermissions: [],
    });
    expect(out).toEqual({ items: [], total: 0, page: 1, pageSize: 20 });
    expect(orgReadRepo.qbCalls).toHaveLength(0);
  });

  it('list applies search + isActive filters and pagination math', async () => {
    const { sut, orgReadRepo } = build(orgs, [], [{ rows: [orgs[0]], total: 1 }], [{ rows: [], total: 0, raw: [] }]);
    const out = await sut.list(
      {
        sub: 'p',
        username: 'p@p',
        tokenVersion: 0,
        userPermissions: [{ organizationId: null, permissions: [PermissionENUM.PLATFORM_ADMIN] }],
      },
      { search: 'AcMe', isActive: 'true', page: 2, pageSize: 5 },
    );
    expect(out.page).toBe(2);
    expect(out.pageSize).toBe(5);

    const qb = orgReadRepo.qbCalls[0];
    expect(qb.whereClauses.some((w) => w.params && w.params.q === '%acme%')).toBe(true);
    expect(qb.whereClauses.some((w) => w.sql === 'o.isActive = true')).toBe(true);
    expect(qb.skip).toHaveBeenCalledWith(5);
    expect(qb.take).toHaveBeenCalledWith(5);
  });

  it('list hydrates memberCount from active memberships', async () => {
    const { sut } = build(orgs, [], [{ rows: orgs, total: 2 }], [{ rows: [], total: 0, raw: [{ organizationId: 'org-A', memberCount: '3' }] }]);
    const out = await sut.list({
      sub: 'p',
      username: 'p@p',
      tokenVersion: 0,
      userPermissions: [{ organizationId: null, permissions: [PermissionENUM.PLATFORM_ADMIN] }],
    });
    const a = out.items.find((i) => i.organizationId === 'org-A');
    const b = out.items.find((i) => i.organizationId === 'org-B');
    expect(a?.memberCount).toBe(3);
    expect(b?.memberCount).toBe(0);
  });

  it('get throws 404 when missing', async () => {
    const { sut } = build([]);
    await expect(sut.get('missing')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('create derives slug from name when omitted', async () => {
    const orgRepo = repoStub<Organization>([]);
    const orgReadRepo = repoStub<Organization>([]);
    const membershipReadRepo = repoStub<RoleMembership>([]);
    const { dataSource } = makeDataSourceStub();
    const sut = new OrganizationService(orgRepo, orgReadRepo, membershipReadRepo, makeProvisioningStub(), dataSource as any, makePlatformAuditLogStub(), makeEventsStub());

    await sut.create({ name: 'Acme  Co' });

    const saved = (orgRepo.save as jest.Mock).mock.calls[0][0];
    expect(saved.slug).toBe('acme-co');
    expect(saved.name).toBe('Acme  Co');
  });

  it('create throws Conflict on slug collision', async () => {
    const { sut } = build([{ organizationId: 'org-A', slug: 'acme', name: 'X' } as Organization]);
    await expect(sut.create({ name: 'Whatever', slug: 'acme' })).rejects.toBeInstanceOf(ConflictException);
  });

  it('softDelete delegates to repo.softDelete', async () => {
    const orgRepo = repoStub<Organization>([]);
    const orgReadRepo = repoStub<Organization>([{ organizationId: 'org-A' } as Organization]);
    const membershipReadRepo = repoStub<RoleMembership>([]);
    const { dataSource } = makeDataSourceStub();
    const sut = new OrganizationService(orgRepo, orgReadRepo, membershipReadRepo, makeProvisioningStub(), dataSource as any, makePlatformAuditLogStub(), makeEventsStub());
    await sut.softDelete('org-A');
    expect(orgRepo.softDelete).toHaveBeenCalledWith({
      organizationId: 'org-A',
    });
  });

  it('update persists flowFailureContacts', async () => {
    const org: Organization = { organizationId: 'org-A', name: 'A', slug: 'a', isActive: true, flowFailureContacts: [] } as unknown as Organization;
    const orgRepo = repoStub<Organization>([]);
    const orgReadRepo = repoStub<Organization>([org]);
    const membershipReadRepo = repoStub<RoleMembership>([]);
    const { dataSource, mgr } = makeDataSourceStub();
    const sut = new OrganizationService(orgRepo, orgReadRepo, membershipReadRepo, makeProvisioningStub(), dataSource as any, makePlatformAuditLogStub(), makeEventsStub());

    await sut.update(regularActor, 'org-A', { flowFailureContacts: ['oncall@acme.com', 'eng@acme.com'] });

    expect(mgr.update).toHaveBeenCalledWith(Organization, { organizationId: 'org-A' }, expect.objectContaining({ flowFailureContacts: ['oncall@acme.com', 'eng@acme.com'] }));
  });

  it('update does not include flowFailureContacts in patch when field is absent from dto', async () => {
    const org: Organization = { organizationId: 'org-A', name: 'A', slug: 'a', isActive: true, flowFailureContacts: ['existing@acme.com'] } as unknown as Organization;
    const orgRepo = repoStub<Organization>([]);
    const orgReadRepo = repoStub<Organization>([org]);
    const membershipReadRepo = repoStub<RoleMembership>([]);
    const { dataSource, mgr } = makeDataSourceStub();
    const sut = new OrganizationService(orgRepo, orgReadRepo, membershipReadRepo, makeProvisioningStub(), dataSource as any, makePlatformAuditLogStub(), makeEventsStub());

    await sut.update(regularActor, 'org-A', { name: 'Renamed' });

    const patchArg = (mgr.update as jest.Mock).mock.calls[0][2];
    expect(patchArg).not.toHaveProperty('flowFailureContacts');
  });

  describe('update() — externalOrgId', () => {
    it('happy path: PLATFORM_ADMIN sets externalOrgId, audit log written', async () => {
      const org: Organization = { organizationId: 'org-A', name: 'A', slug: 'a', isActive: true, externalOrgId: null } as unknown as Organization;
      const { sut, dataSource, mgr, platformAuditLog, events } = build([org]);

      await sut.update(platformAdminActor, 'org-A', { externalOrgId: 'ACME-001' });

      // transaction was invoked
      expect(dataSource.transaction).toHaveBeenCalled();

      // mgr.update called with patch including externalOrgId
      expect(mgr.update).toHaveBeenCalledWith(Organization, { organizationId: 'org-A' }, expect.objectContaining({ externalOrgId: 'ACME-001' }));

      // general audit + externalOrgId-specific audit
      expect(platformAuditLog.auditPlatformAction).toHaveBeenCalledTimes(2);
      expect(platformAuditLog.auditPlatformAction).toHaveBeenCalledWith(
        expect.objectContaining({
          actorUserId: 'u-admin',
          actorRole: 'PLATFORM_ADMIN',
          action: 'organization.updated',
          metadata: expect.objectContaining({ fields: ['externalOrgId'], organizationId: 'org-A' }),
        }),
        mgr,
      );
      expect(platformAuditLog.auditPlatformAction).toHaveBeenCalledWith(
        expect.objectContaining({
          actorUserId: 'u-admin',
          actorRole: 'PLATFORM_ADMIN',
          action: 'platform.externalOrgId.updated',
          targetOrgId: 'org-A',
          targetResourceType: 'organization',
          targetResourceId: 'org-A',
          metadata: { from: null, to: 'ACME-001' },
        }),
        mgr,
      );

      // event emitted
      expect(events.emit).toHaveBeenCalledWith('organization.updated', expect.objectContaining({ organizationId: 'org-A', actorUserId: 'u-admin' }));
    });

    it('unchanged externalOrgId does NOT write externalOrgId-specific audit, but general audit still fires', async () => {
      const org: Organization = { organizationId: 'org-A', name: 'A', slug: 'a', isActive: true, externalOrgId: 'ACME-001' } as unknown as Organization;
      const { sut, platformAuditLog } = build([org]);

      await sut.update(platformAdminActor, 'org-A', { externalOrgId: 'ACME-001' });

      expect(platformAuditLog.auditPlatformAction).toHaveBeenCalledTimes(1);
      expect(platformAuditLog.auditPlatformAction).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'organization.updated' }),
        expect.anything(),
      );
    });

    it('clearing to null: update happens and audit records from→null', async () => {
      const org: Organization = { organizationId: 'org-A', name: 'A', slug: 'a', isActive: true, externalOrgId: 'ACME-001' } as unknown as Organization;
      const { sut, mgr, platformAuditLog } = build([org]);

      await sut.update(platformAdminActor, 'org-A', { externalOrgId: null });

      expect(mgr.update).toHaveBeenCalledWith(Organization, { organizationId: 'org-A' }, expect.objectContaining({ externalOrgId: null }));
      expect(platformAuditLog.auditPlatformAction).toHaveBeenCalledTimes(2);
      expect(platformAuditLog.auditPlatformAction).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'organization.updated' }),
        mgr,
      );
      expect(platformAuditLog.auditPlatformAction).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'platform.externalOrgId.updated',
          metadata: { from: 'ACME-001', to: null },
        }),
        mgr,
      );
    });

    it('non-platform actor setting externalOrgId → 403 ForbiddenException, no update applied', async () => {
      const org: Organization = { organizationId: 'org-A', name: 'A', slug: 'a', isActive: true, externalOrgId: null } as unknown as Organization;
      const { sut, mgr, platformAuditLog } = build([org]);

      await expect(sut.update(regularActor, 'org-A', { externalOrgId: 'ACME-001' })).rejects.toBeInstanceOf(ForbiddenException);

      expect(mgr.update).not.toHaveBeenCalled();
      expect(platformAuditLog.auditPlatformAction).not.toHaveBeenCalled();
    });

    it('SUPER_ADMIN actor: audit written with actorRole SUPER_ADMIN', async () => {
      const org: Organization = { organizationId: 'org-A', name: 'A', slug: 'a', isActive: true, externalOrgId: null } as unknown as Organization;
      const { sut, platformAuditLog } = build([org]);

      await sut.update(superAdminActor, 'org-A', { externalOrgId: 'EXT-999' });

      expect(platformAuditLog.auditPlatformAction).toHaveBeenCalledTimes(2);
      expect(platformAuditLog.auditPlatformAction).toHaveBeenCalledWith(expect.objectContaining({ actorRole: 'SUPER_ADMIN', action: 'organization.updated' }), expect.anything());
      expect(platformAuditLog.auditPlatformAction).toHaveBeenCalledWith(expect.objectContaining({ actorRole: 'SUPER_ADMIN', action: 'platform.externalOrgId.updated' }), expect.anything());
    });

    it('dto without externalOrgId: regular user can rename org, general audit written with ORG_ADMIN role', async () => {
      const org: Organization = { organizationId: 'org-A', name: 'A', slug: 'a', isActive: true, externalOrgId: null } as unknown as Organization;
      const { sut, mgr, platformAuditLog, events } = build([org]);

      await sut.update(regularActor, 'org-A', { name: 'Renamed Org' });

      expect(mgr.update).toHaveBeenCalledWith(Organization, { organizationId: 'org-A' }, expect.objectContaining({ name: 'Renamed Org' }));
      expect(platformAuditLog.auditPlatformAction).toHaveBeenCalledTimes(1);
      expect(platformAuditLog.auditPlatformAction).toHaveBeenCalledWith(
        expect.objectContaining({
          actorUserId: 'u-regular',
          actorRole: 'ORG_ADMIN',
          action: 'organization.updated',
          metadata: expect.objectContaining({ fields: ['name'] }),
        }),
        mgr,
      );
      expect(events.emit).toHaveBeenCalledWith('organization.updated', expect.objectContaining({ organizationId: 'org-A', fields: ['name'], actorUserId: 'u-regular' }));
    });
  });
});
