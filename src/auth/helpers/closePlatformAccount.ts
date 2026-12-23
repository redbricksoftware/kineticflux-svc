import { ConflictException, ForbiddenException } from '@nestjs/common';
import { RefreshTokenSession, User } from '@kineticflux/shared-dto';
import type { EntityManager } from 'typeorm';
import type { AuditActor } from './auditActor.js';

/**
 * Refuse to close the account of a platform administrator, unless a super admin asks and
 * another super admin stays: taking the role away needs a super admin too, and nobody
 * else could appoint a new one. Call it before the write, in the same transaction. (svc-018-02)
 *
 * Also to take away the password of one, who cannot sign in without it. (svc-973-04)
 */
export async function assertMayClosePlatformAccount(em: EntityManager, userId: string, actor: AuditActor | undefined): Promise<void> {
  const held = await platformRolesNeedingSuperAdmin(em, userId, actor);
  if (held.includes('SUPER_ADMIN')) await assertAnotherSuperAdmin(em, userId);
}

/** Close an account, with `changes` made at the same time. Call it inside `keepAnAdministrator`. */
export async function closeAccount(em: EntityManager, userId: string, actor: AuditActor | undefined, changes: { name?: string } = {}): Promise<void> {
  await assertMayClosePlatformAccount(em, userId, actor);
  await em.update(User, { userId }, { ...changes, isAccountActive: false });
  // Invalidates the access tokens that are out (H1).
  await em.increment(User, { userId }, 'tokenVersion', 1);
  // Or an old refresh cookie would work again once the account is reopened (svc-914-03).
  await em.delete(RefreshTokenSession, { user: { userId } });
}

/** The same for opening it again, which gives the role back: a super admin may have closed it. (svc-962-01) */
export async function assertMayReopenPlatformAccount(em: EntityManager, userId: string, actor: AuditActor | undefined): Promise<void> {
  await platformRolesNeedingSuperAdmin(em, userId, actor);
}

/** The platform roles of the account. 403 if it has one and somebody else than a super admin asks. */
async function platformRolesNeedingSuperAdmin(em: EntityManager, userId: string, actor: AuditActor | undefined): Promise<string[]> {
  const held: Array<{ roleENUM: string }> = await em.query(
    `SELECT r."roleENUM" FROM "role_memberships" m JOIN "roles" r ON r."roleId" = m."roleId"
      WHERE m."userId" = $1 AND m."organizationId" IS NULL AND m."isActive" AND r."roleENUM" IN ('PLATFORM_ADMIN', 'SUPER_ADMIN')`,
    [userId],
  );
  if (held.length > 0 && actor?.role !== 'SUPER_ADMIN') {
    throw new ForbiddenException({ code: 'NEEDS_SUPER_ADMIN', message: 'Only a super admin can close or reopen the account of a platform administrator, or take its password away.' });
  }
  return held.map((r) => r.roleENUM);
}

/**
 * Refuse with 409 if nobody but this user is an active super admin who can sign in, which
 * takes a password. For all that takes one away, with the user locked already (svc-962-02), before the write and in the same transaction: the lock on the role makes two
 * such requests wait for each other, and the second one sees what the first one left.
 */
export async function assertAnotherSuperAdmin(em: EntityManager, userId: string): Promise<void> {
  await em.query(`SELECT 1 FROM "roles" WHERE "roleENUM" = 'SUPER_ADMIN' FOR NO KEY UPDATE`);
  const others: unknown[] = await em.query(
    `SELECT 1 FROM "role_memberships" m
       JOIN "roles" r ON r."roleId" = m."roleId" AND r."roleENUM" = 'SUPER_ADMIN'
       JOIN "users" u ON u."userId" = m."userId" AND u."isAccountActive" AND u."hashedPassword" IS NOT NULL
      WHERE m."organizationId" IS NULL AND m."isActive" AND m."userId" <> $1 LIMIT 1`,
    [userId],
  );
  if (others.length === 0) {
    throw new ConflictException({ code: 'LAST_SUPER_ADMIN', message: 'This is the last active super admin. Make another user a super admin first.' });
  }
}
