import type { Template, TemplateDetailDTO, TemplateRowDTO } from '@kineticflux/shared-dto';
import { toCategoryRowDTO } from '../../categories/mappers/category.mapper.js';

/**
 * Entity→DTO mappers for Template (SVC-QUAL-001). Replace the prior
 * `as unknown as TemplateDetailDTO`/`TemplateRowDTO` casts in the controllers
 * with an explicit, compiler-checked field list — a shape drift between
 * `Template` and its DTOs now fails to compile instead of silently
 * serializing (e.g. the `organization` relation is deliberately dropped here).
 */
export function toTemplateRowDTO(t: Template): TemplateRowDTO {
  return {
    templateId: t.templateId,
    scope: t.scope,
    organizationId: t.organizationId,
    name: t.name,
    description: t.description,
    icon: t.icon,
    gradient: t.gradient,
    aiSummary: t.aiSummary,
    aiUsageNotes: t.aiUsageNotes,
    status: t.status,
    categories: (t.categories ?? []).map(toCategoryRowDTO),
    createdBy: t.createdBy,
    createdAt: t.createdAt,
    lockVersion: t.lockVersion,
    updatedBy: t.updatedBy,
    updatedAt: t.updatedAt,
  };
}

export function toTemplateDetailDTO(t: Template): TemplateDetailDTO {
  return {
    ...toTemplateRowDTO(t),
    nodes: t.nodes,
    edges: t.edges,
  };
}
