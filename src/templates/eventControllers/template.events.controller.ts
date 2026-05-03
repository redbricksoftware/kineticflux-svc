import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import {
  TEMPLATE_ARCHIVED,
  TEMPLATE_CREATED,
  TEMPLATE_DELETED,
  TEMPLATE_UNARCHIVED,
  TEMPLATE_UPDATED,
  type TemplateMutationPayload,
} from '../events/template.events';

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

  @OnEvent(TEMPLATE_CREATED)
  async onCreated(payload: TemplateMutationPayload): Promise<void> {
    this.logger.debug(`template.created: ${JSON.stringify(payload)}`);
  }

  @OnEvent(TEMPLATE_UPDATED)
  async onUpdated(payload: TemplateMutationPayload): Promise<void> {
    this.logger.debug(`template.updated: ${JSON.stringify(payload)}`);
  }

  @OnEvent(TEMPLATE_ARCHIVED)
  async onArchived(payload: TemplateMutationPayload): Promise<void> {
    this.logger.debug(`template.archived: ${JSON.stringify(payload)}`);
  }

  @OnEvent(TEMPLATE_UNARCHIVED)
  async onUnarchived(payload: TemplateMutationPayload): Promise<void> {
    this.logger.debug(`template.unarchived: ${JSON.stringify(payload)}`);
  }

  @OnEvent(TEMPLATE_DELETED)
  async onDeleted(payload: TemplateMutationPayload): Promise<void> {
    this.logger.debug(`template.deleted: ${JSON.stringify(payload)}`);
  }
}
