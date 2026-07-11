import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Flux Credit Core Workstream C, Task 7 — adds BILLING_MANAGE to the
 * Postgres permission_enum type. Same class of gap as the precedent fixes
 * (AddConsentNoticeManagePermissionEnum1780235901000,
 * AddMissingPermissionEnumValues1780235905000): a PermissionENUM value added
 * to shared-dto and seeded in RbacSeedService.GRANT_MATRIX needs a matching
 * forward migration, or RbacSeedService.onApplicationBootstrap() throws
 * `invalid input value for enum permission_enum: "BILLING_MANAGE"` on the
 * next fresh boot. ADD VALUE IF NOT EXISTS is a safe no-op on fresh +
 * hand-patched DBs. Enum value removal is unsafe in Postgres, so down() is
 * intentionally a no-op.
 */
export class AddBillingManagePermissionEnumValue1780236010000 implements MigrationInterface {
  name = 'AddBillingManagePermissionEnumValue1780236010000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TYPE "public"."permission_enum" ADD VALUE IF NOT EXISTS 'BILLING_MANAGE'`);
  }

  public async down(): Promise<void> {
    // enum value removal is unsafe; no-op
  }
}
