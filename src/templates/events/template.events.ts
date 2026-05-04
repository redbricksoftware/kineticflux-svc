import type { TemplateScopeENUM } from '@kineticflux/shared-dto';

/**
 * Event names emitted by TemplateService.
 * Single-segment <feature>.<action> per KFEventEmitterV2 regex /^[a-z]+\.[a-z]+$/.
 */
export const TEMPLATE_CREATED = 'template.created';
export const TEMPLATE_UPDATED = 'template.updated';
export const TEMPLATE_ARCHIVED = 'template.archived';
export const TEMPLATE_UNARCHIVED = 'template.unarchived';
export const TEMPLATE_DELETED = 'template.deleted';
// NOTE: name is intentionally a single-segment <feature>.<action> ('template.platformingest')
// to comply with KFEventEmitterV2's /^[a-z]+\.[a-z]+$/ regex. The constant identifier
// preserves the more descriptive _PLATFORM_INGESTED_FROM_ORG suffix for readability.
export const TEMPLATE_PLATFORM_INGESTED_FROM_ORG = 'template.platformingest';

export interface TemplateMutationPayload {
  templateId: string;
  scope: TemplateScopeENUM;
  organizationId: string | null;
  name?: string;
  actorUserId: string;
}
