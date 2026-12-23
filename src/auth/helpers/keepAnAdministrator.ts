import { ConflictException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';

/**
 * An administrator is an active member whose role is OWNER or ADMIN and whose
 * account is active. The two count alike, because either can run the organization
 * and appoint another ADMIN. Only an OWNER can appoint an OWNER (svc-073-04).
 */
const IS_ADMINISTERED_BY = `SELECT 1 FROM "role_memberships" m
  JOIN "roles" r ON r."roleId" = m."roleId" AND r."roleENUM" IN ('OWNER', 'ADMIN')
  JOIN "users" u ON u."userId" = m."userId" AND u."isAccountActive"
  WHERE m."organizationId" = o."organizationId" AND m."isActive"`;

/**
 * Run a `change` that can take administration of an organization away from a user,
 * and refuse it with 409 if nobody else is left to administer it (ruling D34).
 * Platform staff could not repair that: they may not grant these roles.
 *
 * Every removal, demotion or deactivation of a membership (pass its organization)
 * and every closing of an account (pass none: all its organizations are checked)
 * goes through here, inside the caller's transaction, which must do its writes in
 * `change`. The user is locked before the organizations, and those in the order
 * of their id, so two such requests wait for each other and the second one sees
 * what the first one left. The lock on the user is a full one: a membership being
 * inserted for that user holds a key lock on the row and has to wait as well.
 */
export async function keepAnAdministrator(em: EntityManager, userId: string, organizationId: string | null, change: () => Promise<void>): Promise<void> {
  await em.query(`SELECT 1 FROM "users" WHERE "userId" = $1 FOR UPDATE`, [userId]);
  const administered: Array<{ organizationId: string }> = await em.query(
    `SELECT o."organizationId" FROM "organizations" o
      WHERE o."deletedDate" IS NULL AND ($2::uuid IS NULL OR o."organizationId" = $2) AND EXISTS (${IS_ADMINISTERED_BY} AND m."userId" = $1)
      ORDER BY o."organizationId" FOR NO KEY UPDATE`,
    [userId, organizationId],
  );
  await change();
  if (administered.length === 0) return;
  const orphaned: Array<{ organizationId: string }> = await em.query(`SELECT o."organizationId" FROM "organizations" o WHERE o."organizationId" = ANY($1::uuid[]) AND NOT EXISTS (${IS_ADMINISTERED_BY}) ORDER BY 1`, [
    administered.map((o) => o.organizationId),
  ]);
  if (orphaned.length > 0) {
    throw new ConflictException({
      code: 'LAST_ADMINISTRATOR',
      message: 'This is the last active owner or admin of an organization. Make another member an owner or admin first.',
      organizationIds: orphaned.map((o) => o.organizationId),
    });
  }
}
