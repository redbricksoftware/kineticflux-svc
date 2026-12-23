import { ConflictException, ForbiddenException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import type { AuditActor } from './auditActor.js';

/**
 * Refuse to close the account of a platform administrator, unless a super admin asks and
 * another super admin stays: taking the role away needs a super admin too, and nobody
 * else could appoint a new one. Call it before the write, in the same transaction. (svc-018-02)
 */
export async function assertMayClosePlatformAccount(em: EntityManager, userId: string, actor: AuditActor | undefined): Promise<void> {
  const held: Array<{ roleENUM: string }> = await em.query(
    `SELECT r."roleENUM" FROM "role_memberships" m JOIN "roles" r ON r."roleId" = m."roleId"
      WHERE m."userId" = $1 AND m."organizationId" IS NULL AND m."isActive" AND r."roleENUM" IN ('PLATFORM_ADMIN', 'SUPER_ADMIN')`,
    [userId],
  );
  if (held.length === 0) return;
  if (actor?.role !== 'SUPER_ADMIN') {
    throw new ForbiddenException({ code: 'NEEDS_SUPER_ADMIN', message: 'Only a super admin can close the account of a platform administrator.' });
  }
  if (held.some((r) => r.roleENUM === 'SUPER_ADMIN')) await assertAnotherSuperAdmin(em, userId);
}

/**
 * Refuse with 409 if nobody but this user is an active super admin. For all that takes
 * one away, before the write and in the same transaction: the lock on the role makes two
 * such requests wait for each other, and the second one sees what the first one left.
 */
export async function assertAnotherSuperAdmin(em: EntityManager, userId: string): Promise<void> {
  await em.query(`SELECT 1 FROM "roles" WHERE "roleENUM" = 'SUPER_ADMIN' FOR NO KEY UPDATE`);
  const others: unknown[] = await em.query(
    `SELECT 1 FROM "role_memberships" m
       JOIN "roles" r ON r."roleId" = m."roleId" AND r."roleENUM" = 'SUPER_ADMIN'
       JOIN "users" u ON u."userId" = m."userId" AND u."isAccountActive"
      WHERE m."organizationId" IS NULL AND m."isActive" AND m."userId" <> $1 LIMIT 1`,
    [userId],
  );
  if (others.length === 0) {
    throw new ConflictException({ code: 'LAST_SUPER_ADMIN', message: 'This is the last active super admin. Make another user a super admin first.' });
  }
}
