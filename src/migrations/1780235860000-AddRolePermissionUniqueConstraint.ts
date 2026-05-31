import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * S14 HIGH-1: RolePermission unique constraint on (roleId, permissionId).
 *
 * The role_permissions table had no UNIQUE constraint, so running the RBAC seed
 * more than once (or any double-save) silently inserted duplicate rows. A single
 * softRemove revoke would leave the second duplicate row effective — a RBAC
 * correctness hole.
 *
 * This migration:
 *   1. Deduplicates existing rows — keeps the row with the lowest rolePermissionId
 *      (earliest by uuidv7 time-ordering) and deletes later duplicates.
 *   2. Adds UNIQUE (roleId, permissionId) so future duplicates are rejected at
 *      the DB layer.
 *
 * The seed (rbacSeed.service.ts) is updated separately to use findOne-or-skip
 * which is already idempotent; the constraint is a belt-and-suspenders guard.
 *
 * Audit ref: 2026-05-29-shared-dto.md HIGH-1
 */
export class AddRolePermissionUniqueConstraint1780235860000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    // Step 1: Remove duplicate (roleId, permissionId) rows, keeping the earliest
    // by rolePermissionId (uuidv7 time-ordered — lowest = oldest).
    await queryRunner.query(`
      DELETE FROM public.role_permissions rp1
      USING public.role_permissions rp2
      WHERE rp1."roleId" = rp2."roleId"
        AND rp1."permissionId" = rp2."permissionId"
        AND rp1."rolePermissionId" > rp2."rolePermissionId"
    `);

    // Step 2: Add the unique constraint.
    await queryRunner.query(`
      ALTER TABLE public.role_permissions
        ADD CONSTRAINT "UQ_role_permissions_role_permission"
        UNIQUE ("roleId", "permissionId")
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE public.role_permissions
        DROP CONSTRAINT IF EXISTS "UQ_role_permissions_role_permission"
    `);
  }
}
