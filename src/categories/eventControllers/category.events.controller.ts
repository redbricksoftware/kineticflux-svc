import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import {
  CATEGORY_CREATED,
  CATEGORY_DELETED,
  CATEGORY_UPDATED,
  type CategoryMutationPayload,
} from '../events/category.events';

/**
 * Stub event controller for category mutations.
 *
 * Downstream consumers (audit log, analytics, Assist cache-invalidation) subscribe
 * here without needing to grep service code — per spec §9.
 *
 * Each handler is intentionally a no-op stub at foundation. Replace the logger
 * calls with real side-effects as those consumers are implemented.
 */
@Injectable()
export class CategoryEventsController {
  private readonly logger = new Logger(CategoryEventsController.name);

  @OnEvent(CATEGORY_CREATED)
  async onCreated(payload: CategoryMutationPayload): Promise<void> {
    this.logger.debug(`category.created: ${JSON.stringify(payload)}`);
  }

  @OnEvent(CATEGORY_UPDATED)
  async onUpdated(payload: CategoryMutationPayload): Promise<void> {
    this.logger.debug(`category.updated: ${JSON.stringify(payload)}`);
  }

  @OnEvent(CATEGORY_DELETED)
  async onDeleted(payload: CategoryMutationPayload): Promise<void> {
    this.logger.debug(`category.deleted: ${JSON.stringify(payload)}`);
  }
}
