import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { TEMPLATE_ARCHIVED, TEMPLATE_COMMUNITY_PUBLISHED, TEMPLATE_CREATED, TEMPLATE_DELETED, TEMPLATE_UNARCHIVED, TEMPLATE_UPDATED, type CommunityTemplatePublishedPayload, type TemplateMutationPayload } from '../events/template.events.js';
import { CommunityTemplateScanService } from '../services/communityTemplateScan.service.js';

/**
 * Stub event controller for template mutations.
 *
 * Downstream consumers (audit log, analytics, Assist cache-invalidation) subscribe
 * here without needing to grep service code — per spec §9.
 *
 * Each handler is intentionally a no-op stub at foundation. Replace the logger
 * calls with real side-effects as those consumers are implemented.
 */
@Injectable()
export class TemplateEventsController {
  private readonly logger = new Logger(TemplateEventsController.name);

  constructor(private readonly scanService: CommunityTemplateScanService) {}

  /**
   * Community-template moderation trigger (spec §4.2): a template lands in
   * SCANNING (or pendingReviewStatus=SCANNING for an update) at publish time
   * and this handler runs the scan pipeline in-process. `scan()` never throws.
   */
  @OnEvent(TEMPLATE_COMMUNITY_PUBLISHED)
  async handleCommunityPublished(payload: CommunityTemplatePublishedPayload): Promise<void> {
    await this.scanService.scan(payload.templateId);
  }

  @OnEvent(TEMPLATE_CREATED)
  onCreated(payload: TemplateMutationPayload): void {
    this.logger.debug(`template.created: ${JSON.stringify(payload)}`);
  }

  @OnEvent(TEMPLATE_UPDATED)
  onUpdated(payload: TemplateMutationPayload): void {
    this.logger.debug(`template.updated: ${JSON.stringify(payload)}`);
  }

  @OnEvent(TEMPLATE_ARCHIVED)
  onArchived(payload: TemplateMutationPayload): void {
    this.logger.debug(`template.archived: ${JSON.stringify(payload)}`);
  }

  @OnEvent(TEMPLATE_UNARCHIVED)
  onUnarchived(payload: TemplateMutationPayload): void {
    this.logger.debug(`template.unarchived: ${JSON.stringify(payload)}`);
  }

  @OnEvent(TEMPLATE_DELETED)
  onDeleted(payload: TemplateMutationPayload): void {
    this.logger.debug(`template.deleted: ${JSON.stringify(payload)}`);
  }
}
