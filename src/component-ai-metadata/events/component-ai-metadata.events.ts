/**
 * Event names emitted by ComponentAIMetadataService.
 * Single-segment <feature>.<action> per IBEventEmitterV2 regex /^[a-z]+\.[a-z]+$/.
 * Future audit-log + AI-Builder cache-invalidation hooks will subscribe here.
 */
import { ComponentAIMetadataSourceENUM } from '@integrationbuilder/shared-dto';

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
