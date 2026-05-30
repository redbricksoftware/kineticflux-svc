function isUuidString(v: unknown): v is string {
  return typeof v === 'string' && v.length === 36;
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

export function extractActorUserId(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const p = payload as Record<string, unknown>;
  const candidates: unknown[] = [p.userId, p.actorUserId, prop(p.user, 'id'), prop(p.actor, 'id')];
  return candidates.find(isUuidString) ?? null;
}
