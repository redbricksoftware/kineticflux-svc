import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Makes role_memberships uniqueness cover ACTIVE rows only.
 *
 * Revoking a platform role or removing an org member keeps the row with
 * isActive = false. The old constraint and index ignored isActive, so that row
 * blocked granting the same role again: the platform re-grant and the org re-add
 * returned 500, and SuperAdminSeedService failed at start-up when the bootstrap
 * admin held only a revoked grant.
 *
 * No row is changed or deleted. The new indexes are strictly weaker than what
 * they replace, so data that satisfied the old rules satisfies these. They are
 * created first: a database that somehow holds active duplicates fails here, with
 * the old rules still in place.
 *
 * Each statement waits at most 5s for its lock. DROP CONSTRAINT needs an ACCESS
 * EXCLUSIVE lock, and while it queues behind a long reader every other query on
 * the table queues behind it, sign-in included. On a timeout the transaction
 * rolls back, nothing has changed, and the next start tries again.
 */
export class RoleMembershipsActiveUniqueIndexes1781230000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`SET LOCAL lock_timeout = '5s'`);
    await queryRunner.query(`CREATE UNIQUE INDEX "UQ_role_memberships_active_user_role_org" ON "role_memberships" ("userId", "roleId", "organizationId") WHERE "isActive" = true`);
    await queryRunner.query(`CREATE UNIQUE INDEX "UQ_role_memberships_active_user_role_platform" ON "role_memberships" ("userId", "roleId") WHERE "organizationId" IS NULL AND "isActive" = true`);
    await queryRunner.query(`ALTER TABLE "role_memberships" DROP CONSTRAINT "UQ_role_memberships_user_role_org"`);
    await queryRunner.query(`DROP INDEX "public"."UQ_role_memberships_user_role_platform"`);
  }

  public down(_queryRunner: QueryRunner): Promise<void> {
    // Once a role has been revoked and granted again, the old constraint no longer
    // holds, and restoring it would mean deleting membership history.
    throw new Error('Down migration for RoleMembershipsActiveUniqueIndexes is not supported. Restoring the old constraint could require deleting revoked memberships.');
  }
}
