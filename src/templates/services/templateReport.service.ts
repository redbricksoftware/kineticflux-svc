import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { ReportTemplateDTO, Template, TemplateReport, TemplateReportStatusENUM, TemplateReviewStatusENUM, TemplateScopeENUM, TemplateStatusENUM } from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { TEMPLATE_REPORTED, TEMPLATE_SUSPENDED, type TemplateReportedPayload, type TemplateSuspendedPayload } from '../events/template.events.js';
import { isUniqueViolation } from './templateNameCollision.js';
import type { TemplateCaller } from './template.service.js';

/** Threshold DISTINCT-org open-report count that auto-suspends a LIVE community template (spec §6). */
export const REPORT_SUSPEND_ORG_THRESHOLD = 3;

const UQ_OPEN_REPORT_PER_USER = 'uq_template_reports_open_per_user';

interface OpenReportCountsRow {
  orgCount: number;
  openCount: number;
}

/**
 * Report filing + 3-distinct-org auto-suspend (community-templates Task 8,
 * spec §6). The whole insert + counter update + threshold check runs inside
 * one transaction so the `COUNT(DISTINCT "organizationId")` read that gates
 * suspension is computed against the live `template_reports` TABLE — never
 * the display-only `Template.reportCount` counter, which is written from the
 * SAME query result in the SAME transaction rather than trusted as a source
 * of truth.
 */
@Injectable()
export class TemplateReportService {
  constructor(
    @InjectRepository(Template, 'read')
    private readonly templateRead: Repository<Template>,
    private readonly dataSource: DataSource,
    private readonly events: KFEventEmitterV2,
  ) {}

  async report(orgId: string, caller: TemplateCaller, templateId: string, dto: ReportTemplateDTO): Promise<void> {
    this.assertMembership(orgId, caller);
    await this.assertLiveCommunityTemplate(templateId);

    let suspended = false;

    await this.dataSource.transaction(async (em) => {
      // Serialize concurrent report() calls for THIS templateId (M25 / svc-02-F4
      // precedent — see alerts.service.ts's findMergeCandidateForUpdate /
      // findIncidentForRecovery). Without this lock, two concurrent reports
      // from different orgs each run under Postgres's default READ COMMITTED
      // isolation: org B's and org C's transactions can each execute their own
      // `SELECT COUNT(DISTINCT organizationId)` before the OTHER's INSERT has
      // committed, so both see e.g. {A, self} = 2 < 3 and both skip the
      // suspend write — even though the fully-committed state is 3 distinct
      // orgs. A `pessimistic_write` lock (`SELECT ... FOR UPDATE`) on the
      // Template row as the FIRST statement in the transaction makes the
      // second reporter's transaction block until the first commits, so its
      // own COUNT(DISTINCT ...) is guaranteed to see the first's committed
      // insert. Real-Postgres regression coverage (incl. a concurrent-report
      // Promise.all case that fails without this lock): templateReport.service.int-spec.ts.
      const locked = await em.getRepository(Template).findOne({
        where: { templateId },
        lock: { mode: 'pessimistic_write' },
        comment: '@cross-org: community report pessimistic lock (serializes concurrent reports for the 3-distinct-org threshold)',
      });
      if (!locked) {
        // Row vanished between the pre-transaction LIVE-community check and
        // acquiring the lock (e.g. hard-deleted concurrently) — 404, same as
        // the pre-check above.
        throw new NotFoundException(`Community template ${templateId} not found`);
      }

      try {
        await em.getRepository(TemplateReport).insert({
          templateId,
          reportedByUserId: caller.userId,
          organizationId: orgId,
          reason: dto.reason,
          note: dto.note ?? null,
          status: TemplateReportStatusENUM.OPEN,
        });
      } catch (err) {
        if (isUniqueViolation(err, UQ_OPEN_REPORT_PER_USER)) {
          throw new ConflictException('You already have an open report for this template.');
        }
        throw err;
      }

      // Deliberate cross-org aggregate (spec §6): the auto-suspend threshold
      // MUST be computed by COUNT(DISTINCT organizationId) over the
      // template_reports TABLE, inside this same transaction — never trust
      // the Template.reportCount display counter (that counter is itself
      // written FROM this query's result, below).
      const [{ orgCount, openCount }] = await em.query<OpenReportCountsRow[]>(
        `SELECT COUNT(DISTINCT "organizationId")::int AS "orgCount", COUNT(*)::int AS "openCount"
         FROM "template_reports" WHERE "templateId" = $1 AND "status" = 'OPEN'`,
        [templateId],
      );

      // Display-only counter write — source of truth is always the query above.
      await em.getRepository(Template).createQueryBuilder().comment('@cross-org: community report counter write').update(Template).set({ reportCount: openCount }).where('"templateId" = :templateId', { templateId }).execute();

      if (orgCount >= REPORT_SUSPEND_ORG_THRESHOLD) {
        // Guarded on reviewStatus='LIVE' so a template already
        // SUSPENDED/REJECTED/etc. isn't clobbered/double-suspended and so we
        // can tell (via `affected`) whether this call is the one that
        // actually flipped it — that gate is what decides whether
        // `template.suspended` fires below.
        const res = await em
          .getRepository(Template)
          .createQueryBuilder()
          .comment('@cross-org: community report-threshold auto-suspend')
          .update(Template)
          .set({ reviewStatus: TemplateReviewStatusENUM.SUSPENDED })
          .where(`"templateId" = :templateId AND "reviewStatus" = 'LIVE'`, { templateId })
          .execute();
        suspended = (res.affected ?? 0) > 0;
      }
    });

    await this.events.sendMessage(TEMPLATE_REPORTED, { templateId, organizationId: orgId, reason: dto.reason } satisfies TemplateReportedPayload);
    if (suspended) {
      await this.events.sendMessage(TEMPLATE_SUSPENDED, { templateId, organizationId: null, trigger: 'REPORT_THRESHOLD' } satisfies TemplateSuspendedPayload);
    }
  }

  /** See `TemplateRatingService.assertMembership` — same gate, duplicated per-service by established codebase convention. */
  private assertMembership(orgId: string, caller: TemplateCaller): void {
    if (!caller.membershipOrgIds.includes(orgId)) {
      throw new ForbiddenException('Caller is not a member of this organization');
    }
  }

  /** See `TemplateRatingService.assertLiveCommunityTemplate` — same gate, duplicated per-service. */
  private async assertLiveCommunityTemplate(templateId: string): Promise<void> {
    const template = await this.templateRead.findOne({
      where: { templateId, scope: TemplateScopeENUM.COMMUNITY, status: TemplateStatusENUM.ACTIVE, reviewStatus: TemplateReviewStatusENUM.LIVE },
      comment: '@cross-org: community report LIVE-template existence check is global-by-design (spec §5)',
    });
    if (!template) {
      throw new NotFoundException(`Community template ${templateId} not found`);
    }
  }
}
