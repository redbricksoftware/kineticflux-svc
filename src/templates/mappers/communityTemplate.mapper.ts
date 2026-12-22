import { TemplateAttributionENUM, type AdminCommunityTemplateRowDTO, type CommunityTemplateDetailDTO, type CommunityTemplateRowDTO, type Template, type TemplateReport, type TemplateReportRowDTO } from '@kineticflux/shared-dto';
import { toCategoryRowDTO } from '../../categories/mappers/category.mapper.js';
import { boundVerdict } from '../services/templateScanFindings.js';

/**
 * Extra per-row values the mapper cannot derive from the `Template` entity
 * alone: rating aggregates (from `template_ratings`, a separate table with no
 * FK-loaded relation here) and the publishing org's display name (from a
 * raw-select JOIN in the catalog query — see CommunityTemplateService.listCommunity).
 */
export interface CommunityTemplateRowExtras {
  thumbsUpCount: number;
  viewerHasThumbsUp: boolean;
  /** Publishing org's display name; pass null when unknown/not needed (e.g. ANONYMOUS attribution). */
  orgName: string | null;
}

/**
 * Entity→DTO mapper for the cross-org community catalog row
 * (community-templates Task 7, spec §5/§9).
 *
 * SECURITY-CRITICAL: this is an EXPLICIT field whitelist — never spread the
 * `Template` entity. `CommunityTemplateRowDTO` is served to every org member
 * who can see the community catalog, so it must NEVER carry:
 *   - `organizationId` (publisher org's identity)
 *   - `publishedByUserId` (publisher user's identity)
 *   - `scanVerdict` (admin-only scan detail — see AdminCommunityTemplateRowDTO)
 *   - `sourceFlowId` (provenance into the publisher's private flow graph)
 *
 * `attributionLabel` is the ONE place org identity may leak, and only when
 * the publisher opted into `ORG_NAME` attribution; `ANONYMOUS` always maps
 * to `null` regardless of what `extras.orgName` was passed.
 */
export function toCommunityTemplateRowDTO(t: Template, extras: CommunityTemplateRowExtras): CommunityTemplateRowDTO {
  return {
    templateId: t.templateId,
    name: t.name,
    description: t.description,
    icon: t.icon,
    gradient: t.gradient,
    categories: (t.categories ?? []).map(toCategoryRowDTO),
    attributionLabel: t.attribution === TemplateAttributionENUM.ORG_NAME ? extras.orgName : null,
    installCount: t.installCount,
    thumbsUpCount: extras.thumbsUpCount,
    viewerHasThumbsUp: extras.viewerHasThumbsUp,
    approvedAt: t.approvedAt ? t.approvedAt.toISOString() : null,
    createdAt: t.createdAt.toISOString(),
  };
}

/**
 * Detail DTO for a single LIVE community template — the row fields plus the
 * graph. Spreads the SAFE row DTO (not the entity), so the same
 * whitelist/anonymity guarantees carry through.
 *
 * `t.nodes` is served verbatim here; the SECRET-blanking is the caller's
 * responsibility. `CommunityTemplateService.getDetail` re-runs the manifest-
 * driven serve backstop (`blankSecretFieldsForServe`) on the entity before
 * calling this mapper, so a HISTORICAL row published while the publish-time
 * blanker was a no-op cannot leak its stored secrets cross-org (SVC-SEC-146).
 */
export function toCommunityTemplateDetailDTO(t: Template, extras: CommunityTemplateRowExtras): CommunityTemplateDetailDTO {
  return {
    ...toCommunityTemplateRowDTO(t, extras),
    nodes: t.nodes,
    edges: t.edges,
  };
}

/**
 * Extra per-row values the admin mapper cannot derive from the `Template`
 * entity alone: the publishing org's display name (raw-select JOIN — see
 * CommunityTemplateReviewService.listQueue) and the per-row correlated
 * COUNT(DISTINCT organizationId) over OPEN reports.
 */
export interface AdminCommunityTemplateRowExtras {
  organizationName: string;
  openReportOrgCount: number;
}

/**
 * Entity→DTO mapper for the PLATFORM_ADMIN review queue row
 * (community-templates Task 9, spec §9).
 *
 * SECURITY-CRITICAL, in the OPPOSITE direction from `toCommunityTemplateRowDTO`:
 * this is the ONE mapper allowed to carry `scanVerdict` / `pendingScanVerdict`
 * / `organizationId` / `publishedByUserId` — every field the consumer-facing
 * mapper above whitelists OUT. Never reuse this mapper on an org-facing route;
 * never reuse the consumer mapper on the admin review queue.
 */
export function toAdminCommunityTemplateRowDTO(t: Template, extras: AdminCommunityTemplateRowExtras): AdminCommunityTemplateRowDTO {
  return {
    templateId: t.templateId,
    name: t.name,
    description: t.description,
    organizationId: t.organizationId!,
    organizationName: extras.organizationName,
    publishedByUserId: t.publishedByUserId!,
    attribution: t.attribution!,
    reviewStatus: t.reviewStatus!,
    pendingReviewStatus: t.pendingReviewStatus,
    scanVerdict: boundVerdict(t.scanVerdict),
    pendingScanVerdict: boundVerdict(t.pendingScanVerdict),
    // SVC-SEC-242: since the update path no longer publishes metadata ahead of
    // the scan, `name`/`description` above are the CURRENT LIVE text. The
    // proposed text a moderator is actually ruling on lives here. Admin-only,
    // like the verdicts — the consumer mapper must never carry it.
    pendingMetadata: t.pendingMetadata,
    reviewNote: t.reviewNote,
    installCount: t.installCount,
    reportCount: t.reportCount,
    openReportOrgCount: extras.openReportOrgCount,
    createdAt: t.createdAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
  };
}

/** Entity→DTO mapper for a single report row on the admin review queue (Task 9, spec §9). */
export function toTemplateReportRowDTO(r: TemplateReport): TemplateReportRowDTO {
  return {
    reportId: r.reportId,
    templateId: r.templateId,
    reportedByUserId: r.reportedByUserId,
    organizationId: r.organizationId,
    reason: r.reason,
    note: r.note,
    status: r.status,
    resolvedByUserId: r.resolvedByUserId,
    createdAt: r.createdAt.toISOString(),
  };
}
