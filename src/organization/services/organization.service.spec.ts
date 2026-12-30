import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Organization, RoleMembership } from '@kineticflux/shared-dto';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { DataSource, EntityManager, Repository } from 'typeorm';
import type { FirstOwnerService } from './firstOwner.service.js';
import { OrganizationService } from './organization.service.js';
import type { OrganizationLimitService } from './organizationLimit.service.js';
import { TokenSvcProvisioningService } from '../../token-svc/services/token-svc-provisioning.service.js';
import { PlatformAuditLogService } from '../../platform/services/platformAuditLog.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';

/** TypeORM's `In([...])` operator serialises to `{ _type: 'in', _value: [...] }`. */
interface FindOperatorLike {
  _type: string;
  _value: unknown[];
}
function isInOperator(v: unknown): v is FindOperatorLike {
  return typeof v === 'object' && v !== null && '_type' in v && (v as FindOperatorLike)._type === 'in';
}

function matchWhere(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (isInOperator(v)) {
      return v._value.includes(row[k]);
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
  const self: RecordingQb<T> = {
    whereClauses: [],
    result,
    where: jest.fn(),
    andWhere: jest.fn(),
    orderBy: jest.fn(),
    addOrderBy: jest.fn(),
    skip: jest.fn(),
    take: jest.fn(),
    select: jest.fn(),
    addSelect: jest.fn(),
    innerJoin: jest.fn(),
    leftJoin: jest.fn(),
    groupBy: jest.fn(),
    setParameters: jest.fn(),
    comment: jest.fn(),
    getQuery: jest.fn(),
    getParameters: jest.fn(),
    getMany: jest.fn(),
    getManyAndCount: jest.fn(),
    getRawMany: jest.fn(),
  };
  const recordWhere = (sql: string, params?: Record<string, unknown>): RecordingQb<T> => {
    self.whereClauses.push({ sql, params });
    return self;
  };
  self.where.mockImplementation((sql: string, params?: Record<string, unknown>) => recordWhere(sql, params));
  self.andWhere.mockImplementation((sql: string, params?: Record<string, unknown>) => recordWhere(sql, params));
  self.orderBy.mockImplementation(() => self);
  self.addOrderBy.mockImplementation(() => self);
  self.skip.mockImplementation((n: number) => {
    self.skipValue = n;
    return self;
  });
  self.take.mockImplementation((n: number) => {
    self.takeValue = n;
    return self;
  });
  self.select.mockImplementation(() => self);
  self.addSelect.mockImplementation(() => self);
  self.innerJoin.mockImplementation(() => self);
  self.leftJoin.mockImplementation(() => self);
  self.groupBy.mockImplementation(() => self);
  self.setParameters.mockImplementation(() => self);
  self.comment.mockImplementation(() => self);
  self.getQuery.mockImplementation(() => '(SUBQUERY)');
  self.getParameters.mockImplementation(() => ({}));
  self.getMany.mockImplementation(() => Promise.resolve(self.result.rows));
  self.getManyAndCount.mockImplementation(() => Promise.resolve([self.result.rows, self.result.total] as const));
  self.getRawMany.mockImplementation(() => Promise.resolve(self.result.raw ?? []));
  return self;
}

type RepoStub<T extends object> = Repository<T> & {
  rows: T[];
  qbCalls: Array<RecordingQb<T>>;
  find: jest.Mock;
  findOne: jest.Mock;
  save: jest.Mock;
  create: jest.Mock;
  update: jest.Mock;
  softDelete: jest.Mock;
  createQueryBuilder: jest.Mock;
};

interface WhereOpts<T> {
  where?: Partial<Record<keyof T, unknown>>;
}

function repoStub<T extends object>(rows: T[], qbResults: Array<QbResult<T>> = []): RepoStub<T> {
  const qbCalls: Array<RecordingQb<T>> = [];
  const asRows = (r: T): Record<string, unknown> => r as Record<string, unknown>;
  const out = {
    rows,
    qbCalls,
    find: jest.fn((opts?: WhereOpts<T>) => {
      if (!opts?.where) return Promise.resolve(rows);
      return Promise.resolve(rows.filter((r) => matchWhere(asRows(r), opts.where as Record<string, unknown>)));
    }),
    findOne: jest.fn((opts: WhereOpts<T>) => Promise.resolve(rows.find((r) => matchWhere(asRows(r), opts.where ?? {})) ?? null)),
    save: jest.fn((e: T) => {
      rows.push(e);
      return Promise.resolve(e);
    }),
    create: jest.fn((d: Partial<T>) => ({ ...d })),
    update: jest.fn(() => Promise.resolve({ affected: 1 })),
    softDelete: jest.fn(() => Promise.resolve({ affected: 1 })),
    createQueryBuilder: jest.fn((_alias?: string) => {
      const next = qbResults.shift() ?? { rows, total: rows.length };
      const qb = makeQb<T>(next);
      qbCalls.push(qb);
      return qb;
    }),
  };
  return out as unknown as RepoStub<T>;
}

/**
 * Build a fake DataSource whose `transaction()` invokes the callback with a
 * mock EntityManager. The EntityManager's `update`/`save` are exposed as
 * standalone `jest.Mock` handles on the returned `mgr` so assertions reference
 * the handle directly (`mgr.update`) without tripping `unbound-method`.
 */
/**
 * Return the `argIndex`-th argument of the `callIndex`-th call to a `jest.Mock`,
 * typed as the caller-declared shape — avoids the `no-unsafe-member-access`
 * cascade from reading `mock.calls[0][0].field` (calls is `any[][]`).
 */
function callArg<T>(fn: jest.Mock, argIndex = 0, callIndex = 0): T {
  const call = fn.mock.calls[callIndex] as unknown[] | undefined;
  if (!call) throw new Error(`callArg: mock has no call at index ${callIndex}`);
  return call[argIndex] as T;
}

type TxCallback = (m: EntityManager) => Promise<unknown>;
interface DataSourceStub {
  dataSource: DataSource;
  mgr: { update: jest.Mock; save: jest.Mock; softDelete: jest.Mock; query: jest.Mock };
  // `transaction` exposed as a standalone handle so assertions reference it
  // directly without tripping `unbound-method` on the DataSource method.
  transaction: jest.Mock;
}
function makeDataSourceStub(): DataSourceStub {
  const mgr = {
    update: jest.fn(),
    save: jest.fn(),
    create: jest.fn((_entity: unknown, row: object) => row),
    softDelete: jest.fn(() => Promise.resolve({ affected: 1 })),
    query: jest.fn(() => Promise.resolve([])),
  };
  mgr.update.mockResolvedValue({ affected: 1 });
  mgr.save.mockImplementation((_entity: unknown, row: object) => Promise.resolve(row));
  const transaction: jest.Mock = jest.fn();
  transaction.mockImplementation((cb: TxCallback) => cb(mgr as unknown as EntityManager));
  const dataSource: DataSource = { transaction } as unknown as DataSource;
  return { dataSource, mgr, transaction };
}

// Stub types expose the asserted methods as plain `jest.Mock` handles (rather
// than the class's method type) so `expect(stub.method)` does not trip
// `unbound-method`, while still being injectable as the real service type.
type PlatformAuditLogStub = PlatformAuditLogService & { auditPlatformAction: jest.Mock };
type EventsStub = KFEventEmitterV2 & { emit: jest.Mock; sendMessage: jest.Mock };
type ProvisioningStub = TokenSvcProvisioningService & { provisionOrg: jest.Mock };

function makePlatformAuditLogStub(): PlatformAuditLogStub {
  return { auditPlatformAction: jest.fn().mockResolvedValue(undefined) } as unknown as PlatformAuditLogStub;
}

/** Naming a first owner is covered by test/first-owner.e2e-spec.ts. */
const noFirstOwner = {} as FirstOwnerService;

/** Covered by organizationLimit.service.spec.ts. */
const noLimit = { assertRoomForOne: () => Promise.resolve() } as unknown as OrganizationLimitService;

function makeEventsStub(): EventsStub {
  return { emit: jest.fn().mockReturnValue(true), sendMessage: jest.fn().mockResolvedValue(undefined) } as unknown as EventsStub;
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

  function makeProvisioningStub(): ProvisioningStub {
    return { provisionOrg: jest.fn().mockResolvedValue(undefined) } as unknown as ProvisioningStub;
  }

  function build(orgsArg = orgs, memberships: RoleMembership[] = [], orgQbResults: Array<QbResult<Organization>> = [], memberQbResults: Array<QbResult<RoleMembership>> = []) {
    const orgRepo = repoStub<Organization>([]);
    const orgReadRepo = repoStub<Organization>(orgsArg, orgQbResults);
    const membershipReadRepo = repoStub<RoleMembership>(memberships, memberQbResults);
    const tokenSvcProvisioning = makeProvisioningStub();
    const { dataSource, mgr, transaction } = makeDataSourceStub();
    const platformAuditLog = makePlatformAuditLogStub();
    const events = makeEventsStub();
    const sut = new OrganizationService(orgRepo, orgReadRepo, membershipReadRepo, tokenSvcProvisioning, dataSource, platformAuditLog, events, noFirstOwner, noLimit);
    return { sut, orgRepo, orgReadRepo, membershipReadRepo, tokenSvcProvisioning, dataSource, mgr, transaction, platformAuditLog, events };
  }

  /** A platform admin actor (PLATFORM_ADMIN) */
  const platformAdminActor: RequestUser = {
    sub: 'u-admin',
    username: 'admin@example.com',
    tokenVersion: 0,
    userPermissions: [{ organizationId: null, permissions: [PermissionENUM.PLATFORM_ADMIN] }],
    mustChangePassword: false,
  };

  /** A super-admin actor */
  const superAdminActor: RequestUser = {
    sub: 'u-super',
    username: 'super@example.com',
    tokenVersion: 0,
    userPermissions: [{ organizationId: null, permissions: [PermissionENUM.SUPER_ADMIN_SUPER_ADMIN] }],
    mustChangePassword: false,
  };

  /** A regular org-scoped actor (no platform-level entry) */
  const regularActor: RequestUser = {
    sub: 'u-regular',
    username: 'user@example.com',
    tokenVersion: 0,
    userPermissions: [{ organizationId: 'org-A', permissions: [PermissionENUM.ORGANIZATION_UPDATE] }],
    mustChangePassword: false,
  };

  it('list returns ALL orgs when user has PLATFORM_ADMIN platform-level perm', async () => {
    const { sut, orgReadRepo } = build(orgs, [], [{ rows: orgs, total: 2 }], [{ rows: [], total: 0, raw: [] }]);
    const out = await sut.list({
      sub: 'u1',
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

  it('list never leaks an org the non-platform user is NOT a member of (A,B member → C excluded) (svc-auth-rbac-3)', async () => {
    // User is a member of org-A and org-B but NOT org-C. The visibleOrgIds
    // filter must restrict the org query to [A,B] — org-C must never appear in
    // the IN(...) params, so it can't surface in the result.
    const orgsABC: Organization[] = [
      { organizationId: 'org-A', name: 'A', slug: 'a', isActive: true } as Organization,
      { organizationId: 'org-B', name: 'B', slug: 'b', isActive: true } as Organization,
      { organizationId: 'org-C', name: 'C', slug: 'c', isActive: true } as Organization,
    ];
    const memberships: RoleMembership[] = [{ userId: 'u1', organizationId: 'org-A', isActive: true } as RoleMembership, { userId: 'u1', organizationId: 'org-B', isActive: true } as RoleMembership];
    const { sut, orgReadRepo } = build(
      orgsABC,
      memberships,
      [{ rows: [orgsABC[0], orgsABC[1]], total: 2 }],
      [
        { rows: memberships, total: 2 },
        { rows: [], total: 0, raw: [] },
      ],
    );
    const out = await sut.list({
      sub: 'u1',
      userPermissions: [{ organizationId: 'org-A', permissions: [PermissionENUM.ORGANIZATION_READ] }],
    });
    expect(out.items.map((o) => o.organizationId).sort()).toEqual(['org-A', 'org-B']);
    expect(out.items.map((o) => o.organizationId)).not.toContain('org-C');
    const orgListQb = orgReadRepo.qbCalls[0];
    const visibleClause = orgListQb.whereClauses.find((w) => w.sql.includes('visibleOrgIds'));
    expect((visibleClause?.params?.visibleOrgIds as string[]).sort()).toEqual(['org-A', 'org-B']);
    expect(visibleClause?.params?.visibleOrgIds as string[]).not.toContain('org-C');
  });

  it('list short-circuits to empty envelope when non-platform user has no memberships', async () => {
    const { sut, orgReadRepo } = build([], []);
    const out = await sut.list({
      sub: 'u-noaccess',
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
    const { dataSource, mgr } = makeDataSourceStub();
    const sut = new OrganizationService(orgRepo, orgReadRepo, membershipReadRepo, makeProvisioningStub(), dataSource, makePlatformAuditLogStub(), makeEventsStub(), noFirstOwner, noLimit);

    await sut.create({ name: 'Acme  Co' }, { userId: 'u-super' });

    const saved = callArg<Organization>(mgr.save, 1);
    expect(saved.slug).toBe('acme-co');
    expect(saved.name).toBe('Acme  Co');
  });

  it('create throws Conflict on slug collision', async () => {
    const { sut } = build([{ organizationId: 'org-A', slug: 'acme', name: 'X' } as Organization]);
    await expect(sut.create({ name: 'Whatever', slug: 'acme' }, { userId: 'u-super' })).rejects.toBeInstanceOf(ConflictException);
  });

  it('create asks for room in the transaction, and creates nothing when it is refused', async () => {
    const { dataSource, mgr } = makeDataSourceStub();
    const events = makeEventsStub();
    const provisioning = makeProvisioningStub();
    const assertRoomForOne = jest.fn().mockRejectedValue(new ConflictException({ code: 'SINGLE_ORGANIZATION_ONLY' }));
    const limit = { assertRoomForOne } as unknown as OrganizationLimitService;
    const sut = new OrganizationService(repoStub<Organization>([]), repoStub<Organization>(orgs), repoStub<RoleMembership>([]), provisioning, dataSource, makePlatformAuditLogStub(), events, noFirstOwner, limit);

    // Also when the slug is taken: another slug would not help.
    await expect(sut.create({ name: 'A' }, { userId: 'u-super' })).rejects.toMatchObject({ response: { code: 'SINGLE_ORGANIZATION_ONLY' } });

    expect(assertRoomForOne).toHaveBeenCalledWith(mgr);
    expect(mgr.save).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalled();
    expect(provisioning.provisionOrg).not.toHaveBeenCalled();
  });

  it('softDelete deletes the organization and voids the tokens of its members in one transaction (svc-073-02)', async () => {
    const orgRepo = repoStub<Organization>([]);
    const orgReadRepo = repoStub<Organization>([{ organizationId: 'org-A' } as Organization]);
    const membershipReadRepo = repoStub<RoleMembership>([]);
    const { dataSource, mgr } = makeDataSourceStub();
    const sut = new OrganizationService(orgRepo, orgReadRepo, membershipReadRepo, makeProvisioningStub(), dataSource, makePlatformAuditLogStub(), makeEventsStub(), noFirstOwner, noLimit);
    await sut.softDelete('org-A', 'u-actor');
    expect(mgr.softDelete).toHaveBeenCalledWith(Organization, { organizationId: 'org-A' });
    expect(mgr.query).toHaveBeenCalledWith(expect.stringContaining('"tokenVersion" = "tokenVersion" + 1'), ['org-A']);
  });

  // ─── HIGH 3: softDelete audit log + event ─────────────────────────────

  it('softDelete writes an audit log entry', async () => {
    const orgRepo = repoStub<Organization>([]);
    const orgReadRepo = repoStub<Organization>([{ organizationId: 'org-A', name: 'A', slug: 'a', isActive: true } as Organization]);
    const membershipReadRepo = repoStub<RoleMembership>([]);
    const { dataSource } = makeDataSourceStub();
    const platformAuditLog = makePlatformAuditLogStub();
    const events = makeEventsStub();
    const sut = new OrganizationService(orgRepo, orgReadRepo, membershipReadRepo, makeProvisioningStub(), dataSource, platformAuditLog, events, noFirstOwner, noLimit);

    await sut.softDelete('org-A', 'u-actor');

    expect(platformAuditLog.auditPlatformAction).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: 'u-actor',
        action: 'organization.deleted',
        targetOrgId: 'org-A',
        targetResourceType: 'organization',
        targetResourceId: 'org-A',
      }),
    );
  });

  it('softDelete emits organization.deleted event', async () => {
    const orgRepo = repoStub<Organization>([]);
    const orgReadRepo = repoStub<Organization>([{ organizationId: 'org-A', name: 'A', slug: 'a', isActive: true } as Organization]);
    const membershipReadRepo = repoStub<RoleMembership>([]);
    const { dataSource } = makeDataSourceStub();
    const events = makeEventsStub();
    const sut = new OrganizationService(orgRepo, orgReadRepo, membershipReadRepo, makeProvisioningStub(), dataSource, makePlatformAuditLogStub(), events, noFirstOwner, noLimit);

    await sut.softDelete('org-A', 'u-actor');

    expect(events.emit).toHaveBeenCalledWith('organization.deleted', expect.objectContaining({ organizationId: 'org-A', actorUserId: 'u-actor' }));
  });

  it('softDelete throws 404 when org not found, no audit written', async () => {
    const orgRepo = repoStub<Organization>([]);
    const orgReadRepo = repoStub<Organization>([]); // empty — org-A not found
    const membershipReadRepo = repoStub<RoleMembership>([]);
    const { dataSource } = makeDataSourceStub();
    const platformAuditLog = makePlatformAuditLogStub();
    const sut = new OrganizationService(orgRepo, orgReadRepo, membershipReadRepo, makeProvisioningStub(), dataSource, platformAuditLog, makeEventsStub(), noFirstOwner, noLimit);

    await expect(sut.softDelete('org-A', 'u-actor')).rejects.toBeInstanceOf(NotFoundException);
    expect(platformAuditLog.auditPlatformAction).not.toHaveBeenCalled();
    expect(orgRepo.softDelete).not.toHaveBeenCalled();
  });

  // ─── HIGH 3: create event emission ────────────────────────────────────

  it('create emits organization.created event after save', async () => {
    const orgRepo = repoStub<Organization>([]);
    const orgReadRepo = repoStub<Organization>([]);
    const membershipReadRepo = repoStub<RoleMembership>([]);
    const { dataSource } = makeDataSourceStub();
    const events = makeEventsStub();
    const sut = new OrganizationService(orgRepo, orgReadRepo, membershipReadRepo, makeProvisioningStub(), dataSource, makePlatformAuditLogStub(), events, noFirstOwner, noLimit);

    await sut.create({ name: 'NewOrg' }, { userId: 'u-super' });

    expect(events.emit).toHaveBeenCalledWith('organization.created', expect.objectContaining({ name: 'NewOrg' }));
  });

  it('update persists flowFailureContacts', async () => {
    const org: Organization = { organizationId: 'org-A', name: 'A', slug: 'a', isActive: true, flowFailureContacts: [] } as unknown as Organization;
    const orgRepo = repoStub<Organization>([]);
    const orgReadRepo = repoStub<Organization>([org]);
    const membershipReadRepo = repoStub<RoleMembership>([]);
    const { dataSource, mgr } = makeDataSourceStub();
    const sut = new OrganizationService(orgRepo, orgReadRepo, membershipReadRepo, makeProvisioningStub(), dataSource, makePlatformAuditLogStub(), makeEventsStub(), noFirstOwner, noLimit);

    await sut.update(regularActor, 'org-A', { flowFailureContacts: ['oncall@acme.com', 'eng@acme.com'] });

    expect(mgr.update).toHaveBeenCalledWith(Organization, { organizationId: 'org-A' }, expect.objectContaining({ flowFailureContacts: ['oncall@acme.com', 'eng@acme.com'] }));
  });

  it('update does not include flowFailureContacts in patch when field is absent from dto', async () => {
    const org: Organization = { organizationId: 'org-A', name: 'A', slug: 'a', isActive: true, flowFailureContacts: ['existing@acme.com'] } as unknown as Organization;
    const orgRepo = repoStub<Organization>([]);
    const orgReadRepo = repoStub<Organization>([org]);
    const membershipReadRepo = repoStub<RoleMembership>([]);
    const { dataSource, mgr } = makeDataSourceStub();
    const sut = new OrganizationService(orgRepo, orgReadRepo, membershipReadRepo, makeProvisioningStub(), dataSource, makePlatformAuditLogStub(), makeEventsStub(), noFirstOwner, noLimit);

    await sut.update(regularActor, 'org-A', { name: 'Renamed' });

    const patchArg = callArg<Record<string, unknown>>(mgr.update, 2);
    expect(patchArg).not.toHaveProperty('flowFailureContacts');
  });

  describe('update() — externalOrgId', () => {
    it('happy path: PLATFORM_ADMIN sets externalOrgId, audit log written', async () => {
      const org: Organization = { organizationId: 'org-A', name: 'A', slug: 'a', isActive: true, externalOrgId: null } as unknown as Organization;
      const { sut, transaction, mgr, platformAuditLog, events } = build([org]);

      await sut.update(platformAdminActor, 'org-A', { externalOrgId: 'ACME-001' });

      // transaction was invoked
      expect(transaction).toHaveBeenCalled();

      // mgr.update called with patch including externalOrgId
      expect(mgr.update).toHaveBeenCalledWith(Organization, { organizationId: 'org-A' }, expect.objectContaining({ externalOrgId: 'ACME-001' }));

      // general audit + externalOrgId-specific audit
      expect(platformAuditLog.auditPlatformAction).toHaveBeenCalledTimes(2);
      expect(platformAuditLog.auditPlatformAction).toHaveBeenCalledWith(
        expect.objectContaining({
          actorUserId: 'u-admin',
          actorRole: 'PLATFORM_ADMIN',
          action: 'organization.updated',
          metadata: { fields: ['externalOrgId'], organizationId: 'org-A' },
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
      expect(platformAuditLog.auditPlatformAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'organization.updated' }), expect.anything());
    });

    it('clearing to null: update happens and audit records from→null', async () => {
      const org: Organization = { organizationId: 'org-A', name: 'A', slug: 'a', isActive: true, externalOrgId: 'ACME-001' } as unknown as Organization;
      const { sut, mgr, platformAuditLog } = build([org]);

      await sut.update(platformAdminActor, 'org-A', { externalOrgId: null });

      expect(mgr.update).toHaveBeenCalledWith(Organization, { organizationId: 'org-A' }, expect.objectContaining({ externalOrgId: null }));
      expect(platformAuditLog.auditPlatformAction).toHaveBeenCalledTimes(2);
      expect(platformAuditLog.auditPlatformAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'organization.updated' }), mgr);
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
          metadata: { fields: ['name'], organizationId: 'org-A' },
        }),
        mgr,
      );
      expect(events.emit).toHaveBeenCalledWith('organization.updated', expect.objectContaining({ organizationId: 'org-A', fields: ['name'], actorUserId: 'u-regular' }));
    });
  });
});
