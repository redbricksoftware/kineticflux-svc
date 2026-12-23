/**
 * svc-28-F4: validates true UUID shape, not just length===36.
 * Any 36-character non-UUID string (e.g. an arbitrary slug) would pass the
 * old length-only check and land in the platform_event_logs organisationId /
 * actorUserId columns, corrupting org- and actor-filtered queries.
 */
const UUID_SHAPE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuidString(v: unknown): v is string {
  return typeof v === 'string' && UUID_SHAPE_RE.test(v);
}

/** Read `obj[key]` when obj is a record, else undefined — for safe nested probing. */
function prop(obj: unknown, key: string): unknown {
  return typeof obj === 'object' && obj !== null ? (obj as Record<string, unknown>)[key] : undefined;
}

export function extractOrgId(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const p = payload as Record<string, unknown>;
  const candidates: unknown[] = [p.organizationId, p.orgId, prop(p.organization, 'id'), prop(p.flow, 'organizationId'), prop(p.run, 'organizationId'), prop(p.flowRun, 'organizationId')];
  return candidates.find(isUuidString) ?? null;
}

/** In these events `userId` is the person it was done to. */
const ABOUT_A_USER = /^(user|membership)\./;

export function extractActorUserId(payload: unknown, eventName: string): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const p = payload as Record<string, unknown>;
  const candidates: unknown[] = [p.actorUserId, prop(p.actor, 'userId'), prop(p.actor, 'id')];
  if (!ABOUT_A_USER.test(eventName)) candidates.push(p.userId, prop(p.user, 'id'));
  return candidates.find(isUuidString) ?? null;
}
