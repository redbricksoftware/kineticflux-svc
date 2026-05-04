import { NotFoundException } from '@nestjs/common';

/**
 * Asserts that `targetOrgId` (the org id read off a loaded entity) matches
 * `actorOrgId` (the :orgId path param). On mismatch throws NotFoundException —
 * the cross-org error code is 404, not 403, to avoid existence leaks.
 */
export function guardAssistOrgScope(actorOrgId: string, targetOrgId: string): void {
  if (!targetOrgId || actorOrgId !== targetOrgId) {
    throw new NotFoundException();
  }
}
