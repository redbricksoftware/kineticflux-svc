/**
 * Event names emitted by CategoryService.
 * Single-segment <feature>.<action> per KFEventEmitterV2 regex /^[a-z]+\.[a-z]+$/.
 */
export const CATEGORY_CREATED = 'category.created';
export const CATEGORY_UPDATED = 'category.updated';
export const CATEGORY_DELETED = 'category.deleted';

export interface CategoryMutationPayload {
  categoryId: string;
  name?: string;
  actorUserId: string;
}
