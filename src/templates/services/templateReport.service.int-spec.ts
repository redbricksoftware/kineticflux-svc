import { config as loadEnv } from 'dotenv';
loadEnv();

import { randomUUID } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule, getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { Organization, Template, TemplateAttributionENUM, TemplateReport, TemplateReportReasonENUM, TemplateReportStatusENUM, TemplateReviewStatusENUM, TemplateScopeENUM, TemplateStatusENUM } from '@kineticflux/shared-dto';
import { ENTITIES } from '../../app.module.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { TEMPLATE_SUSPENDED } from '../events/template.events.js';
import type { TemplateCaller } from './template.service.js';
import { REPORT_SUSPEND_ORG_THRESHOLD, TemplateReportService } from './templateReport.service.js';

/**
 * Real-Postgres proof that `TemplateReportService.report()`'s 3-distinct-org
 * auto-suspend threshold is computed by the ACTUAL SQL — a real
 * `COUNT(DISTINCT "organizationId")` over the `template_reports` table,
 * inside a transaction that holds a `pessimistic_write` lock on the Template
 * row — not just the mocked JS branch the unit spec (`templateReport.service.spec.ts`)
 * exercises. Regression classes this guards that a fully-mocked unit test
 * cannot: dropping `DISTINCT` from the SQL, dropping the `AND
 * "reviewStatus" = 'LIVE'` guard from the suspend UPDATE, or losing the
 * `pessimistic_write` row lock (the concurrency bug fixed alongside this
 * spec — see the M25/svc-02-F4 precedent in alerts.service.ts) would all be
 * invisible to mocked coverage. Run via `npm run test:int`.
 */
describe('TemplateReportService — report threshold (real DB)', () => {
  let moduleRef: TestingModule;
  let orgRepo: Repository<Organization>;
  let templateRepo: Repository<Template>;
  let dataSource: DataSource;
  let service: TemplateReportService;
  let events: { sendMessage: jest.Mock };

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'postgres',
          host: process.env.DB_HOST ?? 'localhost',
          port: Number(process.env.DB_PORT ?? 5432),
          username: process.env.DB_USER ?? 'postgres',
          password: process.env.DB_PASSWORD ?? 'postgres',
          // svc-31-F5-style default to the test DB so a hand-run `jest <file>`
          // without the npm test:int script does not round-trip rows through
          // a developer's live `kineticflux` DB.
          database: process.env.DB_NAME ?? 'kineticflux_svc_test',
          entities: ENTITIES,
          synchronize: false,
          logging: false,
        }),
        TypeOrmModule.forFeature([Organization, Template, TemplateReport]),
      ],
    }).compile();

    orgRepo = moduleRef.get(getRepositoryToken(Organization));
    templateRepo = moduleRef.get(getRepositoryToken(Template));
    dataSource = moduleRef.get(DataSource);
  });

  afterAll(async () => {
    await moduleRef?.close();
  });

  beforeEach(() => {
    events = { sendMessage: jest.fn().mockResolvedValue(undefined) };
    // Single test DB, no separate read replica — the same repo instance
    // stands in for the 'read' injection point (see
    // tier-org-config.service.int-spec.ts's identical convention).
    service = new TemplateReportService(templateRepo, dataSource, events as unknown as KFEventEmitterV2);
  });

  async function makeOrg(label: string): Promise<string> {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const org = await orgRepo.save(orgRepo.create({ name: `${label} ${suffix}`, slug: `${label}-${suffix}`.toLowerCase() }));
    return org.organizationId;
  }

  async function makeLiveCommunityTemplate(publisherOrgId: string): Promise<string> {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const template = await templateRepo.save(
      templateRepo.create({
        scope: TemplateScopeENUM.COMMUNITY,
        organizationId: publisherOrgId,
        name: `Int-spec template ${suffix}`,
        nodes: [],
        edges: [],
        status: TemplateStatusENUM.ACTIVE,
        publishedByUserId: randomUUID(),
        attribution: TemplateAttributionENUM.ANONYMOUS,
        reviewStatus: TemplateReviewStatusENUM.LIVE,
        sourceFlowId: randomUUID(),
      }),
    );
    return template.templateId;
  }

  function makeCaller(orgId: string, userId: string = randomUUID()): TemplateCaller {
    return {
      userId,
      hasPlatformPermission: () => false,
      hasOrgRole: () => false,
      mayEditFlowsOf: () => true,
      membershipOrgIds: [orgId],
    };
  }

  /** Deleting the Template row cascades to its template_reports (ON DELETE CASCADE — see the CommunityTemplates migration). */
  async function cleanup(orgIds: string[], templateId?: string): Promise<void> {
    if (templateId) await templateRepo.delete(templateId);
    if (orgIds.length) await orgRepo.delete(orgIds);
  }

  it('OPEN reports from 3 DISTINCT organizations auto-suspend the LIVE template (real COUNT(DISTINCT organizationId))', async () => {
    const publisherOrgId = await makeOrg('pub-3distinct');
    const reporterOrgA = await makeOrg('reporter-a');
    const reporterOrgB = await makeOrg('reporter-b');
    const reporterOrgC = await makeOrg('reporter-c');
    const templateId = await makeLiveCommunityTemplate(publisherOrgId);

    try {
      await service.report(reporterOrgA, makeCaller(reporterOrgA), templateId, { reason: TemplateReportReasonENUM.MALICIOUS });
      await service.report(reporterOrgB, makeCaller(reporterOrgB), templateId, { reason: TemplateReportReasonENUM.BROKEN });
      await service.report(reporterOrgC, makeCaller(reporterOrgC), templateId, { reason: TemplateReportReasonENUM.PII_EXPOSED });

      const row = await templateRepo.findOneOrFail({ where: { templateId } });
      expect(row.reviewStatus).toBe(TemplateReviewStatusENUM.SUSPENDED);
      expect(row.reportCount).toBe(REPORT_SUSPEND_ORG_THRESHOLD);
      expect(events.sendMessage).toHaveBeenCalledWith(TEMPLATE_SUSPENDED, expect.objectContaining({ templateId, trigger: 'REPORT_THRESHOLD' }));
    } finally {
      await cleanup([publisherOrgId, reporterOrgA, reporterOrgB, reporterOrgC], templateId);
    }
  });

  it('3 OPEN reports from a SINGLE organization (3 different users) do NOT suspend — proves the real DISTINCT', async () => {
    const publisherOrgId = await makeOrg('pub-1org');
    const reporterOrgId = await makeOrg('reporter-single');
    const templateId = await makeLiveCommunityTemplate(publisherOrgId);

    try {
      await service.report(reporterOrgId, makeCaller(reporterOrgId), templateId, { reason: TemplateReportReasonENUM.MALICIOUS });
      await service.report(reporterOrgId, makeCaller(reporterOrgId), templateId, { reason: TemplateReportReasonENUM.BROKEN });
      await service.report(reporterOrgId, makeCaller(reporterOrgId), templateId, { reason: TemplateReportReasonENUM.PII_EXPOSED });

      const row = await templateRepo.findOneOrFail({ where: { templateId } });
      expect(row.reviewStatus).toBe(TemplateReviewStatusENUM.LIVE);
      // 3 total reports (matching REPORT_SUSPEND_ORG_THRESHOLD's numeral coincidentally),
      // but all from the SAME org — this is the display-count check, not the
      // threshold check (that's the previous test).
      expect(row.reportCount).toBe(3);
      expect(events.sendMessage).not.toHaveBeenCalledWith(TEMPLATE_SUSPENDED, expect.anything());
    } finally {
      await cleanup([publisherOrgId, reporterOrgId], templateId);
    }
  });

  it('a duplicate OPEN report by the same user on the same template → 409 ConflictException (real unique-violation on uq_template_reports_open_per_user)', async () => {
    const publisherOrgId = await makeOrg('pub-dup');
    const reporterOrgId = await makeOrg('reporter-dup');
    const templateId = await makeLiveCommunityTemplate(publisherOrgId);
    const caller = makeCaller(reporterOrgId);

    try {
      await service.report(reporterOrgId, caller, templateId, { reason: TemplateReportReasonENUM.MALICIOUS });
      await expect(service.report(reporterOrgId, caller, templateId, { reason: TemplateReportReasonENUM.BROKEN })).rejects.toBeInstanceOf(ConflictException);

      // The duplicate must not have touched the counter — only the first (successful) insert counts.
      const row = await templateRepo.findOneOrFail({ where: { templateId } });
      expect(row.reportCount).toBe(1);
      expect(row.reviewStatus).toBe(TemplateReviewStatusENUM.LIVE);
    } finally {
      await cleanup([publisherOrgId, reporterOrgId], templateId);
    }
  });

  it("a THIRD report's COUNT does not miss a second org's report that is still mid-transaction (uncommitted) — deterministic proof, not scheduler-luck-dependent", async () => {
    // WHY NOT a plain `Promise.all([report(), report()])`: on a fast local
    // loopback DB both calls' round trips tend to serialize "by luck"
    // regardless of whether the fix is present (verified empirically —
    // several runs of that style all passed even with the lock removed),
    // making it an unreliable regression guard in either direction.
    //
    // WHY NOT "does report() merely stay pending while another transaction
    // holds `FOR UPDATE` on the row": also not decisive here. Postgres takes
    // an implicit `FOR KEY SHARE` lock on the referenced Template row for
    // EVERY `template_reports` INSERT (to satisfy the `fk_template_reports_template`
    // foreign key). `FOR KEY SHARE` is a SHARED lock — compatible with other
    // `FOR KEY SHARE` holders and with a plain `UPDATE` on a non-key column
    // (`FOR NO KEY UPDATE`, which reportCount's UPDATE takes). So without our
    // explicit `pessimistic_write` (`FOR UPDATE`), a concurrent report() call
    // does NOT block on another org's mid-flight (uncommitted) report at
    // all — it sails straight through, computes a count that MISSES the
    // still-uncommitted report, and writes that stale value immediately.
    // `FOR UPDATE` is the one mode that conflicts with `FOR KEY SHARE`, which
    // is exactly why report()'s explicit lock (and only that lock) forces
    // the serialization this test proves.
    //
    // Setup: org A reports and commits (1 distinct org, committed). Org B's
    // report is then held OPEN-BUT-UNCOMMITTED via a raw QueryRunner
    // (deterministically simulating "another report() call is concurrently
    // mid-transaction," without relying on two service.report() calls racing
    // each other). While B is held open, org C calls the REAL service.report().
    // - WITH the fix: C's pessimistic_write FOR UPDATE conflicts with B's
    //   FK-implied FOR KEY SHARE and blocks until B commits, so C's COUNT
    //   sees A + B + C = 3 distinct orgs → SUSPENDED.
    // - WITHOUT the fix: C has nothing to wait on, completes immediately,
    //   and its COUNT sees only A + C = 2 (B is invisible, still
    //   uncommitted) → stays LIVE. The auto-suspend silently fails to fire —
    //   the exact bug this test guards against.
    const publisherOrgId = await makeOrg('pub-race');
    const reporterOrgA = await makeOrg('reporter-race-a');
    const reporterOrgB = await makeOrg('reporter-race-b');
    const reporterOrgC = await makeOrg('reporter-race-c');
    const templateId = await makeLiveCommunityTemplate(publisherOrgId);

    await service.report(reporterOrgA, makeCaller(reporterOrgA), templateId, { reason: TemplateReportReasonENUM.MALICIOUS });

    const holder = dataSource.createQueryRunner();
    await holder.connect();
    await holder.startTransaction();
    try {
      // Org B's report, inserted but deliberately NOT committed — simulates
      // a concurrent report() call that is mid-transaction.
      await holder.manager.getRepository(TemplateReport).insert({
        templateId,
        reportedByUserId: randomUUID(),
        organizationId: reporterOrgB,
        reason: TemplateReportReasonENUM.BROKEN,
        note: null,
        status: TemplateReportStatusENUM.OPEN,
      });

      // Org C's REAL report() call, started while B is still uncommitted.
      let resolved = false;
      const reportPromise = service.report(reporterOrgC, makeCaller(reporterOrgC), templateId, { reason: TemplateReportReasonENUM.PII_EXPOSED }).then(() => {
        resolved = true;
      });

      // Give report() time to reach (and, with the fix, block on) its lock
      // acquisition. This is the decisive assertion: with the fix, C cannot
      // have completed yet (it's waiting on B's FK-implied FOR KEY SHARE);
      // without the fix, C has nothing to wait on and finishes immediately.
      await new Promise((r) => setTimeout(r, 300));
      expect(resolved).toBe(false);

      await holder.commitTransaction();
      await reportPromise;
      expect(resolved).toBe(true);

      const row = await templateRepo.findOneOrFail({ where: { templateId } });
      expect(row.reviewStatus).toBe(TemplateReviewStatusENUM.SUSPENDED);
      expect(row.reportCount).toBe(REPORT_SUSPEND_ORG_THRESHOLD);
      expect(events.sendMessage).toHaveBeenCalledWith(TEMPLATE_SUSPENDED, expect.objectContaining({ templateId, trigger: 'REPORT_THRESHOLD' }));
    } finally {
      if (!holder.isReleased) await holder.release();
      await cleanup([publisherOrgId, reporterOrgA, reporterOrgB, reporterOrgC], templateId);
    }
  });
});
