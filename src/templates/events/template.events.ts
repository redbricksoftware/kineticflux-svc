import type { TemplateScopeENUM } from '@kineticflux/shared-dto';

/**
 * Event names emitted by TemplateService.
 * <feature>.<action> per KFEventEmitterV2 regex; action may use snake_case.
 */
export const TEMPLATE_CREATED = 'template.created';
export const TEMPLATE_UPDATED = 'template.updated';
export const TEMPLATE_ARCHIVED = 'template.archived';
export const TEMPLATE_UNARCHIVED = 'template.unarchived';
export const TEMPLATE_DELETED = 'template.deleted';
export const TEMPLATE_PLATFORM_INGESTED_FROM_ORG = 'template.platform_ingested_from_org';

export interface TemplateMutationPayload {
  templateId: string;
  scope: TemplateScopeENUM;
  organizationId: string | null;
  name?: string;
  actorUserId: string;
}
