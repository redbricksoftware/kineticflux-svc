function isUuidString(v: unknown): v is string {
  return typeof v === 'string' && v.length === 36;
}

export function extractOrgId(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const p = payload as Record<string, any>;
  const candidates: unknown[] = [
    p.organizationId,
    p.orgId,
    p.organization?.id,
    p.flow?.organizationId,
    p.run?.organizationId,
    p.flowRun?.organizationId,
  ];
  const hit = candidates.find(isUuidString);
  return (hit as string) ?? null;
}

export function extractActorUserId(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const p = payload as Record<string, any>;
  const candidates: unknown[] = [
    p.userId,
    p.actorUserId,
    p.user?.id,
    p.actor?.id,
  ];
  const hit = candidates.find(isUuidString);
  return (hit as string) ?? null;
}
