import type { EntityManager } from 'typeorm';

/**
 * Whether this person typed the value that the secret has now into a form of this conversation, so
 * that they know it already. Not one that was stored since, or another secret of that name (svc-1003-01). Only SecretFromFormService writes `enteredByUserId`: what a client
 * sends as an answer to a form ends up in `values`.
 */
export async function hasEntered(m: Pick<EntityManager, 'query'>, where: { organizationId: string; conversationId: string; userId: string }, variableName: string): Promise<boolean> {
  const rows: unknown[] = await m.query(
    `SELECT 1 FROM "assist_messages" m, jsonb_array_elements(m."blocks") b, "secret_refs" s
      WHERE m."organizationId" = $1 AND m."conversationId" = $2 AND b->>'kind' = 'form-submission' AND b->>'enteredByUserId' = $3
        AND jsonb_path_exists(b->'values', '$.* ? (@ == $name)', jsonb_build_object('name', $4::text))
        AND s."organizationId" = $1 AND s."name" = $4 AND s."isActive" AND s."secretRefId"::text = b->>'secretRefId' AND s."valueVersion"::text = b->>'valueVersion' LIMIT 1`,
    [where.organizationId, where.conversationId, where.userId, variableName],
  );
  return rows.length > 0;
}
