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

/**
 * True when `err` is a Postgres unique-violation (SQLSTATE 23505) against the
 * named constraint/unique-index. TypeORM's `QueryFailedError` copies every
 * property of the driver's raw `pg` error (except `name`) onto itself — see
 * `typeorm/error/QueryFailedError.js` — so `.code` / `.constraint` are
 * available directly on the `QueryFailedError` instance. Postgres reports the
 * same `constraint` name for a `CREATE UNIQUE INDEX` as for a named
 * `UNIQUE` table constraint, so this works against
 * `uq_template_reports_open_per_user` (a partial unique index — see the
 * `CommunityTemplates` migration) the same way it would against a `UNIQUE`
 * constraint.
 *
 * Community-templates Task 8 (spec §6): used by `TemplateReportService.report`
 * to translate a duplicate-open-report insert into a 409, instead of the
 * message-substring approach `rethrowIfNameCollision` uses above (a
 * constraint-name + code check is less brittle than matching on the driver's
 * free-text error message).
 */
export function isUniqueViolation(err: unknown, constraint: string): boolean {
  return err instanceof QueryFailedError && (err as QueryFailedError & { code?: string; constraint?: string }).code === '23505' && (err as QueryFailedError & { constraint?: string }).constraint === constraint;
}
