import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds the two RBAC permission-enum values Program D (virtual MCP servers)
 * needs: MCP_SERVER_READ / MCP_SERVER_MANAGE. Must ship in the SAME change as
 * the RbacSeedService GRANT_MATRIX update — a missing ALTER TYPE here breaks
 * RbacSeedService boot the moment the matrix references a value Postgres
 * doesn't know about yet (see AddMissingPermissionEnumValues /
 * AddBillingManagePermissionEnumValue for the same pattern).
 *
 * `ADD VALUE` cannot run inside the same transaction as a later statement
 * that USES the new value, but this migration only adds the values (no
 * insert/reference), so the default 'each' transaction mode is safe here.
 */
export class AddMcpServerPermissions1780280001000 implements MigrationInterface {
  name = 'AddMcpServerPermissions1780280001000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TYPE "public"."permission_enum" ADD VALUE IF NOT EXISTS 'MCP_SERVER_READ'`);
    await q.query(`ALTER TYPE "public"."permission_enum" ADD VALUE IF NOT EXISTS 'MCP_SERVER_MANAGE'`);
  }

  public async down(): Promise<void> {
    /* enum value removal is unsafe; no-op */
  }
}
