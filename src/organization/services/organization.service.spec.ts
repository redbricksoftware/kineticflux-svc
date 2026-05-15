import { ConflictException, NotFoundException } from '@nestjs/common';
import { Organization, RoleMembership } from '@kineticflux/shared-dto';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { OrganizationService } from './organization.service';
import { TokenSvcProvisioningService } from '../../token-svc/services/token-svc-provisioning.service';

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
    const sut = new OrganizationService(orgRepo, orgReadRepo, membershipReadRepo, tokenSvcProvisioning);
    return { sut, orgRepo, orgReadRepo, membershipReadRepo, tokenSvcProvisioning };
  }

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
    const sut = new OrganizationService(orgRepo, orgReadRepo, membershipReadRepo, makeProvisioningStub());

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
    const sut = new OrganizationService(orgRepo, orgReadRepo, membershipReadRepo, makeProvisioningStub());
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
    const sut = new OrganizationService(orgRepo, orgReadRepo, membershipReadRepo, makeProvisioningStub());

    await sut.update('org-A', { flowFailureContacts: ['oncall@acme.com', 'eng@acme.com'] });

    expect(orgRepo.update).toHaveBeenCalledWith({ organizationId: 'org-A' }, expect.objectContaining({ flowFailureContacts: ['oncall@acme.com', 'eng@acme.com'] }));
  });

  it('update does not include flowFailureContacts in patch when field is absent from dto', async () => {
    const org: Organization = { organizationId: 'org-A', name: 'A', slug: 'a', isActive: true, flowFailureContacts: ['existing@acme.com'] } as unknown as Organization;
    const orgRepo = repoStub<Organization>([]);
    const orgReadRepo = repoStub<Organization>([org]);
    const membershipReadRepo = repoStub<RoleMembership>([]);
    const sut = new OrganizationService(orgRepo, orgReadRepo, membershipReadRepo, makeProvisioningStub());

    await sut.update('org-A', { name: 'Renamed' });

    const patchArg = (orgRepo.update as jest.Mock).mock.calls[0][1];
    expect(patchArg).not.toHaveProperty('flowFailureContacts');
  });
});
