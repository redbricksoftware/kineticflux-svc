import type { EntityManager } from 'typeorm';

/**
 * Whether this person typed the secret into a form of this conversation, so that they
 * know it already. Only SecretFromFormService writes `enteredByUserId`: what a client
 * sends as an answer to a form ends up in `values`.
 */
export async function hasEntered(m: Pick<EntityManager, 'query'>, where: { organizationId: string; conversationId: string; userId: string }, variableName: string): Promise<boolean> {
  const rows: unknown[] = await m.query(
    `SELECT 1 FROM "assist_messages" m, jsonb_array_elements(m."blocks") b
      WHERE m."organizationId" = $1 AND m."conversationId" = $2 AND b->>'kind' = 'form-submission' AND b->>'enteredByUserId' = $3
        AND jsonb_path_exists(b->'values', '$.* ? (@ == $name)', jsonb_build_object('name', $4::text)) LIMIT 1`,
    [where.organizationId, where.conversationId, where.userId, variableName],
  );
  return rows.length > 0;
}
