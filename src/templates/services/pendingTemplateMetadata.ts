import type { PendingTemplateMetadata, Template } from '@kineticflux/shared-dto';
import type { QueryDeepPartialEntity } from 'typeorm';

/**
 * SVC-SEC-242 — the two halves of promoting a staged community-template
 * metadata update, kept in one file because they must agree.
 *
 * `pendingMetadata` is written by `CommunityTemplateService.publishUpdate` and
 * promoted at THREE places — the scan's auto-approve branch, the moderator
 * approve, and (implicitly) never on reject. Each of those is a different write
 * style (`.set()` on a QueryBuilder vs an entity assignment), so the field list
 * would drift if each spelled it out. Add a field to `PendingTemplateMetadata`
 * and both helpers below pick it up; miss one and the compiler complains here
 * rather than at 2am in the catalog.
 */

/** Entity-style promote — assigns staged metadata onto the live columns in place. */
export function applyTemplateMetadata(template: Template, metadata: PendingTemplateMetadata): void {
  template.name = metadata.name;
  template.description = metadata.description;
  template.icon = metadata.icon;
  template.gradient = metadata.gradient;
  template.attribution = metadata.attribution;
}

/**
 * QueryBuilder-style promote — the same assignment as a `.set()` fragment, for
 * the guarded conditional UPDATEs in the scan and review services.
 *
 * Returns `{}` when nothing is staged: a LIVE row can carry a pending GRAPH
 * with no pending metadata (any row staged before this column existed), and
 * promoting `null` over a live name would blank the catalog entry. Absent
 * staged metadata means "the live metadata is already correct", never "clear
 * it".
 *
 * `pendingMetadata: null` is always included so the staging slot is released
 * whenever the rest of the pending columns are.
 */
export function promoteTemplateMetadataSet(metadata: PendingTemplateMetadata | null): QueryDeepPartialEntity<Template> {
  if (!metadata) return { pendingMetadata: null };
  return {
    name: metadata.name,
    description: metadata.description,
    icon: metadata.icon,
    gradient: metadata.gradient,
    attribution: metadata.attribution,
    pendingMetadata: null,
  };
}
