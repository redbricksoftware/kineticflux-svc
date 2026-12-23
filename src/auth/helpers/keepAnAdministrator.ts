import { ConflictException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';

/** The active members with one of these roles whose account is active, for the organization `o`. */
const held = (...roles: string[]): string => `SELECT 1 FROM "role_memberships" m
  JOIN "roles" r ON r."roleId" = m."roleId" AND r."roleENUM" IN (${roles.map((r) => `'${r}'`).join(', ')})
  JOIN "users" u ON u."userId" = m."userId" AND u."isAccountActive"
  WHERE m."organizationId" = o."organizationId" AND m."isActive"`;

/** Either can run the organization and appoint another ADMIN. Only an OWNER can appoint an OWNER (svc-073-04). */
const IS_ADMINISTERED_BY = held('OWNER', 'ADMIN');
const IS_OWNED_BY = held('OWNER');

/** The organizations of these ids that lost what they need: an administrator, and an owner if they had one. */
export async function withoutAdministration(em: EntityManager, administered: ReadonlyArray<{ organizationId: string; owned: boolean }>): Promise<Array<{ organizationId: string; owned: boolean }>> {
  const left: Array<{ organizationId: string; hasOwner: boolean; hasAdministrator: boolean }> = await em.query(
    `SELECT o."organizationId", EXISTS (${IS_OWNED_BY}) AS "hasOwner", EXISTS (${IS_ADMINISTERED_BY}) AS "hasAdministrator" FROM "organizations" o WHERE o."organizationId" = ANY($1::uuid[])`,
    [administered.map((o) => o.organizationId)],
  );
  const kept = new Map(left.map((o) => [o.organizationId, o]));
  return administered.filter(({ organizationId, owned }) => !(owned ? kept.get(organizationId)?.hasOwner : kept.get(organizationId)?.hasAdministrator));
}

/**
 * Run a `change` that can take administration of an organization away from a user,
 * and refuse it with 409 if nobody else is left to administer it (ruling D34), or if
 * it had an owner and has none left (D82): an ADMIN could never appoint a new one.
 * Platform staff could not repair that: they may not grant these roles. For an
 * administrator who is lost or not to be trusted there is CloseAdministratorService (D43).
 *
 * Every removal, demotion or deactivation of a membership (pass its organization)
 * and every closing of an account (pass none: all its organizations are checked)
 * goes through here, inside the caller's transaction, which must do its writes in
 * `change`. The user is locked before the organizations, and those in the order
 * of their id, so two such requests wait for each other and the second one sees
 * what the first one left. The lock on the user is a full one: a membership being
 * inserted for that user holds a key lock on the row and has to wait as well.
 *
 * `change` gets the organizations that the user administered before it.
 */
export async function keepAnAdministrator(em: EntityManager, userId: string, organizationId: string | null, change: (administered: ReadonlyArray<{ organizationId: string; owned: boolean }>) => Promise<void>): Promise<void> {
  await em.query(`SELECT 1 FROM "users" WHERE "userId" = $1 FOR UPDATE`, [userId]);
  const administered: Array<{ organizationId: string; owned: boolean }> = await em.query(
    `SELECT o."organizationId", EXISTS (${IS_OWNED_BY} AND m."userId" = $1) AS "owned" FROM "organizations" o
      WHERE o."deletedDate" IS NULL AND ($2::uuid IS NULL OR o."organizationId" = $2) AND EXISTS (${IS_ADMINISTERED_BY} AND m."userId" = $1)
      ORDER BY o."organizationId" FOR NO KEY UPDATE`,
    [userId, organizationId],
  );
  await change(administered);
  if (administered.length === 0) return;
  const orphaned = await withoutAdministration(em, administered);
  if (orphaned.length === 0) return;
  const organizationIds = orphaned.map((o) => o.organizationId);
  if (orphaned.some((o) => o.owned)) {
    throw new ConflictException({ code: 'LAST_OWNER', message: 'This is the last active owner of an organization. Make another member an owner first.', organizationIds });
  }
  throw new ConflictException({ code: 'LAST_ADMINISTRATOR', message: 'This is the last active owner or admin of an organization. Make another member an owner or admin first.', organizationIds });
}
