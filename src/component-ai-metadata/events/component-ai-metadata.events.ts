/**
 * Event names emitted by ComponentAIMetadataService.
 * <feature>.<action> per KFEventEmitterV2's EVENT_NAME_REGEX naming rule.
 * Future audit-log + AI-Builder cache-invalidation hooks will subscribe here.
 */
import { ComponentAIMetadataSourceENUM } from '@kineticflux/shared-dto';

export const COMPONENT_AI_METADATA_UPSERTED = 'componentaimetadata.upserted';
export const COMPONENT_AI_METADATA_REMOVED = 'componentaimetadata.removed';

export interface ComponentAIMetadataUpsertedPayload {
  componentId: string;
  summarySource: ComponentAIMetadataSourceENUM;
  notesSource: ComponentAIMetadataSourceENUM;
  actorUserId: string;
}

export interface ComponentAIMetadataRemovedPayload {
  componentId: string;
  actorUserId: string;
}
