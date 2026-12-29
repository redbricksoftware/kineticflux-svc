import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { QueryFailedError, Repository, DataSource } from 'typeorm';
import type { ReportTemplateDTO, Template } from '@kineticflux/shared-dto';
import { TemplateAttributionENUM, TemplateReportReasonENUM, TemplateReviewStatusENUM, TemplateScopeENUM, TemplateStatusENUM } from '@kineticflux/shared-dto';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { TEMPLATE_REPORTED, TEMPLATE_SUSPENDED } from '../events/template.events.js';
import type { TemplateCaller } from './template.service.js';
import { REPORT_SUSPEND_ORG_THRESHOLD, TemplateReportService } from './templateReport.service.js';

// ─── Fixtures ───────────────────────────────────────────────────────────────

const ORG_A = 'org-aaaa-0000-0000-000000000001';
const USER_ID = 'user-0000-0000-0000-000000000001';
const TPL_ID = 'tpl-0000-0000-0000-000000000001';

function makeTemplate(overrides: Partial<Template> = {}): Template {
  return {
    templateId: TPL_ID,
    scope: TemplateScopeENUM.COMMUNITY,
    organizationId: ORG_A,
    name: 'Community Template',
    description: null,
    icon: null,
    gradient: null,
    nodes: [],
    edges: [],
    createdBy: USER_ID,
    updatedBy: null,
    status: TemplateStatusENUM.ACTIVE,
    categories: [],
    organization: null,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
    lockVersion: 1,
    aiSummary: null,
    aiUsageNotes: null,
    publishedByUserId: USER_ID,
    attribution: TemplateAttributionENUM.ANONYMOUS,
    reviewStatus: TemplateReviewStatusENUM.LIVE,
    scanVerdict: null,
    sourceFlowId: 'flow-1',
    installCount: 0,
    reportCount: 0,
    reviewNote: null,
    pendingNodes: null,
    pendingEdges: null,
    pendingScanVerdict: null,
    pendingMetadata: null,
    pendingReviewStatus: null,
    approvedAt: null,
    ...overrides,
  };
}

function makeCaller(overrides: Partial<TemplateCaller> = {}): TemplateCaller {
  return {
    userId: USER_ID,
    actingUserId: USER_ID,
    hasPlatformPermission: jest.fn().mockReturnValue(false),
    hasOrgRole: jest.fn().mockReturnValue(false),
    mayEditFlowsOf: () => true,
    membershipOrgIds: [ORG_A],
    ...overrides,
  };
}

function makeDTO(overrides: Partial<ReportTemplateDTO> = {}): ReportTemplateDTO {
  return {
    reason: TemplateReportReasonENUM.MALICIOUS,
    note: 'looks sketchy',
    ...overrides,
  };
}

/** Simulates the pg driver's shape for a unique-violation, matching how TypeORM's QueryFailedError copies driverError properties onto itself. */
function makeUniqueViolationError(constraint: string): QueryFailedError {
  const err = new QueryFailedError('INSERT ...', [], { message: `duplicate key value violates unique constraint "${constraint}"`, code: '23505', constraint, name: 'error' } as unknown as Error);
  return err;
}

/** Chainable UPDATE QueryBuilder mock matching `.createQueryBuilder().comment().update(Template).set(...).where(...).execute()`. */
function makeUpdateQb(result: { affected?: number }) {
  const qb: Record<string, jest.Mock> = {
    comment: jest.fn(),
    update: jest.fn(),
    set: jest.fn(),
    where: jest.fn(),
    execute: jest.fn().mockResolvedValue(result),
  };
  for (const key of Object.keys(qb)) {
    if (key !== 'execute') qb[key].mockReturnValue(qb);
  }
  return qb;
}

interface FakeEm {
  getRepository: jest.Mock;
  query: jest.Mock;
}

/** Builds a fake EntityManager used inside `dataSource.transaction(async (em) => ...)`. */
function makeFakeEm(opts: {
  insertImpl?: () => Promise<unknown>;
  orgCount: number;
  openCount: number;
  counterQb?: ReturnType<typeof makeUpdateQb>;
  suspendQb?: ReturnType<typeof makeUpdateQb>;
  /** The row returned by the pessimistic_write lock `findOne`. `undefined` (default) = a live template; pass `null` to simulate the row vanishing before the lock is acquired. */
  lockedTemplate?: Template | null;
}): {
  em: FakeEm;
  reportRepo: { insert: jest.Mock };
  templateRepo: { createQueryBuilder: jest.Mock; findOne: jest.Mock };
  counterQb: ReturnType<typeof makeUpdateQb>;
  suspendQb: ReturnType<typeof makeUpdateQb>;
} {
  const reportRepo = { insert: jest.fn(opts.insertImpl ?? (() => Promise.resolve({ identifiers: [{ reportId: 'rep-1' }] }))) };
  const counterQb = opts.counterQb ?? makeUpdateQb({ affected: 1 });
  const suspendQb = opts.suspendQb ?? makeUpdateQb({ affected: 1 });
  let templateQbCallCount = 0;
  const templateRepo = {
    findOne: jest.fn().mockResolvedValue(opts.lockedTemplate === undefined ? makeTemplate() : opts.lockedTemplate),
    createQueryBuilder: jest.fn(() => {
      templateQbCallCount += 1;
      return templateQbCallCount === 1 ? counterQb : suspendQb;
    }),
  };

  const em: FakeEm = {
    getRepository: jest.fn((cls: unknown) => {
      // Distinguish by class identity via a marker property set by the caller
      // (Template vs TemplateReport) — see usage below where we pass the
      // real entity classes imported from shared-dto.
      return (cls as { name?: string }).name === 'TemplateReport' ? reportRepo : templateRepo;
    }),
    query: jest.fn().mockResolvedValue([{ orgCount: opts.orgCount, openCount: opts.openCount }]),
  };

  return { em, reportRepo, templateRepo, counterQb, suspendQb };
}

interface MockTemplateRead {
  findOne: jest.Mock;
}
interface MockEvents {
  sendMessage: jest.Mock;
}

describe('TemplateReportService', () => {
  let service: TemplateReportService;
  let templateRead: MockTemplateRead;
  let dataSource: { transaction: jest.Mock };
  let events: MockEvents;

  beforeEach(() => {
    templateRead = { findOne: jest.fn().mockResolvedValue(makeTemplate()) };
    dataSource = { transaction: jest.fn() };
    events = { sendMessage: jest.fn().mockResolvedValue(undefined) };

    service = new TemplateReportService(templateRead as unknown as Repository<Template>, dataSource as unknown as DataSource, events as unknown as KFEventEmitterV2);
  });

  it('REPORT_SUSPEND_ORG_THRESHOLD is 3', () => {
    expect(REPORT_SUSPEND_ORG_THRESHOLD).toBe(3);
  });

  it('403 when caller is not a member of orgId', async () => {
    const caller = makeCaller({ membershipOrgIds: ['some-other-org'] });
    await expect(service.report(ORG_A, caller, TPL_ID, makeDTO())).rejects.toBeInstanceOf(ForbiddenException);
    expect(templateRead.findOne).not.toHaveBeenCalled();
    expect(dataSource.transaction).not.toHaveBeenCalled();
  });

  it('404 when the template is not a LIVE community row', async () => {
    templateRead.findOne.mockResolvedValue(null);
    await expect(service.report(ORG_A, makeCaller(), TPL_ID, makeDTO())).rejects.toBeInstanceOf(NotFoundException);
    expect(templateRead.findOne).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { templateId: TPL_ID, scope: TemplateScopeENUM.COMMUNITY, status: TemplateStatusENUM.ACTIVE, reviewStatus: TemplateReviewStatusENUM.LIVE },
      }),
    );
    const findOneCalls = templateRead.findOne.mock.calls as unknown[][];
    const comments = findOneCalls.map((args) => (args[0] as { comment?: unknown }).comment);
    expect(comments.some((c) => typeof c === 'string' && c.startsWith('@cross-org:'))).toBe(true);
    expect(dataSource.transaction).not.toHaveBeenCalled();
  });

  it('acquires a pessimistic_write lock on the Template row as the FIRST statement in the transaction, before the report insert and the COUNT (concurrency fix)', async () => {
    // Regression guard for the 3-distinct-org race: without this lock (and
    // acquiring it BEFORE the insert/count), two concurrent report() calls
    // for the same templateId can each compute COUNT(DISTINCT organizationId)
    // against a state that doesn't yet include the other's committed insert.
    // See templateReport.service.int-spec.ts for the real-Postgres proof.
    const callOrder: string[] = [];
    const { em, reportRepo, templateRepo } = makeFakeEm({ orgCount: 1, openCount: 1 });
    templateRepo.findOne.mockImplementation(() => {
      callOrder.push('lock');
      return Promise.resolve(makeTemplate());
    });
    reportRepo.insert.mockImplementation(() => {
      callOrder.push('insert');
      return Promise.resolve({ identifiers: [{ reportId: 'rep-1' }] });
    });
    em.query.mockImplementation(() => {
      callOrder.push('count');
      return Promise.resolve([{ orgCount: 1, openCount: 1 }]);
    });
    dataSource.transaction.mockImplementation(async (cb: (em: unknown) => Promise<unknown>) => cb(em));

    await service.report(ORG_A, makeCaller(), TPL_ID, makeDTO());

    expect(templateRepo.findOne).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { templateId: TPL_ID },
        lock: { mode: 'pessimistic_write' },
      }),
    );
    const findOneCalls = templateRepo.findOne.mock.calls as unknown[][];
    const comments = findOneCalls.map((args) => (args[0] as { comment?: unknown }).comment);
    expect(comments.some((c) => typeof c === 'string' && c.startsWith('@cross-org:'))).toBe(true);
    expect(callOrder).toEqual(['lock', 'insert', 'count']);
  });

  it('the locked row vanishing between the pre-check and the lock (e.g. hard-deleted concurrently) → 404, no report insert, no events', async () => {
    const { em, reportRepo } = makeFakeEm({ orgCount: 0, openCount: 0, lockedTemplate: null });
    dataSource.transaction.mockImplementation(async (cb: (em: unknown) => Promise<unknown>) => cb(em));

    await expect(service.report(ORG_A, makeCaller(), TPL_ID, makeDTO())).rejects.toBeInstanceOf(NotFoundException);
    expect(reportRepo.insert).not.toHaveBeenCalled();
    expect(events.sendMessage).not.toHaveBeenCalled();
  });

  it('inserts an OPEN report with the reporter org, reason, note', async () => {
    const { em, reportRepo } = makeFakeEm({ orgCount: 1, openCount: 1 });
    dataSource.transaction.mockImplementation(async (cb: (em: unknown) => Promise<unknown>) => cb(em));

    await service.report(ORG_A, makeCaller(), TPL_ID, makeDTO({ reason: TemplateReportReasonENUM.BROKEN, note: 'it breaks' }));

    expect(reportRepo.insert).toHaveBeenCalledWith({
      templateId: TPL_ID,
      reportedByUserId: USER_ID,
      organizationId: ORG_A,
      reason: TemplateReportReasonENUM.BROKEN,
      note: 'it breaks',
      status: 'OPEN',
    });
  });

  it('note defaults to null when omitted', async () => {
    const { em, reportRepo } = makeFakeEm({ orgCount: 1, openCount: 1 });
    dataSource.transaction.mockImplementation(async (cb: (em: unknown) => Promise<unknown>) => cb(em));

    await service.report(ORG_A, makeCaller(), TPL_ID, makeDTO({ note: undefined }));

    expect(reportRepo.insert).toHaveBeenCalledWith(expect.objectContaining({ note: null }));
  });

  it('duplicate open report by same user (23505 on uq_template_reports_open_per_user) → 409 ConflictException', async () => {
    const { em } = makeFakeEm({
      orgCount: 1,
      openCount: 1,
      insertImpl: () => Promise.reject(makeUniqueViolationError('uq_template_reports_open_per_user')),
    });
    dataSource.transaction.mockImplementation(async (cb: (em: unknown) => Promise<unknown>) => cb(em));

    await expect(service.report(ORG_A, makeCaller(), TPL_ID, makeDTO())).rejects.toBeInstanceOf(ConflictException);
    expect(events.sendMessage).not.toHaveBeenCalled();
  });

  it('a different unique-violation constraint is rethrown unchanged, not swallowed as 409', async () => {
    const otherViolation = makeUniqueViolationError('some_other_constraint');
    const { em } = makeFakeEm({ orgCount: 1, openCount: 1, insertImpl: () => Promise.reject(otherViolation) });
    dataSource.transaction.mockImplementation(async (cb: (em: unknown) => Promise<unknown>) => cb(em));

    await expect(service.report(ORG_A, makeCaller(), TPL_ID, makeDTO())).rejects.toBe(otherViolation);
  });

  it('a non-pg error during insert propagates unchanged', async () => {
    const boom = new Error('connection reset');
    const { em } = makeFakeEm({ orgCount: 1, openCount: 1, insertImpl: () => Promise.reject(boom) });
    dataSource.transaction.mockImplementation(async (cb: (em: unknown) => Promise<unknown>) => cb(em));

    await expect(service.report(ORG_A, makeCaller(), TPL_ID, makeDTO())).rejects.toBe(boom);
  });

  it('updates Template.reportCount to COUNT(open reports) from the table (display-only)', async () => {
    const { em, counterQb } = makeFakeEm({ orgCount: 2, openCount: 7 });
    dataSource.transaction.mockImplementation(async (cb: (em: unknown) => Promise<unknown>) => cb(em));

    await service.report(ORG_A, makeCaller(), TPL_ID, makeDTO());

    expect(counterQb.set).toHaveBeenCalledWith({ reportCount: 7 });
    expect(counterQb.where).toHaveBeenCalledWith('"templateId" = :templateId', { templateId: TPL_ID });
    const commentArgs = (counterQb.comment.mock.calls as unknown[][]).map((c) => c[0]);
    expect(commentArgs.some((c) => typeof c === 'string' && c.startsWith('@cross-org:'))).toBe(true);
  });

  it('3 DISTINCT orgs with OPEN reports → reviewStatus=SUSPENDED write issued + template.suspended emitted', async () => {
    const { em, suspendQb } = makeFakeEm({ orgCount: REPORT_SUSPEND_ORG_THRESHOLD, openCount: 3 });
    dataSource.transaction.mockImplementation(async (cb: (em: unknown) => Promise<unknown>) => cb(em));

    await service.report(ORG_A, makeCaller(), TPL_ID, makeDTO());

    expect(suspendQb.set).toHaveBeenCalledWith({ reviewStatus: TemplateReviewStatusENUM.SUSPENDED });
    expect(suspendQb.where).toHaveBeenCalledWith(`"templateId" = :templateId AND "reviewStatus" = 'LIVE'`, { templateId: TPL_ID });
    const commentArgs = (suspendQb.comment.mock.calls as unknown[][]).map((c) => c[0]);
    expect(commentArgs.some((c) => typeof c === 'string' && c.startsWith('@cross-org:'))).toBe(true);
    expect(events.sendMessage).toHaveBeenCalledWith(TEMPLATE_SUSPENDED, { templateId: TPL_ID, organizationId: null, trigger: 'REPORT_THRESHOLD' });
  });

  it('3 open reports from ONE org (COUNT(DISTINCT organizationId) = 1) → stays LIVE, no suspend write, no template.suspended', async () => {
    const { em, templateRepo } = makeFakeEm({ orgCount: 1, openCount: 3 });
    dataSource.transaction.mockImplementation(async (cb: (em: unknown) => Promise<unknown>) => cb(em));

    await service.report(ORG_A, makeCaller(), TPL_ID, makeDTO());

    // Only the counter-write QueryBuilder call — no second (suspend) call.
    expect(templateRepo.createQueryBuilder).toHaveBeenCalledTimes(1);
    expect(events.sendMessage).not.toHaveBeenCalledWith(TEMPLATE_SUSPENDED, expect.anything());
  });

  it('orgCount at threshold but the row is no longer LIVE (affected=0) → suspend write issued but template.suspended NOT emitted', async () => {
    const { em } = makeFakeEm({ orgCount: REPORT_SUSPEND_ORG_THRESHOLD, openCount: 3, suspendQb: makeUpdateQb({ affected: 0 }) });
    dataSource.transaction.mockImplementation(async (cb: (em: unknown) => Promise<unknown>) => cb(em));

    await service.report(ORG_A, makeCaller(), TPL_ID, makeDTO());

    expect(events.sendMessage).not.toHaveBeenCalledWith(TEMPLATE_SUSPENDED, expect.anything());
  });

  it('emits template.reported always, after commit, with { templateId, organizationId: orgId, reason }', async () => {
    const { em } = makeFakeEm({ orgCount: 1, openCount: 1 });
    dataSource.transaction.mockImplementation(async (cb: (em: unknown) => Promise<unknown>) => cb(em));

    await service.report(ORG_A, makeCaller(), TPL_ID, makeDTO({ reason: TemplateReportReasonENUM.PII_EXPOSED }));

    expect(events.sendMessage).toHaveBeenCalledWith(TEMPLATE_REPORTED, { templateId: TPL_ID, organizationId: ORG_A, reason: TemplateReportReasonENUM.PII_EXPOSED });
  });

  it('a transaction failure (e.g. the 409 thrown inside) means NO events are emitted at all', async () => {
    const { em } = makeFakeEm({
      orgCount: 1,
      openCount: 1,
      insertImpl: () => Promise.reject(makeUniqueViolationError('uq_template_reports_open_per_user')),
    });
    dataSource.transaction.mockImplementation(async (cb: (em: unknown) => Promise<unknown>) => cb(em));

    await expect(service.report(ORG_A, makeCaller(), TPL_ID, makeDTO())).rejects.toBeInstanceOf(ConflictException);
    expect(events.sendMessage).not.toHaveBeenCalled();
  });
});
