import { ConflictException } from '@nestjs/common';
import { QueryFailedError } from 'typeorm';

/** Unique index defined in the InitialSchema migration (templates.name per organizationId/PLATFORM). */
const UQ_NAME_SCOPE = 'uq_template_name_per_scope';

/**
 * Translates a template `save()` unique-constraint violation into the
 * documented 409 `ConflictException`; any other error is rethrown unchanged.
 * Always throws (never returns) — extracted (community-templates Task 6)
 * from `TemplateService`'s private `_rethrowIfNameCollision` so
 * `CommunityTemplateService` can share the identical 409 mapping.
 */
export function rethrowIfNameCollision(err: unknown): never {
  if (err instanceof QueryFailedError && err.message.includes(UQ_NAME_SCOPE)) {
    throw new ConflictException('Template name already exists in this scope');
  }
  throw err;
}
