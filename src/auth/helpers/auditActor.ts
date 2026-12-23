import { PermissionENUM } from '@kineticflux/shared-dto';
import type { PlatformAuditActorRole } from '@kineticflux/shared-dto';
import type { RequestUser } from '../decorators/user.decorator.js';

/**
 * Actor identity threaded from a request principal into a mutation event's
 * payload so `MutationAuditConsumer` records WHO performed a privileged
 * mutation (SVC-SEC-134 / SVC-SEC-141) instead of the SYSTEM sentinel.
 */
export interface AuditActor {
  userId: string;
  role?: PlatformAuditActorRole;
}

/**
 * Derive the caller's platform-level role from their JWT permission snapshot.
 * Only the platform entry (organizationId === null) counts; SUPER_ADMIN wins
 * over PLATFORM_ADMIN. Returns undefined for a non-platform actor (the audit
 * consumer then records 'UNKNOWN' rather than fabricating a privileged role).
 */
export function derivePlatformActorRole(user: Partial<Pick<RequestUser, 'userPermissions'>>): PlatformAuditActorRole | undefined {
  const platformEntry = (user.userPermissions ?? []).find((e) => e.organizationId === null);
  if (!platformEntry) return undefined;
  if (platformEntry.permissions.includes(PermissionENUM.SUPER_ADMIN_SUPER_ADMIN)) return 'SUPER_ADMIN';
  if (platformEntry.permissions.includes(PermissionENUM.PLATFORM_ADMIN)) return 'PLATFORM_ADMIN';
  return undefined;
}

/** Build an AuditActor from a request principal (userId + derived platform role). */
export function auditActorOf(user: RequestUser): AuditActor {
  return { userId: user.sub, role: derivePlatformActorRole(user) };
}

/**
 * Spreadable actor fields for an emit payload. Additive: when no actor is
 * supplied the payload is left byte-for-byte unchanged (so behaviour and
 * existing exact-match emit assertions are preserved); when an actor is
 * supplied, `actorUserId` (+ `actorRole` when known) enrich the payload and
 * the audit consumer prefers them over the SYSTEM fallback.
 */
export function auditActorFields(actor?: AuditActor): { actorUserId?: string; actorRole?: PlatformAuditActorRole } {
  if (!actor) return {};
  return actor.role ? { actorUserId: actor.userId, actorRole: actor.role } : { actorUserId: actor.userId };
}
