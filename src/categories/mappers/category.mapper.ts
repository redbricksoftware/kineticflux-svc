import type { Category, CategoryColorKey, CategoryRowDTO } from '@kineticflux/shared-dto';

/**
 * Entity→DTO mapper for Category (SVC-QUAL-001). Replaces the prior
 * `as unknown as CategoryRowDTO` cast in the controllers with an explicit,
 * compiler-checked field list — a shape drift between `Category` and
 * `CategoryRowDTO` now fails to compile instead of silently serializing.
 */
export function toCategoryRowDTO(c: Category): CategoryRowDTO {
  return {
    categoryId: c.categoryId,
    name: c.name,
    icon: c.icon,
    // `Category.color` is stored as a plain varchar; the DTO narrows it to the
    // curated palette union for API consumers.
    color: c.color as CategoryColorKey,
    description: c.description,
    createdBy: c.createdBy,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  };
}
