import { TemplateAttributionENUM, type CommunityTemplateDetailDTO, type CommunityTemplateRowDTO, type Template } from '@kineticflux/shared-dto';
import { toCategoryRowDTO } from '../../categories/mappers/category.mapper.js';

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
 * (already-blanked) graph. Spreads the SAFE row DTO (not the entity), so the
 * same whitelist/anonymity guarantees carry through.
 */
export function toCommunityTemplateDetailDTO(t: Template, extras: CommunityTemplateRowExtras): CommunityTemplateDetailDTO {
  return {
    ...toCommunityTemplateRowDTO(t, extras),
    nodes: t.nodes,
    edges: t.edges,
  };
}
