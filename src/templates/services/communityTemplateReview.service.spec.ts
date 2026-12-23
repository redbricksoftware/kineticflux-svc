import { ConflictException, NotFoundException } from '@nestjs/common';
import { DataSource, Repository } from 'typeorm';
import { Template, TemplateAttributionENUM, TemplateReport, TemplateReportReasonENUM, TemplateReportStatusENUM, TemplateReviewStatusENUM, TemplateScopeENUM, TemplateStatusENUM } from '@kineticflux/shared-dto';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { TEMPLATE_APPROVED, TEMPLATE_REINSTATED, TEMPLATE_REJECTED, TEMPLATE_SUSPENDED } from '../events/template.events.js';
import { CommunityTemplateReviewService } from './communityTemplateReview.service.js';

// ─── Fixtures ───────────────────────────────────────────────────────────────

const ORG_A = 'org-aaaa-0000-0000-000000000001';
const ADMIN_ID = 'admin-000-0000-0000-000000000001';
const PUBLISHER_ID = 'pub-0000-0000-0000-000000000001';
const TPL_ID = 'tpl-0000-0000-0000-000000000001';
const REPORT_ID = 'rep-0000-0000-0000-000000000001';

function makeTemplate(overrides: Partial<Template> = {}): Template {
  return {
    templateId: TPL_ID,
    scope: TemplateScopeENUM.COMMUNITY,
    organizationId: ORG_A,
    organization: null,
    name: 'Community Template',
    description: null,
    icon: null,
    gradient: null,
    nodes: [],
    edges: [],
    createdBy: PUBLISHER_ID,
    updatedBy: null,
    status: TemplateStatusENUM.ACTIVE,
    categories: [],
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
    lockVersion: 1,
    aiSummary: null,
    aiUsageNotes: null,
    publishedByUserId: PUBLISHER_ID,
    attribution: TemplateAttributionENUM.ANONYMOUS,
    reviewStatus: TemplateReviewStatusENUM.PENDING_REVIEW,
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

function makeReport(overrides: Partial<TemplateReport> = {}): TemplateReport {
  return {
    reportId: REPORT_ID,
    templateId: TPL_ID,
    template: null as never,
    reportedByUserId: 'reporter-1',
    organizationId: ORG_A,
    organization: null as never,
    reason: TemplateReportReasonENUM.MALICIOUS,
    note: null,
    status: TemplateReportStatusENUM.OPEN,
    resolvedByUserId: null,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
    ...overrides,
  };
}

/**
 * Chainable QueryBuilder mock for the mutation methods. It doubles as BOTH the
 * guarded UPDATE (`.comment().update(Entity).set(...).where(...).execute()`)
 * AND the post-mutation `reloadAsAdminRow` SELECT
 * (`.comment().leftJoin().addSelect().where().getRawAndEntities()`), because
 * each mutation now issues both through the same `templateWrite.createQueryBuilder`
 * — the guarded write, then the admin-row reload (F3: the endpoints return
 * `AdminCommunityTemplateRowDTO`, never a raw `Template`). A single
 * `createQueryBuilder.mockReturnValue(qb)` therefore serves both calls; the
 * shared `where`/`comment` fns accumulate call 0 = the UPDATE (what `whereArg`
 * reads) then call 1 = the reload. `reload` overrides the getRawAndEntities
 * result when a test asserts the returned DTO shape.
 *
 * Literal-property object (not `Record<string, jest.Mock>` + a loop) so the
 * inferred type structurally satisfies `{ set: jest.Mock }`/`{ where: jest.Mock }`
 * for `setArg`/`whereArg` below — mirrors communityTemplateScan.service.spec.ts's
 * `makeSvc()` qb shape rather than templateReport.service.spec.ts's looped variant.
 */
function makeUpdateQb(result: { affected?: number }, reload?: { entities: Template[]; raw: Array<Record<string, unknown>> }) {
  const qb = {
    comment: jest.fn().mockReturnThis(),
    update: jest.fn().mockReturnThis(),
    set: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    execute: jest.fn().mockResolvedValue(result),
    leftJoin: jest.fn().mockReturnThis(),
    addSelect: jest.fn().mockReturnThis(),
    getRawAndEntities: jest.fn().mockResolvedValue(reload ?? { entities: [makeTemplate()], raw: [{ orgName: '', openReportOrgCount: '0' }] }),
  };
  return qb;
}

/** Chainable SELECT QueryBuilder mock for listQueue (getRawAndEntities). */
function makeQueueQb(entities: Template[] = [], raw: Array<Record<string, unknown>> = []) {
  const qb = {
    comment: jest.fn().mockReturnThis(),
    leftJoin: jest.fn().mockReturnThis(),
    addSelect: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    getRawAndEntities: jest.fn().mockResolvedValue({ entities, raw }),
  };
  return qb;
}

/** jest's `mock.calls` is typed `any[][]` — cast the whole array before indexing (same friction as communityTemplateScan.service.spec.ts's setArg). */
interface SetCallShape {
  reviewStatus?: TemplateReviewStatusENUM | null;
  pendingReviewStatus?: TemplateReviewStatusENUM | null;
  approvedAt?: Date;
  reviewNote?: string | null;
  nodes?: unknown;
  edges?: unknown;
  scanVerdict?: unknown;
  pendingNodes?: unknown;
  pendingEdges?: unknown;
  pendingScanVerdict?: unknown;
  pendingMetadata?: unknown;
  name?: string;
  description?: string | null;
  icon?: string | null;
  gradient?: string | null;
  attribution?: string;
  status?: TemplateReportStatusENUM;
  resolvedByUserId?: string | null;
  reportCount?: number;
}
function setArg(qb: { set: jest.Mock }, callIndex = 0): SetCallShape {
  const calls = qb.set.mock.calls as unknown as SetCallShape[][];
  return calls[callIndex][0];
}
function whereArg(qb: { where: jest.Mock }, callIndex = 0): string {
  const calls = qb.where.mock.calls as unknown as string[][];
  return calls[callIndex][0];
}

interface FakeEm {
  getRepository: jest.Mock;
  query: jest.Mock;
}

/** Fake EntityManager for resolveReport's `dataSource.transaction(async (em) => ...)`. */
function makeResolveFakeEm(opts: { updateAffected?: number; openCount: number; resolvedReport?: TemplateReport; counterQb?: ReturnType<typeof makeUpdateQb> }) {
  const reportUpdateQb = makeUpdateQb({ affected: opts.updateAffected ?? 1 });
  const counterQb = opts.counterQb ?? makeUpdateQb({ affected: 1 });
  const reportRepo = {
    createQueryBuilder: jest.fn().mockReturnValue(reportUpdateQb),
    findOne: jest.fn().mockResolvedValue(opts.resolvedReport ?? makeReport({ status: TemplateReportStatusENUM.RESOLVED, resolvedByUserId: ADMIN_ID })),
  };
  const templateRepo = {
    createQueryBuilder: jest.fn().mockReturnValue(counterQb),
  };
  const em: FakeEm = {
    getRepository: jest.fn((cls: unknown) => ((cls as { name?: string }).name === 'TemplateReport' ? reportRepo : templateRepo)),
    query: jest.fn().mockResolvedValue([{ openCount: opts.openCount }]),
  };
  return { em, reportRepo, templateRepo, reportUpdateQb, counterQb };
}

interface MockTemplateWrite {
  findOne: jest.Mock;
  createQueryBuilder: jest.Mock;
}
interface MockTemplateRead {
  createQueryBuilder: jest.Mock;
}
interface MockReportWrite {
  findOne: jest.Mock;
}
interface MockReportRead {
  find: jest.Mock;
}
interface MockEvents {
  sendMessage: jest.Mock;
}

describe('CommunityTemplateReviewService', () => {
  let service: CommunityTemplateReviewService;
  let templateWrite: MockTemplateWrite;
  let templateRead: MockTemplateRead;
  let reportWrite: MockReportWrite;
  let reportRead: MockReportRead;
  let dataSource: { transaction: jest.Mock };
  let events: MockEvents;

  beforeEach(() => {
    templateWrite = { findOne: jest.fn(), createQueryBuilder: jest.fn() };
    templateRead = { createQueryBuilder: jest.fn() };
    reportWrite = { findOne: jest.fn() };
    reportRead = { find: jest.fn() };
    dataSource = { transaction: jest.fn() };
    events = { sendMessage: jest.fn().mockResolvedValue(undefined) };

    service = new CommunityTemplateReviewService(
      templateWrite as unknown as Repository<Template>,
      templateRead as unknown as Repository<Template>,
      reportWrite as unknown as Repository<TemplateReport>,
      reportRead as unknown as Repository<TemplateReport>,
      dataSource as unknown as DataSource,
      events as unknown as KFEventEmitterV2,
    );
  });

  // ─── listQueue ───────────────────────────────────────────────────────────

  describe('listQueue()', () => {
    it('WHERE clause matches PENDING_REVIEW/SUSPENDED reviewStatus OR pendingReviewStatus=PENDING_REVIEW, scoped to COMMUNITY, carries @cross-org', async () => {
      const qb = makeQueueQb([], []);
      templateRead.createQueryBuilder.mockReturnValue(qb);

      await service.listQueue();

      const sql = whereArg(qb);
      expect(sql).toContain(`"scope" = 'COMMUNITY'`);
      expect(sql).toContain(`"reviewStatus" IN ('PENDING_REVIEW', 'SUSPENDED')`);
      expect(sql).toContain(`"pendingReviewStatus" = 'PENDING_REVIEW'`);
      const comments = (qb.comment.mock.calls as unknown[][]).map((c) => c[0]);
      expect(comments.some((c) => typeof c === 'string' && c.startsWith('@cross-org:'))).toBe(true);
    });

    it('joins the Organization table for org display name and adds the openReportOrgCount COUNT(DISTINCT) subquery', async () => {
      const qb = makeQueueQb([], []);
      templateRead.createQueryBuilder.mockReturnValue(qb);

      await service.listQueue();

      expect(qb.leftJoin).toHaveBeenCalled();
      const addSelectCalls = qb.addSelect.mock.calls as unknown[][];
      expect(addSelectCalls.some((c) => c[0] === 'org.name' && c[1] === 'orgName')).toBe(true);
      expect(addSelectCalls.some((c) => typeof c[0] === 'function' && c[1] === 'openReportOrgCount')).toBe(true);
    });

    it('svc-904-01: returns a bounded copy of a verdict that was stored before the bounds', async () => {
      const verdict = { scannerVersion: 1, scannedAt: '2026-01-01T00:00:00.000Z', findings: Array.from({ length: 1_000 }, () => ({ code: 'pii_email', nodeId: 'n1', field: 'k'.repeat(10_000), detail: 'x' })), llm: 'CLEAN' as const };
      const t = makeTemplate({ scanVerdict: verdict, pendingScanVerdict: verdict });
      const qb = makeQueueQb([t], [{ orgName: 'Acme', openReportOrgCount: '0' }]);
      templateRead.createQueryBuilder.mockReturnValue(qb);
      const [row] = await service.listQueue();
      expect(JSON.stringify(row).length).toBeLessThan(100_000);
      expect(row.scanVerdict?.findings.at(-1)?.code).toBe('findings_truncated');
      expect(row.pendingScanVerdict?.findings.at(-1)?.code).toBe('findings_truncated');
    });

    it.each([
      ['no list', {}],
      ['null', { findings: null }],
      ['a text', { findings: 'none' }],
      ['entries that are not findings', { findings: [null, 'x', 7] }],
    ])('svc-910-04: reads a stored verdict with %s of findings as one without findings', async (_label, stored) => {
      const verdict = { scannerVersion: 1, scannedAt: '2026-01-01T00:00:00.000Z', llm: 'FLAGGED', ...stored } as never;
      const good = makeTemplate({ templateId: 'other' });
      templateRead.createQueryBuilder.mockReturnValue(
        makeQueueQb(
          [makeTemplate({ scanVerdict: verdict, pendingScanVerdict: verdict }), good],
          [
            { orgName: 'Acme', openReportOrgCount: '0' },
            { orgName: 'Acme', openReportOrgCount: '0' },
          ],
        ),
      );
      const rows = await service.listQueue();
      expect(rows.map((row) => row.templateId)).toEqual([TPL_ID, 'other']);
      expect(rows[0].scanVerdict).toMatchObject({ llm: 'FLAGGED', findings: [] });
      expect(rows[0].pendingScanVerdict).toMatchObject({ llm: 'FLAGGED', findings: [] });
    });

    it('svc-910-04: reads a finding without its texts', async () => {
      const verdict = { scannerVersion: 1, scannedAt: '2026-01-01T00:00:00.000Z', llm: 'CLEAN', findings: [{ code: 'scan_error' }, { code: 'pii_email', field: 7, nodeId: null, detail: null }] } as never;
      templateRead.createQueryBuilder.mockReturnValue(makeQueueQb([makeTemplate({ scanVerdict: verdict })], [{ orgName: 'Acme', openReportOrgCount: '0' }]));
      const [row] = await service.listQueue();
      expect(row.scanVerdict?.findings).toEqual([
        { code: 'scan_error', detail: '' },
        { code: 'pii_email', field: '7', detail: '' },
      ]);
    });

    it('svc-910-02: redacts a verdict that was stored with secrets', async () => {
      const secret = 'sk-ant-api03-Zx9kQ2mP4vL8nR5tW7yB3cD6fH1jK0aS';
      const finding = { code: 'private_target', nodeId: secret, field: `data.headers.${secret}`, detail: 'Private/metadata network target: http://user:hunter22@10.0.0.5/x?token=tok_1' };
      const verdict = { scannerVersion: 1, scannedAt: '2026-01-01T00:00:00.000Z', findings: [finding], llm: 'CLEAN' as const };
      templateRead.createQueryBuilder.mockReturnValue(makeQueueQb([makeTemplate({ scanVerdict: verdict, pendingScanVerdict: verdict })], [{ orgName: 'Acme', openReportOrgCount: '0' }]));
      const [row] = await service.listQueue();
      const redacted = [{ code: 'private_target', nodeId: '[REDACTED]', field: 'data.headers.[REDACTED]', detail: 'Private/metadata network target: http://10.0.0.5/…' }];
      expect(row.scanVerdict?.findings).toEqual(redacted);
      expect(row.pendingScanVerdict?.findings).toEqual(redacted);
    });

    it('maps raw org name + openReportOrgCount onto the admin row DTO (scanVerdict + publisher identity included)', async () => {
      const t = makeTemplate({ scanVerdict: { scannerVersion: 1, scannedAt: '2026-01-01T00:00:00.000Z', findings: [], llm: 'CLEAN' } });
      const qb = makeQueueQb([t], [{ orgName: 'Acme Rockets', openReportOrgCount: '2' }]);
      templateRead.createQueryBuilder.mockReturnValue(qb);

      const result = await service.listQueue();

      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        templateId: TPL_ID,
        organizationId: ORG_A,
        organizationName: 'Acme Rockets',
        publishedByUserId: PUBLISHER_ID,
        openReportOrgCount: 2,
        scanVerdict: t.scanVerdict,
      });
    });
  });

  // ─── getDetail ───────────────────────────────────────────────────────────

  describe('svc-107-02: a moderator sees what he approves', () => {
    const node = (data: Record<string, unknown>) => ({ id: 'n1', type: 'component', data: { componentId: 'x.y', ...data } });
    const staged = (over: Partial<Template> = {}): Template =>
      makeTemplate({
        reviewStatus: TemplateReviewStatusENUM.LIVE,
        pendingReviewStatus: TemplateReviewStatusENUM.PENDING_REVIEW,
        nodes: [node({ text: 'live' })] as never,
        pendingNodes: [node({ text: 'staged', key: 'sk-ant-api03-Zx9kQ2mP4vL8nR5tW7yB3cD6fH1jK0aS' })] as never,
        pendingEdges: [{ id: 'e1', source: 'n1', target: 'n1' }] as never,
        pendingMetadata: { name: 'New name', description: null, icon: null, gradient: null, attribution: TemplateAttributionENUM.ANONYMOUS },
        ...over,
      });
    const detailOf = (t: Template) => {
      templateWrite.createQueryBuilder.mockReturnValue(makeUpdateQb({ affected: 1 }, { entities: [t], raw: [{ orgName: 'Acme', openReportOrgCount: '0' }] }));
      return service.getDetail(TPL_ID);
    };

    it('returns the staged graph next to the live one, without secrets', async () => {
      const detail = await detailOf(staged());
      expect(detail.current).toEqual({ nodes: [node({ text: 'live' })], edges: [] });
      expect(detail.staged).toEqual({ nodes: [node({ text: 'staged' })], edges: [{ id: 'e1', source: 'n1', target: 'n1' }] });
      expect(detail).toMatchObject({ templateId: TPL_ID, organizationName: 'Acme', pendingMetadata: { name: 'New name' } });
    });

    it('has no staged graph for a first publish', async () => {
      const detail = await detailOf(makeTemplate({ nodes: [node({ text: 'first' })] as never }));
      expect(detail.current.nodes).toEqual([node({ text: 'first' })]);
      expect(detail.staged).toBeNull();
    });

    it('answers 404 for an unknown template', async () => {
      templateWrite.createQueryBuilder.mockReturnValue(makeUpdateQb({}, { entities: [], raw: [] }));
      await expect(service.getDetail(TPL_ID)).rejects.toThrow(NotFoundException);
    });

    it('approves the content that was looked at, also after an install raised lockVersion', async () => {
      const { contentVersion } = await detailOf(staged());
      const qb = makeUpdateQb({ affected: 1 });
      templateWrite.createQueryBuilder.mockReturnValue(qb);
      templateWrite.findOne.mockResolvedValueOnce(staged({ lockVersion: 7, installCount: 3 }));
      await service.approve(TPL_ID, ADMIN_ID, contentVersion);
      expect(setArg(qb).nodes).toEqual(staged().pendingNodes);
      // The write is tied to the row that was compared.
      expect(whereArg(qb)).toContain('"lockVersion" = :lockVersion');
      expect((qb.where.mock.calls as unknown[][])[0][1]).toEqual({ templateId: TPL_ID, lockVersion: 7 });
    });

    it('rejects the row that was compared', async () => {
      const { contentVersion } = await detailOf(staged());
      const qb = makeUpdateQb({ affected: 1 });
      templateWrite.createQueryBuilder.mockReturnValue(qb);
      templateWrite.findOne.mockResolvedValueOnce(staged({ lockVersion: 7 }));
      await service.reject(TPL_ID, ADMIN_ID, 'no', contentVersion);
      expect(whereArg(qb)).toContain('"lockVersion" = :lockVersion');
      expect((qb.where.mock.calls as unknown[][])[0][1]).toEqual({ templateId: TPL_ID, lockVersion: 7 });
    });

    it.each<[string, Partial<Template>]>([
      ['a node', { pendingNodes: [node({ text: 'other' })] as never }],
      ['an edge', { pendingEdges: [] }],
      ['the description', { pendingMetadata: { name: 'New name', description: 'other', icon: null, gradient: null, attribution: TemplateAttributionENUM.ANONYMOUS } }],
    ])('refuses when %s has changed since', async (_what, change) => {
      const { contentVersion } = await detailOf(staged());
      const qb = makeUpdateQb({ affected: 1 });
      templateWrite.createQueryBuilder.mockReturnValue(qb);
      templateWrite.findOne.mockResolvedValueOnce(staged(change));
      await expect(service.approve(TPL_ID, ADMIN_ID, contentVersion)).rejects.toMatchObject({ response: { code: 'TEMPLATE_CONTENT_CHANGED' } });
      templateWrite.findOne.mockResolvedValueOnce(staged(change));
      await expect(service.reject(TPL_ID, ADMIN_ID, 'no', contentVersion)).rejects.toMatchObject({ response: { code: 'TEMPLATE_CONTENT_CHANGED' } });
      expect(qb.set).not.toHaveBeenCalled();
      expect(events.sendMessage).not.toHaveBeenCalled();
    });
  });

  // ─── approve ─────────────────────────────────────────────────────────────

  describe('approve()', () => {
    it('initial mode: PENDING_REVIEW -> LIVE, stamps approvedAt, emits template.approved', async () => {
      const row = makeTemplate({ reviewStatus: TemplateReviewStatusENUM.PENDING_REVIEW, pendingReviewStatus: null });
      templateWrite.findOne.mockResolvedValueOnce(row).mockResolvedValueOnce(makeTemplate({ reviewStatus: TemplateReviewStatusENUM.LIVE }));
      const qb = makeUpdateQb({ affected: 1 });
      templateWrite.createQueryBuilder.mockReturnValue(qb);

      await service.approve(TPL_ID, ADMIN_ID);

      const set = setArg(qb);
      expect(set.reviewStatus).toBe(TemplateReviewStatusENUM.LIVE);
      expect(set.approvedAt).toBeInstanceOf(Date);
      expect(whereArg(qb)).toContain(`"reviewStatus" = 'PENDING_REVIEW'`);
      const comments = (qb.comment.mock.calls as unknown[][]).map((c) => c[0]);
      expect(comments.some((c) => typeof c === 'string' && c.startsWith('@cross-org:'))).toBe(true);
      expect(events.sendMessage).toHaveBeenCalledWith(TEMPLATE_APPROVED, { templateId: TPL_ID, organizationId: ORG_A, actorUserId: ADMIN_ID });
    });

    // F3: mutation endpoints return AdminCommunityTemplateRowDTO (never a raw
    // Template) via reloadAsAdminRow. This proves the admin path STILL surfaces
    // the sensitive fields the moderation UI needs (scanVerdict + publisher
    // identity + org name + open-report count) even though the entity's
    // @Exclude backstop would strip them from a raw-Template serialization.
    it('returns the admin review-queue DTO, surfacing scanVerdict + publisher identity via the reload projection', async () => {
      const verdict = { scannerVersion: 1, scannedAt: '2026-01-01T00:00:00.000Z', findings: [{ code: 'pii_email', detail: 'x@y.example' }], llm: 'FLAGGED' as const };
      const row = makeTemplate({ reviewStatus: TemplateReviewStatusENUM.PENDING_REVIEW, pendingReviewStatus: null });
      const reloaded = makeTemplate({ reviewStatus: TemplateReviewStatusENUM.LIVE, scanVerdict: verdict });
      templateWrite.findOne.mockResolvedValueOnce(row);
      templateWrite.createQueryBuilder.mockReturnValue(makeUpdateQb({ affected: 1 }, { entities: [reloaded], raw: [{ orgName: 'Acme Rockets', openReportOrgCount: '3' }] }));

      const result = await service.approve(TPL_ID, ADMIN_ID);

      expect(result).toMatchObject({
        templateId: TPL_ID,
        reviewStatus: TemplateReviewStatusENUM.LIVE,
        organizationId: ORG_A,
        organizationName: 'Acme Rockets',
        publishedByUserId: PUBLISHER_ID,
        scanVerdict: verdict,
        openReportOrgCount: 3,
      });
    });

    it('pending-update mode: promotion set shape — nodes<-pendingNodes, edges<-pendingEdges, scanVerdict<-pendingScanVerdict, pending cols cleared, reviewStatus untouched', async () => {
      const verdict = { scannerVersion: 1, scannedAt: '2026-01-05T00:00:00.000Z', findings: [], llm: 'CLEAN' as const };
      const row = makeTemplate({
        reviewStatus: TemplateReviewStatusENUM.LIVE,
        pendingReviewStatus: TemplateReviewStatusENUM.PENDING_REVIEW,
        pendingNodes: [{ id: 'new-node' }] as never,
        pendingEdges: [{ id: 'new-edge' }] as never,
        pendingScanVerdict: verdict,
      });
      templateWrite.findOne.mockResolvedValueOnce(row).mockResolvedValueOnce(row);
      const qb = makeUpdateQb({ affected: 1 });
      templateWrite.createQueryBuilder.mockReturnValue(qb);

      await service.approve(TPL_ID, ADMIN_ID);

      const set = setArg(qb);
      expect(set.nodes).toEqual([{ id: 'new-node' }]);
      expect(set.edges).toEqual([{ id: 'new-edge' }]);
      expect(set.scanVerdict).toEqual(verdict);
      expect(set.approvedAt).toBeInstanceOf(Date);
      expect(set.pendingNodes).toBeNull();
      expect(set.pendingEdges).toBeNull();
      expect(set.pendingScanVerdict).toBeNull();
      expect(set.pendingReviewStatus).toBeNull();
      expect(set.reviewStatus).toBeUndefined();
      expect(whereArg(qb)).toContain(`"reviewStatus" = 'LIVE'`);
      expect(whereArg(qb)).toContain(`"pendingReviewStatus" = 'PENDING_REVIEW'`);
    });

    // ─── SVC-SEC-242 ────────────────────────────────────────────────────────

    it('pending-update mode: promotes the staged METADATA in the same guarded write and releases the slot', async () => {
      const row = makeTemplate({
        reviewStatus: TemplateReviewStatusENUM.LIVE,
        pendingReviewStatus: TemplateReviewStatusENUM.PENDING_REVIEW,
        pendingNodes: [{ id: 'new-node' }] as never,
        pendingEdges: [] as never,
        name: 'Approved Name',
        pendingMetadata: { name: 'Proposed Name', description: 'proposed desc', icon: 'new-icon', gradient: '2', attribution: TemplateAttributionENUM.ORG_NAME },
      });
      templateWrite.findOne.mockResolvedValueOnce(row).mockResolvedValueOnce(row);
      const qb = makeUpdateQb({ affected: 1 });
      templateWrite.createQueryBuilder.mockReturnValue(qb);

      await service.approve(TPL_ID, ADMIN_ID);

      const set = setArg(qb);
      expect(set.name).toBe('Proposed Name');
      expect(set.description).toBe('proposed desc');
      expect(set.icon).toBe('new-icon');
      expect(set.gradient).toBe('2');
      expect(set.attribution).toBe(TemplateAttributionENUM.ORG_NAME);
      expect(set.pendingMetadata).toBeNull();
    });

    it('pending-update mode with NO staged metadata: never writes name/description (absent staging ≠ blank the catalog entry)', async () => {
      const row = makeTemplate({
        reviewStatus: TemplateReviewStatusENUM.LIVE,
        pendingReviewStatus: TemplateReviewStatusENUM.PENDING_REVIEW,
        pendingNodes: [{ id: 'new-node' }] as never,
        pendingEdges: [] as never,
        pendingMetadata: null,
      });
      templateWrite.findOne.mockResolvedValueOnce(row).mockResolvedValueOnce(row);
      const qb = makeUpdateQb({ affected: 1 });
      templateWrite.createQueryBuilder.mockReturnValue(qb);

      await service.approve(TPL_ID, ADMIN_ID);

      const set = setArg(qb);
      expect('name' in set).toBe(false);
      expect('description' in set).toBe(false);
      expect(set.pendingMetadata).toBeNull();
    });

    it('409 when neither reviewStatus=PENDING_REVIEW nor pending-mode', async () => {
      const row = makeTemplate({ reviewStatus: TemplateReviewStatusENUM.LIVE, pendingReviewStatus: null });
      templateWrite.findOne.mockResolvedValue(row);

      await expect(service.approve(TPL_ID, ADMIN_ID)).rejects.toBeInstanceOf(ConflictException);
      expect(templateWrite.createQueryBuilder).not.toHaveBeenCalled();
      expect(events.sendMessage).not.toHaveBeenCalled();
    });

    // Critical fix (Task 9 review, wave 1): a LIVE row with a staged update
    // can drift to SUSPENDED without its pendingReviewStatus being cleared —
    // either via this service's own suspend() or Task 8's 3-org report
    // auto-suspend (templateReport.service.ts), both of which flip only
    // reviewStatus. Before this fix, pendingMode was computed from
    // pendingReviewStatus ALONE, so approve() would silently promote the
    // staged graph onto a SUSPENDED row. The coherent flow is
    // reinstate() (SUSPENDED -> LIVE, pending cols untouched) THEN approve/reject.
    it('409 when the row drifted to SUSPENDED while a pending update was staged (no promotion, no event)', async () => {
      const row = makeTemplate({
        reviewStatus: TemplateReviewStatusENUM.SUSPENDED,
        pendingReviewStatus: TemplateReviewStatusENUM.PENDING_REVIEW,
        pendingNodes: [{ id: 'staged' }] as never,
        pendingEdges: [] as never,
      });
      templateWrite.findOne.mockResolvedValue(row);

      await expect(service.approve(TPL_ID, ADMIN_ID)).rejects.toBeInstanceOf(ConflictException);
      expect(templateWrite.createQueryBuilder).not.toHaveBeenCalled();
      expect(events.sendMessage).not.toHaveBeenCalled();
    });

    it('404 when the template does not exist', async () => {
      templateWrite.findOne.mockResolvedValue(null);

      await expect(service.approve(TPL_ID, ADMIN_ID)).rejects.toBeInstanceOf(NotFoundException);
      expect(templateWrite.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('race loss (affected=0 on the guarded write) reclassifies via a follow-up read: row now missing -> 404', async () => {
      const row = makeTemplate({ reviewStatus: TemplateReviewStatusENUM.PENDING_REVIEW });
      templateWrite.findOne.mockResolvedValueOnce(row).mockResolvedValueOnce(null);
      templateWrite.createQueryBuilder.mockReturnValue(makeUpdateQb({ affected: 0 }));

      await expect(service.approve(TPL_ID, ADMIN_ID)).rejects.toBeInstanceOf(NotFoundException);
      expect(events.sendMessage).not.toHaveBeenCalled();
    });

    it('race loss (affected=0) reclassifies via a follow-up read: row now in a different state -> 409', async () => {
      const row = makeTemplate({ reviewStatus: TemplateReviewStatusENUM.PENDING_REVIEW });
      const changed = makeTemplate({ reviewStatus: TemplateReviewStatusENUM.SUSPENDED });
      templateWrite.findOne.mockResolvedValueOnce(row).mockResolvedValueOnce(changed);
      templateWrite.createQueryBuilder.mockReturnValue(makeUpdateQb({ affected: 0 }));

      await expect(service.approve(TPL_ID, ADMIN_ID)).rejects.toBeInstanceOf(ConflictException);
      expect(events.sendMessage).not.toHaveBeenCalled();
    });
  });

  // ─── reject ──────────────────────────────────────────────────────────────

  describe('reject()', () => {
    it('initial mode: PENDING_REVIEW -> REJECTED + reviewNote=reason, emits template.rejected', async () => {
      const row = makeTemplate({ reviewStatus: TemplateReviewStatusENUM.PENDING_REVIEW, pendingReviewStatus: null });
      templateWrite.findOne.mockResolvedValueOnce(row).mockResolvedValueOnce(makeTemplate({ reviewStatus: TemplateReviewStatusENUM.REJECTED }));
      const qb = makeUpdateQb({ affected: 1 });
      templateWrite.createQueryBuilder.mockReturnValue(qb);

      await service.reject(TPL_ID, ADMIN_ID, 'contains a malicious webhook');

      const set = setArg(qb);
      expect(set.reviewStatus).toBe(TemplateReviewStatusENUM.REJECTED);
      expect(set.reviewNote).toBe('contains a malicious webhook');
      expect(whereArg(qb)).toContain(`"reviewStatus" = 'PENDING_REVIEW'`);
      expect(events.sendMessage).toHaveBeenCalledWith(TEMPLATE_REJECTED, { templateId: TPL_ID, organizationId: ORG_A, reason: 'contains a malicious webhook', actorUserId: ADMIN_ID });
    });

    it('pending-update mode: pending cols cleared + reviewNote=reason, reviewStatus untouched (row stays LIVE with old graph)', async () => {
      const row = makeTemplate({
        reviewStatus: TemplateReviewStatusENUM.LIVE,
        pendingReviewStatus: TemplateReviewStatusENUM.PENDING_REVIEW,
        pendingNodes: [{ id: 'staged' }] as never,
        pendingEdges: [] as never,
      });
      templateWrite.findOne.mockResolvedValueOnce(row).mockResolvedValueOnce(row);
      const qb = makeUpdateQb({ affected: 1 });
      templateWrite.createQueryBuilder.mockReturnValue(qb);

      await service.reject(TPL_ID, ADMIN_ID, 'stale credentials in the update');

      const set = setArg(qb);
      expect(set.pendingNodes).toBeNull();
      expect(set.pendingEdges).toBeNull();
      expect(set.pendingScanVerdict).toBeNull();
      expect(set.pendingReviewStatus).toBeNull();
      expect(set.reviewNote).toBe('stale credentials in the update');
      expect(set.reviewStatus).toBeUndefined();
      expect(whereArg(qb)).toContain(`"reviewStatus" = 'LIVE'`);
      expect(whereArg(qb)).toContain(`"pendingReviewStatus" = 'PENDING_REVIEW'`);
    });

    /**
     * SVC-SEC-242 — the finding in one test. A moderator rejects an update
     * whose proposed name is abusive; before the fix that text had ALREADY been
     * published to the cross-org catalog at publish time and the discard
     * cleared only the graph columns, so "reject" left it live and the only
     * remedy was suspending the whole template.
     */
    it('pending-update mode: DISCARDS the staged metadata, and the live catalog text is never overwritten by it', async () => {
      const row = makeTemplate({
        reviewStatus: TemplateReviewStatusENUM.LIVE,
        pendingReviewStatus: TemplateReviewStatusENUM.PENDING_REVIEW,
        pendingNodes: [{ id: 'staged' }] as never,
        pendingEdges: [] as never,
        name: 'Legitimate Template',
        pendingMetadata: { name: 'CLICK HERE FREE MONEY evil.example', description: 'phish', icon: null, gradient: null, attribution: TemplateAttributionENUM.ORG_NAME },
      });
      templateWrite.findOne.mockResolvedValueOnce(row).mockResolvedValueOnce(row);
      const qb = makeUpdateQb({ affected: 1 });
      templateWrite.createQueryBuilder.mockReturnValue(qb);

      await service.reject(TPL_ID, ADMIN_ID, 'abusive title');

      const set = setArg(qb);
      expect(set.pendingMetadata).toBeNull();
      // The hostile text is discarded, never promoted onto the live columns.
      expect('name' in set).toBe(false);
      expect('description' in set).toBe(false);
    });

    it('409 when neither reviewStatus=PENDING_REVIEW nor pending-mode', async () => {
      const row = makeTemplate({ reviewStatus: TemplateReviewStatusENUM.SUSPENDED, pendingReviewStatus: null });
      templateWrite.findOne.mockResolvedValue(row);

      await expect(service.reject(TPL_ID, ADMIN_ID, 'x')).rejects.toBeInstanceOf(ConflictException);
      expect(templateWrite.createQueryBuilder).not.toHaveBeenCalled();
    });

    // Critical fix (Task 9 review, wave 1) — mirror of the approve() case:
    // a row suspended out from under a staged update must 409, not silently
    // discard the pending update (and emit template.rejected) on a row that
    // isn't actually LIVE.
    it('409 when the row drifted to SUSPENDED while a pending update was staged (no discard, no event)', async () => {
      const row = makeTemplate({
        reviewStatus: TemplateReviewStatusENUM.SUSPENDED,
        pendingReviewStatus: TemplateReviewStatusENUM.PENDING_REVIEW,
        pendingNodes: [{ id: 'staged' }] as never,
        pendingEdges: [] as never,
      });
      templateWrite.findOne.mockResolvedValue(row);

      await expect(service.reject(TPL_ID, ADMIN_ID, 'x')).rejects.toBeInstanceOf(ConflictException);
      expect(templateWrite.createQueryBuilder).not.toHaveBeenCalled();
      expect(events.sendMessage).not.toHaveBeenCalled();
    });

    it('404 when the template does not exist', async () => {
      templateWrite.findOne.mockResolvedValue(null);

      await expect(service.reject(TPL_ID, ADMIN_ID, 'x')).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  // ─── suspend ─────────────────────────────────────────────────────────────

  describe('suspend()', () => {
    it('LIVE -> SUSPENDED, emits template.suspended with trigger=ADMIN', async () => {
      const row = makeTemplate({ reviewStatus: TemplateReviewStatusENUM.LIVE });
      templateWrite.findOne.mockResolvedValueOnce(row).mockResolvedValueOnce(makeTemplate({ reviewStatus: TemplateReviewStatusENUM.SUSPENDED }));
      const qb = makeUpdateQb({ affected: 1 });
      templateWrite.createQueryBuilder.mockReturnValue(qb);

      await service.suspend(TPL_ID, ADMIN_ID);

      const set = setArg(qb);
      expect(set.reviewStatus).toBe(TemplateReviewStatusENUM.SUSPENDED);
      expect(whereArg(qb)).toContain(`"reviewStatus" = 'LIVE'`);
      expect(events.sendMessage).toHaveBeenCalledWith(TEMPLATE_SUSPENDED, { templateId: TPL_ID, organizationId: ORG_A, trigger: 'ADMIN', actorUserId: ADMIN_ID });
    });

    it('409 when the row is not LIVE', async () => {
      const row = makeTemplate({ reviewStatus: TemplateReviewStatusENUM.PENDING_REVIEW });
      templateWrite.findOne.mockResolvedValue(row);

      await expect(service.suspend(TPL_ID, ADMIN_ID)).rejects.toBeInstanceOf(ConflictException);
      expect(templateWrite.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('404 when the template does not exist', async () => {
      templateWrite.findOne.mockResolvedValue(null);

      await expect(service.suspend(TPL_ID, ADMIN_ID)).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  // ─── reinstate ───────────────────────────────────────────────────────────

  describe('reinstate()', () => {
    it('SUSPENDED -> LIVE, emits template.reinstated', async () => {
      const row = makeTemplate({ reviewStatus: TemplateReviewStatusENUM.SUSPENDED });
      templateWrite.findOne.mockResolvedValueOnce(row).mockResolvedValueOnce(makeTemplate({ reviewStatus: TemplateReviewStatusENUM.LIVE }));
      templateWrite.createQueryBuilder.mockReturnValue(makeUpdateQb({}));
      const qb = makeUpdateQb({ affected: 1 });
      const createQueryBuilder = jest
        .fn()
        .mockReturnValueOnce(qb)
        .mockReturnValue(makeUpdateQb({ affected: 2 }));
      dataSource.transaction.mockImplementation((work: (em: unknown) => unknown) => work({ createQueryBuilder }));

      await service.reinstate(TPL_ID, ADMIN_ID);

      const set = setArg(qb);
      expect(set.reviewStatus).toBe(TemplateReviewStatusENUM.LIVE);
      expect(whereArg(qb)).toContain(`"reviewStatus" = 'SUSPENDED'`);
      expect(events.sendMessage).toHaveBeenCalledWith(TEMPLATE_REINSTATED, { templateId: TPL_ID, organizationId: ORG_A, actorUserId: ADMIN_ID });
    });

    it('409 when the row is not SUSPENDED', async () => {
      const row = makeTemplate({ reviewStatus: TemplateReviewStatusENUM.LIVE });
      templateWrite.findOne.mockResolvedValue(row);

      await expect(service.reinstate(TPL_ID, ADMIN_ID)).rejects.toBeInstanceOf(ConflictException);
      expect(templateWrite.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('404 when the template does not exist', async () => {
      templateWrite.findOne.mockResolvedValue(null);

      await expect(service.reinstate(TPL_ID, ADMIN_ID)).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  // ─── listReports ─────────────────────────────────────────────────────────

  describe('listReports()', () => {
    it('delegates to the read replica, org-agnostic by templateId, carries @cross-org', async () => {
      const rows = [makeReport()];
      reportRead.find.mockResolvedValue(rows);

      const result = await service.listReports(TPL_ID);

      expect(reportRead.find).toHaveBeenCalledWith(expect.objectContaining({ where: { templateId: TPL_ID } }));
      const call = (reportRead.find.mock.calls[0] as unknown[])[0] as { comment?: unknown };
      expect(typeof call.comment).toBe('string');
      expect((call.comment as string).startsWith('@cross-org:')).toBe(true);
      expect(result).toEqual([
        {
          reportId: REPORT_ID,
          templateId: TPL_ID,
          reportedByUserId: 'reporter-1',
          organizationId: ORG_A,
          reason: TemplateReportReasonENUM.MALICIOUS,
          note: null,
          status: TemplateReportStatusENUM.OPEN,
          resolvedByUserId: null,
          createdAt: rows[0].createdAt.toISOString(),
        },
      ]);
    });
  });

  // ─── resolveReport ───────────────────────────────────────────────────────

  describe('resolveReport()', () => {
    it('marks the report RESOLVED + resolvedByUserId=admin, recomputes Template.reportCount from remaining OPEN rows', async () => {
      reportWrite.findOne.mockResolvedValue(makeReport());
      const { em, reportUpdateQb, counterQb } = makeResolveFakeEm({ openCount: 4, resolvedReport: makeReport({ status: TemplateReportStatusENUM.RESOLVED, resolvedByUserId: ADMIN_ID }) });
      dataSource.transaction.mockImplementation(async (cb: (em: unknown) => Promise<unknown>) => cb(em));

      const result = await service.resolveReport(REPORT_ID, ADMIN_ID);

      expect(setArg(reportUpdateQb)).toEqual({ status: TemplateReportStatusENUM.RESOLVED, resolvedByUserId: ADMIN_ID });
      expect(setArg(counterQb)).toEqual({ reportCount: 4 });
      expect(result.status).toBe(TemplateReportStatusENUM.RESOLVED);
      expect(result.resolvedByUserId).toBe(ADMIN_ID);
    });

    it('404 when reportId is unknown', async () => {
      reportWrite.findOne.mockResolvedValue(null);

      await expect(service.resolveReport(REPORT_ID, ADMIN_ID)).rejects.toBeInstanceOf(NotFoundException);
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });
  });
});
