import { createHash } from 'node:crypto';
import { ConflictException, Inject, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import type { QueryDeepPartialEntity } from 'typeorm';
import { ALL_MANIFESTS } from '@kineticflux/runner/manifests';
import {
  AdminCommunityTemplateRowDTO,
  type ComponentManifestDTO,
  type FlowEdge,
  type FlowNode,
  Organization,
  Template,
  TemplateReport,
  TemplateReportRowDTO,
  TemplateReportStatusENUM,
  TemplateReviewStatusENUM,
  TemplateScopeENUM,
} from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { TEMPLATE_APPROVED, TEMPLATE_REINSTATED, TEMPLATE_REJECTED, TEMPLATE_SUSPENDED, type TemplateApprovedPayload, type TemplateReinstatedPayload, type TemplateRejectedPayload, type TemplateSuspendedPayload } from '../events/template.events.js';
import { COMPONENT_MANIFESTS_TOKEN } from '../../components/component.constants.js';
import { blankSecretFieldsForServe } from '../../shared/templates/templateFieldClassifier.js';
import type { AdminCommunityTemplateDetailDTO, CommunityTemplateGraphDTO } from '../dto/communityTemplateReview.dto.js';
import { toAdminCommunityTemplateRowDTO, toTemplateReportRowDTO } from '../mappers/communityTemplate.mapper.js';
import { rethrowIfNameCollision } from './templateNameCollision.js';
import { promoteTemplateMetadataSet } from './pendingTemplateMetadata.js';

/** Raw row shape from listQueue's addSelect() aliases. */
interface AdminQueueRawRow {
  orgName: string | null;
  openReportOrgCount: string | number | null;
}

interface OpenCountRow {
  openCount: number;
}

/** `reviewedVersion`: the `contentVersion` the moderator looked at. An older web client sends none. */
function assertStillReviewed(row: Template, reviewedVersion: string | undefined): void {
  if (reviewedVersion !== undefined && reviewedVersion !== contentVersion(row)) {
    throw new ConflictException({ code: 'TEMPLATE_CONTENT_CHANGED', message: 'The template has changed since you opened it. Look at the new content before you decide.' });
  }
}

/** Hash of everything an approval puts into the catalog. `lockVersion` would not do: every install raises it. */
function contentVersion(t: Template): string {
  const { name, description, icon, gradient, attribution } = t.pendingMetadata ?? t;
  const content = [t.pendingNodes ?? t.nodes, t.pendingNodes ? t.pendingEdges : t.edges, name, description, icon, gradient, attribution];
  return createHash('sha256').update(JSON.stringify(content)).digest('hex');
}

/**
 * PLATFORM_ADMIN community-template review queue (community-templates Task 9,
 * spec §9): the human-moderation surface driving the reviewStatus state
 * machine (approve/reject/suspend/reinstate) plus report triage. This is the
 * ONLY service allowed to construct `AdminCommunityTemplateRowDTO` (carries
 * scanVerdict + publisher identity) — never reuse `toAdminCommunityTemplateRowDTO`
 * from an org-facing path, and never reuse the Task 7 consumer mapper here.
 *
 * Every query/mutation is cross-org by construction (an admin reviews every
 * org's templates), so every QueryBuilder carries an explicit `@cross-org:`
 * comment per the org-scoping convention (even though neither `templates` nor
 * `template_reports` is in `MissingOrgFilterGuard.TENANT_SCOPED_TABLES` — the
 * comment documents intent for the next reader regardless of guard coverage).
 *
 * State-transition writes follow the guarded-UPDATE pattern established by
 * `CommunityTemplateScanService.scan()` / `TemplateReportService.report()` in
 * this same module: read the row first (via the WRITE repo, to avoid acting
 * on stale replica state — same rationale as `ConsentNoticeService`'s
 * mutation reads) to classify 404 vs the precondition and to source any
 * values the write needs (e.g. promoting pendingNodes → nodes), then perform
 * the mutation as a WHERE-guarded UPDATE so a concurrent admin/scan write can
 * never be silently clobbered. `affected === 0` on that guarded write means
 * the row moved between the read and the write — a rare race — and is
 * reclassified by a follow-up read (missing → 404, otherwise → 409).
 */
@Injectable()
export class CommunityTemplateReviewService {
  /** All component manifests keyed by componentId — the secret-blanking gate. */
  private readonly manifestById: ReadonlyMap<string, ComponentManifestDTO>;

  constructor(
    @InjectRepository(Template) private readonly templateWrite: Repository<Template>,
    @InjectRepository(Template, 'read') private readonly templateRead: Repository<Template>,
    @InjectRepository(TemplateReport) private readonly reportWrite: Repository<TemplateReport>,
    @InjectRepository(TemplateReport, 'read') private readonly reportRead: Repository<TemplateReport>,
    private readonly dataSource: DataSource,
    private readonly events: KFEventEmitterV2,
    @Optional()
    @Inject(COMPONENT_MANIFESTS_TOKEN)
    manifests?: ReadonlyArray<ComponentManifestDTO>,
  ) {
    this.manifestById = new Map((manifests ?? ALL_MANIFESTS).map((m) => [m.componentId, m]));
  }

  // ─── listQueue ───────────────────────────────────────────────────────────

  /**
   * Rows needing admin attention: an initial-publish flagged for review, a
   * SUSPENDED (report-threshold or manual) row, or a LIVE row with a staged
   * update that itself came back flagged. `openReportOrgCount` is a per-row
   * correlated COUNT(DISTINCT organizationId) over OPEN reports — the same
   * aggregate `TemplateReportService.report()` uses for the auto-suspend
   * threshold, surfaced here for the admin's triage judgment call.
   */
  async listQueue(): Promise<AdminCommunityTemplateRowDTO[]> {
    const qb = this.templateRead
      .createQueryBuilder('t')
      .comment('@cross-org: platform-admin community review queue')
      .leftJoin(Organization, 'org', 'org."organizationId" = t."organizationId"')
      .addSelect('org.name', 'orgName')
      .addSelect((sub) => sub.select('COUNT(DISTINCT r."organizationId")').from(TemplateReport, 'r').where(`r."templateId" = t."templateId" AND r."status" = 'OPEN'`), 'openReportOrgCount')
      .where(`t."scope" = 'COMMUNITY' AND t."deletedDate" IS NULL AND (t."reviewStatus" IN ('PENDING_REVIEW', 'SUSPENDED') OR t."pendingReviewStatus" = 'PENDING_REVIEW')`)
      .orderBy('t."updatedAt"', 'DESC');

    const { entities, raw } = await qb.getRawAndEntities<AdminQueueRawRow>();

    return entities.map((t, i) =>
      toAdminCommunityTemplateRowDTO(t, {
        organizationName: raw[i]?.orgName ?? '',
        openReportOrgCount: Number(raw[i]?.openReportOrgCount ?? 0),
      }),
    );
  }

  // ─── getDetail ───────────────────────────────────────────────────────────

  /**
   * The live and the staged graph of one template, so that a moderator sees what he
   * approves (svc-107-02). Both are served as the catalog would serve them: with secret
   * fields blanked; the verdict says where the scan found one. Read from the primary,
   * because `contentVersion` goes back to `approve` and `reject`.
   */
  async getDetail(templateId: string): Promise<AdminCommunityTemplateDetailDTO> {
    const { template, row } = await this.loadAdminRow(templateId);
    const graph = (nodes: FlowNode[], edges: FlowEdge[]): CommunityTemplateGraphDTO => ({ nodes: blankSecretFieldsForServe(nodes, this.manifestById), edges });
    return {
      ...row,
      icon: template.icon,
      gradient: template.gradient,
      current: graph(template.nodes, template.edges),
      staged: template.pendingNodes ? graph(template.pendingNodes, template.pendingEdges ?? []) : null,
      contentVersion: contentVersion(template),
    };
  }

  // ─── approve ─────────────────────────────────────────────────────────────

  /**
   * pending-update mode (a LIVE row's staged update cleared scan and is
   * awaiting review): promotes pendingNodes/pendingEdges/pendingScanVerdict
   * AND pendingMetadata (SVC-SEC-242 — the publisher's proposed catalog text
   * goes live HERE, on approval, not at publish time) onto the live columns,
   * stamps approvedAt, clears every pending column.
   * `reviewStatus` itself is untouched — it was already LIVE (`publishUpdate`
   * only stages a `pendingReviewStatus` onto an already-LIVE row).
   *
   * That "only stages while LIVE" invariant holds at STAGE time, but nothing
   * stops the row from drifting to SUSPENDED afterward (this service's own
   * `suspend()`, or Task 8's 3-org report auto-suspend in
   * `templateReport.service.ts`, both flip `reviewStatus` alone and leave
   * `pendingReviewStatus` untouched) — so `pendingMode` here checks BOTH
   * columns, not just `pendingReviewStatus`. A row with a staged update that
   * got suspended out from under it 409s here instead of being silently
   * promoted; the coherent admin flow is `reinstate()` (SUSPENDED → LIVE,
   * pending columns untouched) THEN `approve()`/`reject()` the pending update.
   *
   * initial mode (first-publish row flagged for review): PENDING_REVIEW → LIVE.
   *
   * `reviewedVersion` is the `contentVersion` the moderator looked at. The write also
   * requires the `lockVersion` read here, so what goes live is what was compared (svc-107-02).
   */
  async approve(templateId: string, adminUserId: string, reviewedVersion?: string): Promise<AdminCommunityTemplateRowDTO> {
    const row = await this.loadOrThrow(templateId);
    const pendingMode = row.pendingReviewStatus === TemplateReviewStatusENUM.PENDING_REVIEW && row.reviewStatus === TemplateReviewStatusENUM.LIVE;
    if (!pendingMode && row.reviewStatus !== TemplateReviewStatusENUM.PENDING_REVIEW) {
      throw this.wrongStateConflict(templateId, row);
    }
    assertStillReviewed(row, reviewedVersion);

    const now = new Date();
    const result = pendingMode
      ? await this.templateWrite
          .createQueryBuilder()
          .comment('@cross-org: platform-admin community review approve (pending-update promotion)')
          .update(Template)
          .set({
            nodes: row.pendingNodes!,
            edges: row.pendingEdges!,
            scanVerdict: row.pendingScanVerdict,
            approvedAt: now,
            pendingNodes: null,
            pendingEdges: null,
            pendingScanVerdict: null,
            pendingReviewStatus: null,
            // SVC-SEC-242 — promoted in the same guarded UPDATE as the graph so
            // an approved update lands as one unit (and clears pendingMetadata).
            ...promoteTemplateMetadataSet(row.pendingMetadata),
          } as unknown as QueryDeepPartialEntity<Template>)
          .where(`"templateId" = :templateId AND "scope" = 'COMMUNITY' AND "reviewStatus" = 'LIVE' AND "pendingReviewStatus" = 'PENDING_REVIEW' AND "lockVersion" = :lockVersion`, { templateId, lockVersion: row.lockVersion })
          .execute()
          // Another template of the publisher took the name since this update was staged (svc-107-04).
          .catch(rethrowIfNameCollision)
      : await this.templateWrite
          .createQueryBuilder()
          .comment('@cross-org: platform-admin community review approve (initial)')
          .update(Template)
          .set({ reviewStatus: TemplateReviewStatusENUM.LIVE, approvedAt: now })
          .where(`"templateId" = :templateId AND "scope" = 'COMMUNITY' AND "reviewStatus" = 'PENDING_REVIEW' AND "lockVersion" = :lockVersion`, { templateId, lockVersion: row.lockVersion })
          .execute();

    if ((result.affected ?? 0) === 0) {
      await this.classifyRaceLoss(templateId);
    }

    await this.events.sendMessage(TEMPLATE_APPROVED, {
      templateId,
      organizationId: row.organizationId!,
      actorUserId: adminUserId,
    } satisfies TemplateApprovedPayload);

    return this.reloadAsAdminRow(templateId);
  }

  // ─── reject ──────────────────────────────────────────────────────────────

  /**
   * pending-update mode: discards the staged update (pending cols cleared) —
   * the row STAYS LIVE with its existing (old) graph, `reviewStatus` untouched.
   * initial mode: PENDING_REVIEW → REJECTED. Both modes stamp reviewNote=reason.
   *
   * Same drift guard as `approve()`: `pendingMode` requires `reviewStatus ===
   * LIVE` in addition to `pendingReviewStatus === PENDING_REVIEW`, so a row
   * suspended out from under a staged update 409s instead of silently
   * discarding the update (and emitting `template.rejected`) on a row that
   * isn't actually LIVE. `reviewedVersion` and `lockVersion` as in `approve()`: what is
   * discarded is what the moderator looked at.
   */
  async reject(templateId: string, adminUserId: string, reason: string, reviewedVersion?: string): Promise<AdminCommunityTemplateRowDTO> {
    const row = await this.loadOrThrow(templateId);
    const pendingMode = row.pendingReviewStatus === TemplateReviewStatusENUM.PENDING_REVIEW && row.reviewStatus === TemplateReviewStatusENUM.LIVE;
    if (!pendingMode && row.reviewStatus !== TemplateReviewStatusENUM.PENDING_REVIEW) {
      throw this.wrongStateConflict(templateId, row);
    }
    assertStillReviewed(row, reviewedVersion);

    const result = pendingMode
      ? await this.templateWrite
          .createQueryBuilder()
          .comment('@cross-org: platform-admin community review reject (pending-update discard)')
          .update(Template)
          // SVC-SEC-242: `pendingMetadata: null` is what makes "reject" mean
          // reject. Before it, the publisher's name/description had already
          // gone live at publish time and this discard cleared only the graph
          // columns — so a moderator could reject an update and the text they
          // rejected stayed in the cross-org catalog, removable only by
          // suspending the whole template.
          .set({ pendingNodes: null, pendingEdges: null, pendingScanVerdict: null, pendingReviewStatus: null, pendingMetadata: null, reviewNote: reason })
          .where(`"templateId" = :templateId AND "scope" = 'COMMUNITY' AND "reviewStatus" = 'LIVE' AND "pendingReviewStatus" = 'PENDING_REVIEW' AND "lockVersion" = :lockVersion`, { templateId, lockVersion: row.lockVersion })
          .execute()
      : await this.templateWrite
          .createQueryBuilder()
          .comment('@cross-org: platform-admin community review reject (initial)')
          .update(Template)
          .set({ reviewStatus: TemplateReviewStatusENUM.REJECTED, reviewNote: reason })
          .where(`"templateId" = :templateId AND "scope" = 'COMMUNITY' AND "reviewStatus" = 'PENDING_REVIEW' AND "lockVersion" = :lockVersion`, { templateId, lockVersion: row.lockVersion })
          .execute();

    if ((result.affected ?? 0) === 0) {
      await this.classifyRaceLoss(templateId);
    }

    await this.events.sendMessage(TEMPLATE_REJECTED, {
      templateId,
      organizationId: row.organizationId!,
      reason,
      actorUserId: adminUserId,
    } satisfies TemplateRejectedPayload);

    return this.reloadAsAdminRow(templateId);
  }

  // ─── suspend ─────────────────────────────────────────────────────────────

  async suspend(templateId: string, adminUserId: string): Promise<AdminCommunityTemplateRowDTO> {
    const row = await this.loadOrThrow(templateId);
    if (row.reviewStatus !== TemplateReviewStatusENUM.LIVE) {
      throw this.wrongStateConflict(templateId, row);
    }

    const result = await this.templateWrite
      .createQueryBuilder()
      .comment('@cross-org: platform-admin community review suspend')
      .update(Template)
      .set({ reviewStatus: TemplateReviewStatusENUM.SUSPENDED })
      .where(`"templateId" = :templateId AND "scope" = 'COMMUNITY' AND "reviewStatus" = 'LIVE'`, { templateId })
      .execute();

    if ((result.affected ?? 0) === 0) {
      await this.classifyRaceLoss(templateId);
    }

    await this.events.sendMessage(TEMPLATE_SUSPENDED, {
      templateId,
      organizationId: row.organizationId,
      trigger: 'ADMIN',
      actorUserId: adminUserId,
    } satisfies TemplateSuspendedPayload);

    return this.reloadAsAdminRow(templateId);
  }

  // ─── reinstate ───────────────────────────────────────────────────────────

  async reinstate(templateId: string, adminUserId: string): Promise<AdminCommunityTemplateRowDTO> {
    const row = await this.loadOrThrow(templateId);
    if (row.reviewStatus !== TemplateReviewStatusENUM.SUSPENDED) {
      throw this.wrongStateConflict(templateId, row);
    }

    // The administrator has judged the open reports: left open, the next report of anybody would
    // suspend the template again (svc-107-05). The first write locks the row, as report() does.
    const reinstated = await this.dataSource.transaction(async (em) => {
      const result = await em
        .createQueryBuilder()
        .comment('@cross-org: platform-admin community review reinstate')
        .update(Template)
        .set({ reviewStatus: TemplateReviewStatusENUM.LIVE, reportCount: 0 })
        .where(`"templateId" = :templateId AND "scope" = 'COMMUNITY' AND "reviewStatus" = 'SUSPENDED'`, { templateId })
        .execute();
      if ((result.affected ?? 0) === 0) return false;
      await em
        .createQueryBuilder()
        .comment('@cross-org: platform-admin community review reinstate, its open reports')
        .update(TemplateReport)
        .set({ status: TemplateReportStatusENUM.RESOLVED, resolvedByUserId: adminUserId })
        .where(`"templateId" = :templateId AND "status" = 'OPEN'`, { templateId })
        .execute();
      return true;
    });
    if (!reinstated) await this.classifyRaceLoss(templateId);

    await this.events.sendMessage(TEMPLATE_REINSTATED, {
      templateId,
      organizationId: row.organizationId!,
      actorUserId: adminUserId,
    } satisfies TemplateReinstatedPayload);

    return this.reloadAsAdminRow(templateId);
  }

  // ─── listReports ─────────────────────────────────────────────────────────

  async listReports(templateId: string): Promise<TemplateReportRowDTO[]> {
    const rows = await this.reportRead.find({
      where: { templateId },
      order: { createdAt: 'DESC' },
      comment: '@cross-org: platform-admin community review — reports for a template',
    });
    return rows.map(toTemplateReportRowDTO);
  }

  // ─── resolveReport ───────────────────────────────────────────────────────

  /**
   * Marks a single report RESOLVED and recomputes the parent Template's
   * display-only `reportCount` from the remaining OPEN rows — the same
   * `COUNT(*) ... WHERE status = 'OPEN'` `TemplateReportService.report()`
   * trusts as the source of truth, run inside the same transaction as the
   * resolving write so the recompute can never race a concurrent report
   * filing/resolution for this templateId.
   */
  async resolveReport(reportId: string, adminUserId: string): Promise<TemplateReportRowDTO> {
    const existing = await this.reportWrite.findOne({
      where: { reportId },
      comment: '@cross-org: platform-admin community review resolve-report existence check',
    });
    if (!existing) {
      throw new NotFoundException(`Template report ${reportId} not found`);
    }

    let resolved!: TemplateReport;
    await this.dataSource.transaction(async (em) => {
      const res = await em
        .getRepository(TemplateReport)
        .createQueryBuilder()
        .comment('@cross-org: platform-admin community review resolve-report')
        .update(TemplateReport)
        .set({ status: TemplateReportStatusENUM.RESOLVED, resolvedByUserId: adminUserId })
        .where('"reportId" = :reportId', { reportId })
        .execute();
      if ((res.affected ?? 0) === 0) {
        // Row vanished between the pre-check above and this write — same
        // "reclassify as 404" logic as the Template state-transitions, but
        // there is no wrong-state case for a report (only OPEN|RESOLVED, and
        // re-resolving an already-RESOLVED report is a harmless idempotent
        // no-op) — the only way affected can be 0 here is a hard-delete race.
        throw new NotFoundException(`Template report ${reportId} not found`);
      }

      const [{ openCount }] = await em.query<OpenCountRow[]>(`SELECT COUNT(*)::int AS "openCount" FROM "template_reports" WHERE "templateId" = $1 AND "status" = 'OPEN'`, [existing.templateId]);

      await em
        .getRepository(Template)
        .createQueryBuilder()
        .comment('@cross-org: platform-admin community review report-count recompute')
        .update(Template)
        .set({ reportCount: openCount })
        .where('"templateId" = :templateId', { templateId: existing.templateId })
        .execute();

      resolved = (await em.getRepository(TemplateReport).findOne({ where: { reportId } }))!;
    });

    return toTemplateReportRowDTO(resolved);
  }

  // ─── Private helpers ─────────────────────────────────────────────────────

  /**
   * Writer-read: loads via the write repo (never the replica) since every
   * caller uses this to gate an imminent write — same rationale as
   * `ConsentNoticeService`'s mutation reads (avoids acting on a stale replica
   * view immediately before a save).
   */
  private async loadOrThrow(templateId: string): Promise<Template> {
    const row = await this.templateWrite.findOne({
      where: { templateId, scope: TemplateScopeENUM.COMMUNITY },
      comment: '@cross-org: platform-admin community review — mutation precondition read',
    });
    if (!row) {
      throw new NotFoundException(`Community template ${templateId} not found`);
    }
    return row;
  }

  private wrongStateConflict(templateId: string, row: Template): ConflictException {
    return new ConflictException(`Community template ${templateId} is not in a state that allows this transition (reviewStatus=${String(row.reviewStatus)}, pendingReviewStatus=${String(row.pendingReviewStatus)})`);
  }

  /**
   * Reclassifies an affected===0 guarded write: the row moved between the
   * precondition read and the write (rare race) — missing now → 404,
   * otherwise → 409 describing its current state.
   */
  private async classifyRaceLoss(templateId: string): Promise<never> {
    const fresh = await this.templateWrite.findOne({
      where: { templateId, scope: TemplateScopeENUM.COMMUNITY },
      comment: '@cross-org: platform-admin community review — race-loss reclassification read',
    });
    if (!fresh) {
      throw new NotFoundException(`Community template ${templateId} not found`);
    }
    throw this.wrongStateConflict(templateId, fresh);
  }

  /**
   * Post-mutation reload projected to the admin review-queue DTO — the SAME
   * shape (and the same admin-only fields: scanVerdict / pendingScanVerdict /
   * pendingMetadata / publisher identity) `listQueue` returns, so a moderator
   * action's response is a proper DTO consistent with the queue and never a raw
   * `Template`. Returning the DTO (not the entity) is also what keeps the F3
   * `@Exclude` backstop from silently stripping fields the moderation UI needs:
   * the mapper produces a plain object, immune to the entity-scoped decorators.
   *
   * Reads via the WRITE datasource so it reflects the mutation just committed
   * (the replica may lag). Reuses `listQueue`'s org-name JOIN + correlated
   * OPEN-report COUNT(DISTINCT organizationId).
   */
  private async reloadAsAdminRow(templateId: string): Promise<AdminCommunityTemplateRowDTO> {
    return (await this.loadAdminRow(templateId)).row;
  }

  private async loadAdminRow(templateId: string): Promise<{ template: Template; row: AdminCommunityTemplateRowDTO }> {
    const { entities, raw } = await this.templateWrite
      .createQueryBuilder('t')
      .comment('@cross-org: platform-admin community review — one row from the primary')
      .leftJoin(Organization, 'org', 'org."organizationId" = t."organizationId"')
      .addSelect('org.name', 'orgName')
      .addSelect((sub) => sub.select('COUNT(DISTINCT r."organizationId")').from(TemplateReport, 'r').where(`r."templateId" = t."templateId" AND r."status" = 'OPEN'`), 'openReportOrgCount')
      .where(`t."templateId" = :templateId AND t."scope" = 'COMMUNITY'`, { templateId })
      .getRawAndEntities<AdminQueueRawRow>();

    const template = entities[0];
    if (!template) {
      throw new NotFoundException(`Community template ${templateId} not found`);
    }
    const row = toAdminCommunityTemplateRowDTO(template, {
      organizationName: raw[0]?.orgName ?? '',
      openReportOrgCount: Number(raw[0]?.openReportOrgCount ?? 0),
    });
    return { template, row };
  }
}
